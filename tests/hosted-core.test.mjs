// Exercises the JavaScript wrapper over a linked module.
//
// usage: RL_MODULE=<module.mjs> RL_GAME=<game file> node --test tests/hosted-core.test.mjs
//
// It runs on any core. The probe core (tests/probe) needs no game of anyone's:
// any file serves. A real core needs a game that reacts to "up" on the first
// controller within RL_INPUT_FRAMES frames of starting (40 unless set), and,
// when it needs a BIOS, the files in RL_SYSTEM, separated by commas.
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { HostedCore, unwrapState } from '../host/web/hosted-core.mjs'

const modulePath = resolve(process.env.RL_MODULE ?? '')
const gamePath = resolve(process.env.RL_GAME ?? '')
const { default: createModule } = await import(pathToFileURL(modulePath).href)
const game = readFileSync(gamePath)
const files = Object.fromEntries(
  (process.env.RL_SYSTEM ?? '').split(',').filter(Boolean).map((path) => [basename(path), readFileSync(resolve(path))]),
)
const INPUT_FRAMES = Number(process.env.RL_INPUT_FRAMES ?? '40')
// Every instance is given one calendar clock, held: a core with a clock of
// its own (the Neo Geo Pocket's) takes the hour when the game loads, and two
// instances made either side of a second would otherwise be two machines.
const CLOCK = { startMs: Date.UTC(2026, 0, 1, 12, 0, 0), utcOffsetSeconds: 0, held: true }
// A copy for each instance: the wrapper hands a game read as a file to the
// module without copying it, so the bytes belong to that module from then on.
const boot = (extra = {}) =>
  HostedCore.create(createModule, { game: new Uint8Array(game), name: basename(gamePath), files, clock: CLOCK, ...extra })
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** A core state inside the container RetroArch writes around one. */
function wrapLikeRetroArch(state) {
  const padded = (state.length + 7) & ~7
  const out = new Uint8Array(8 + 8 + padded + 8)
  out.set(new TextEncoder().encode('RASTATE'), 0)
  out[7] = 1
  out.set(new TextEncoder().encode('MEM '), 8)
  new DataView(out.buffer).setUint32(12, state.length, true)
  out.set(state, 16)
  out.set(new TextEncoder().encode('END '), 16 + padded)
  return out
}

test('reports what the core says about itself', async () => {
  const core = await boot()
  const info = core.info
  assert.ok(info.library.length > 0)
  assert.ok(info.fps > 40 && info.fps < 70)
  assert.ok(info.sampleRate >= 8000)
  assert.equal(info.hostAbi, 1)
})

test('a frame brings a picture and its samples', async () => {
  const core = await boot()
  // A core may start its machine part way through a frame (mGBA starts the
  // GBA at line 126 when no BIOS runs), so its first frame can bring only
  // part of a frame's samples: the count starts at the second.
  core.runFrame()
  core.takeAudio(1 << 20)
  // A core may change its sample rate as the game runs (mGBA does when the
  // game sets its sound resolution): each frame is expected to bring what
  // the rate it began with gives, and the frame of a change may bring
  // anything between the two. A frame may also be longer than the frame
  // rate says (a Game Boy with its screen off), so the count is held to
  // two parts in a hundred.
  let expected = 0
  let slack = 8
  let got = 0
  for (let i = 0; i < 30; i++) {
    const rate = core.info.sampleRate
    core.runFrame()
    expected += (2 * rate) / core.info.fps
    if (core.info.sampleRate !== rate) slack += Math.ceil((2 * Math.max(rate, core.info.sampleRate)) / core.info.fps)
    // The last frames stay in the queue for the checks below.
    if (i < 27) got += core.takeAudio(1 << 20).length
  }
  const picture = core.picture
  assert.ok(picture.width > 0 && picture.height > 0)
  assert.equal(core.pictureBytes().length, picture.width * picture.height * 4)
  got += core.audioAvailable
  assert.ok(Math.abs(got - Math.round(expected)) <= slack + expected / 50, `${got} samples, expected about ${Math.round(expected)}`)
  const before = core.audioAvailable
  const take = Math.min(1000, before - (before % 2))
  const taken = core.takeAudio(take)
  assert.equal(taken.length, take)
  assert.ok(taken.every((s) => s >= -1 && s <= 1))
  assert.equal(core.audioAvailable, before - take)
})

test('the sound queue drops the oldest samples when nobody takes them', async () => {
  const core = await boot()
  for (let i = 0; i < 120; i++) core.runFrame()
  assert.ok(core.audioDropped > 0)
  assert.ok(core.audioAvailable <= 65536)
})

test('the buttons change the picture', async () => {
  const a = await boot()
  const b = await boot()
  b.setInput(0, 1 << 4)
  for (let i = 0; i < INPUT_FRAMES; i++) {
    a.runFrame()
    b.runFrame()
  }
  assert.notEqual(digest(a.pictureBytes()), digest(b.pictureBytes()))
})

