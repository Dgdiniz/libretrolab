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
// A copy for each instance: the wrapper hands a game read as a file to the
// module without copying it, so the bytes belong to that module from then on.
const boot = (extra = {}) =>
  HostedCore.create(createModule, { game: new Uint8Array(game), name: basename(gamePath), files, ...extra })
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
  for (let i = 0; i < 30; i++) core.runFrame()
  const picture = core.picture
  assert.ok(picture.width > 0 && picture.height > 0)
  assert.equal(core.pictureBytes().length, picture.width * picture.height * 4)
  const expected = Math.round((30 * core.info.sampleRate) / core.info.fps) * 2
  assert.ok(Math.abs(core.audioAvailable - expected) <= 8, `${core.audioAvailable} samples, expected about ${expected}`)
  const before = core.audioAvailable
  const taken = core.takeAudio(1000)
  assert.equal(taken.length, 1000)
  assert.ok(taken.every((s) => s >= -1 && s <= 1))
  assert.equal(core.audioAvailable, before - 1000)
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
  // An option with a second value to choose, whatever the core is.
  const choice = plain.options
    .map((o) => ({ ...o, values: (o.spec ?? '').split('; ').slice(1).join('; ').split('|') }))
    .find((o) => o.values.length > 1 && o.values[0] === o.value)
  if (!choice) return t.skip('the core declares no option with a second value')
  const other = choice.values[1]
  const set = await boot({ options: [[choice.key, other]] })
  assert.equal(set.options.find((o) => o.key === choice.key).value, other)
  // The instance made without it keeps the core's own value.
  assert.equal(plain.options.find((o) => o.key === choice.key).value, choice.value)
  // A key the core never declares is kept and stops nothing.
  const stray = await boot({ options: [['rl_test_no_such_option', 'x']] })
  stray.runFrame()
  assert.equal(stray.frameCount, 1)
})