test('a state loads bare and inside the RetroArch container', async () => {
  const core = await boot()
  for (let i = 0; i < 50; i++) core.runFrame()
  const state = core.saveState()
  for (let i = 0; i < 50; i++) core.runFrame()
  const later = digest(core.saveState())

  assert.ok(core.loadState(state))
  assert.equal(digest(core.saveState()), digest(state))
  for (let i = 0; i < 50; i++) core.runFrame()
  assert.equal(digest(core.saveState()), later)

  assert.ok(core.loadState(wrapLikeRetroArch(state)))
  assert.equal(digest(core.saveState()), digest(state))
})

test('a container with no core state is refused', () => {
  const empty = new Uint8Array(16)
  empty.set(new TextEncoder().encode('RASTATE'), 0)
  empty[7] = 1
  empty.set(new TextEncoder().encode('END '), 8)
  assert.throws(() => unwrapState(empty))
  const bare = new Uint8Array([1, 2, 3, 4])
  assert.equal(unwrapState(bare), bare)
})

test('frames without picture or sound leave the same state', async () => {
  const a = await boot()
  const b = await boot()
  for (let i = 0; i < 100; i++) {
    a.runFrame()
    b.runFrameHeadless()
  }
  assert.equal(digest(a.saveState()), digest(b.saveState()))
  assert.equal(b.audioAvailable, 0)
})

test('places system files and the files beside the game where the core looks for them', async () => {
  const bios = new Uint8Array([1, 2, 3, 4])
  const track = new Uint8Array([9, 8, 7])
  const core = await boot({ files: { ...files, 'bios.bin': bios }, siblings: { 'track 02.bin': track } })
  assert.deepEqual([...core.module.FS.readFile('/rl/system/bios.bin')], [1, 2, 3, 4])
  assert.deepEqual([...core.module.FS.readFile('/rl/game/track 02.bin')], [9, 8, 7])
  // The game still runs with them there.
  core.runFrame()
  assert.equal(core.frameCount, 1)
})

test('summarises the state inside the module, the same for the same state', async () => {
  const one = await boot()
  const two = await boot()
  for (let frame = 0; frame < 120; frame++) {
    one.setInput(0, frame % 40 < 20 ? 1 << 4 : 0)
    two.setInput(0, frame % 40 < 20 ? 1 << 4 : 0)
    one.runFrame()
    two.runFrame()
  }
  const summary = one.stateHash()
  assert.equal(typeof summary, 'bigint')
  assert.equal(summary, two.stateHash())
  // The summary is FNV-1a over the very bytes a save gives.
  let expected = 0xcbf29ce484222325n
  for (const byte of one.saveState()) expected = ((expected ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
  assert.equal(summary, expected)
  // A different machine gives another.
  two.setInput(0, 1 << 5)
  two.runFrame()
  one.setInput(0, 0)
  one.runFrame()
  assert.notEqual(one.stateHash(), two.stateHash())
})

test('two instances made with the same options object are two machines', async () => {
  const options = { print() {}, printErr() {} }
  const make = () => boot({ moduleOptions: options })
  const one = await make()
  const two = await make()
  assert.notEqual(one.module, two.module)
  one.runFrame()
  one.runFrame()
  assert.equal(one.frameCount, 2)
  assert.equal(two.frameCount, 0)
})

test('options given when an instance is made are the ones the core reads', async (t) => {
  const plain = await boot()
  // An option with a second value to choose, whatever the core is. A second
  // value may ask for a file that is not at hand (another console's BIOS,
  // say), and then the core refuses the game: the next option is tried.
  const choices = plain.options
    .map((o) => ({ ...o, values: (o.spec ?? '').split('; ').slice(1).join('; ').split('|') }))
    .filter((o) => o.values.length > 1 && o.values[0] === o.value)
  if (!choices.length) return t.skip('the core declares no option with a second value')
  let choice, other, set
  for (const candidate of choices) {
    try {
      set = await boot({ options: [[candidate.key, candidate.values[1]]] })
    } catch (error) {
      if (/refused the game/.test(String(error))) continue
      throw error
    }
    choice = candidate
    other = candidate.values[1]
    break
  }
  if (!choice) return t.skip('every option with a second value makes the core refuse this game')
  assert.equal(set.options.find((o) => o.key === choice.key).value, other)
  // The instance made without it keeps the core's own value.
  assert.equal(plain.options.find((o) => o.key === choice.key).value, choice.value)
  // A key the core never declares is kept and stops nothing.
  const stray = await boot({ options: [['rl_test_no_such_option', 'x']] })
  stray.runFrame()
  assert.equal(stray.frameCount, 1)
})
