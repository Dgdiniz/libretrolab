// What the host tells a core, read back from the probe core: a libretro core
// with no console in it that keeps the frontend's answers where a test can
// see them (tests/probe/probe_core.c).
//
// usage: tests/probe/build.sh <probe.mjs> && RL_PROBE=<probe.mjs> node --test tests/probe.test.mjs
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { HostedCore, clockOfThisComputer } from '../host/web/hosted-core.mjs'

const { default: createModule } = await import(pathToFileURL(resolve(process.env.RL_PROBE ?? '')).href)

// The order of enum answer in probe_core.c.
const A = {
  magic: 0, avKnown: 1, av: 2, phaseKnown: 3, phase: 4, contextKnown: 5, context: 6,
  clockOffered: 7, startOk: 8, startSecLow: 9, startSecHigh: 10, startNsec: 11, startUtcOffset: 12,
  nowOk: 13, nowSecLow: 14, nowSecHigh: 15, zoneOk: 16, zoneStandardOffset: 17,
  lifetimeAccepted: 18, pictures: 19, sampleBatches: 20, bitmasks: 21,
  discInterface: 22, discInitial: 23, discTrayMoves: 24, rotation: 25, optionAtStart: 26,
  inputDevices: 27, keyboardCallback: 28, keyA: 29, keyEvents: 30, lastKey: 31, lastCharacter: 32,
  lastModifiers: 33, keyEventFrame: 34, mouseX: 35, mouseY: 36, mouseButtons: 37, mouseWheel: 38,
  mousePort1X: 39, analogLeftX: 40, analogRightY: 41, analogButtonA: 42, pointerX: 43, pointerY: 44,
  pointerPressed: 45, pointerTouches: 46, pointerOutside: 47, endTaken: 48, count: 49,
}
const SYSTEM_RAM = 2
const EXPERIMENTAL = 0x10000
const REQUEST = { phase: 106 | EXPERIMENTAL, lifetime: 105 | EXPERIMENTAL, clock: 107 | EXPERIMENTAL }

const boot = (extra = {}) =>
  HostedCore.create(createModule, { game: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), name: 'a.probe', ...extra })

/** The probe's answers as numbers, and the zone's name. */
function answersOf(core) {
  const bytes = core.memory(SYSTEM_RAM)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const value = (index) => view.getUint32(index * 4, true)
  const signed = (index) => view.getInt32(index * 4, true)
  const nameBytes = bytes.subarray(A.count * 4, A.count * 4 + 64)
  const end = nameBytes.indexOf(0)
  return {
    value,
    signed,
    seconds: (low, high) => value(high) * 2 ** 32 + value(low),
    zoneName: new TextDecoder().decode(nameBytes.subarray(0, end < 0 ? 64 : end)),
  }
}
const requestOf = (core, command) => core.requests.find((r) => r.command === command)

test('the probe is the core in the module', async () => {
  const core = await boot()
  assert.equal(core.info.library, 'rl-probe')
  assert.equal(answersOf(core).value(A.magic), 0x42504c52)
  assert.equal(answersOf(core).value(A.bitmasks), 1)
})

test('a frame that is shown: picture and sound wanted, and it is the first run of the frame', async () => {
  const core = await boot()
  core.runFrame()
  const a = answersOf(core)
  assert.equal(a.value(A.avKnown), 1)
  assert.equal(a.value(A.av) & 3, 3)
  assert.equal(a.value(A.phaseKnown), 1)
  assert.equal(a.value(A.phase), 0)
  assert.equal(a.value(A.pictures), 1)
  assert.equal(a.value(A.sampleBatches), 1)
  assert.equal(requestOf(core, REQUEST.phase).result, 'answered')
})

test('a frame run again: neither picture nor sound, and the core is told it is a replay', async () => {
  const core = await boot()
  core.runFrame()
  core.runFrameHeadless()
  const a = answersOf(core)
  assert.equal(a.value(A.av) & 3, 0)
  assert.equal(a.value(A.phase), 1)
  // The core handed nothing over for the second frame.
  assert.equal(a.value(A.pictures), 1)
  assert.equal(a.value(A.sampleBatches), 1)
})

test('the phase and the output are said apart', async () => {
  const core = await boot()
  core.runFrameAs({ present: false, phase: 'speculative' })
  assert.equal(answersOf(core).value(A.phase), 2)
  assert.equal(answersOf(core).value(A.av) & 3, 0)
  core.runFrameAs({ present: true, phase: 'replay' })
  assert.equal(answersOf(core).value(A.phase), 1)
  assert.equal(answersOf(core).value(A.av) & 3, 3)
  core.runFrameAs({ present: false })
  assert.equal(answersOf(core).value(A.phase), 0)
  assert.equal(answersOf(core).value(A.av) & 3, 0)
  assert.throws(() => core.runFrameAs({ phase: 'later' }), /no such phase/)
})

test('a frame leaves the same machine whatever is done with its picture and its phase', async () => {
  const shown = await boot()
  const again = await boot()
  const ahead = await boot()
  for (let frame = 0; frame < 90; frame++) {
    for (const core of [shown, again, ahead]) core.setInput(0, frame % 7 === 0 ? 1 << 4 : 0)
    shown.runFrame()
    again.runFrameHeadless()
    ahead.runFrameAs({ present: false, phase: 'speculative' })
  }
  assert.deepEqual(again.saveState(), shown.saveState())
  assert.deepEqual(ahead.saveState(), shown.saveState())
})

test('the core is told when its states are short-lived', async () => {
  const core = await boot()
  core.saveState()
  assert.equal(answersOf(core).value(A.contextKnown), 1)
  assert.equal(answersOf(core).value(A.context), 0)
  core.setShortLivedStates(true)
  core.saveState()
  assert.equal(answersOf(core).value(A.context), 3)
  core.runFrame()
  assert.equal(answersOf(core).value(A.av) & 4, 4)
})

test('states that stay inside the instance are declined', async () => {
  const core = await boot()
  assert.equal(answersOf(core).value(A.lifetimeAccepted), 0)
  assert.equal(requestOf(core, REQUEST.lifetime).result, 'declined')
})

test('the clock the core starts from is the one it was given', async () => {
  const startMs = Date.UTC(1999, 11, 31, 23, 59, 58) + 250
  const core = await boot({
    clock: { startMs, utcOffsetSeconds: -3 * 3600, held: true, zone: { standardOffsetSeconds: -3 * 3600, name: 'America/Sao_Paulo' } },
  })
  const a = answersOf(core)
  assert.equal(a.value(A.clockOffered), 1)
  assert.equal(a.value(A.startOk), 1)
  assert.equal(a.seconds(A.startSecLow, A.startSecHigh), Math.floor(startMs / 1000))
  assert.equal(a.value(A.startNsec), 250_000_000)
  assert.equal(a.signed(A.startUtcOffset), -3 * 3600)
  assert.equal(a.value(A.zoneOk), 1)
  assert.equal(a.signed(A.zoneStandardOffset), -3 * 3600)
  assert.equal(a.zoneName, 'America/Sao_Paulo')
  assert.equal(requestOf(core, REQUEST.clock).result, 'answered')
})

test('a clock that is held gives the core no current time, and one that runs does', async () => {
  const held = await boot({ clock: { startMs: 1_000_000_000_000, utcOffsetSeconds: 0, held: true } })
  held.runFrame()
  assert.equal(answersOf(held).value(A.nowOk), 0)

  const running = await boot({ clock: { startMs: 1_000_000_000_000, utcOffsetSeconds: 0 } })
  running.runFrame()
  const a = answersOf(running)
  assert.equal(a.value(A.nowOk), 1)
  // On the clock it was given, not on this computer's: at the start time or a
  // little after it.
  const now = a.seconds(A.nowSecLow, A.nowSecHigh)
  assert.ok(now >= 1_000_000_000 && now < 1_000_000_000 + 60, `the current time was ${now}`)
})

test('two instances given the same start time are the same machine, and another time is another machine', async () => {
  const clock = { startMs: Date.UTC(2026, 0, 2, 3, 4, 5), utcOffsetSeconds: 3600, held: true }
  const one = await boot({ clock })
  const two = await boot({ clock })
  const other = await boot({ clock: { ...clock, startMs: clock.startMs + 5000 } })
  assert.deepEqual(two.saveState(), one.saveState())
  assert.notDeepEqual(other.saveState(), one.saveState())
  for (const core of [one, two]) for (let frame = 0; frame < 130; frame++) core.runFrame()
  assert.deepEqual(two.saveState(), one.saveState())
})

test('with no clock asked for, the core starts on this computer\'s, with its zone', async () => {
  const before = Math.floor(Date.now() / 1000)
  const core = await boot()
  const after = Math.floor(Date.now() / 1000)
  const a = answersOf(core)
  const start = a.seconds(A.startSecLow, A.startSecHigh)
  assert.ok(start >= before && start <= after, `the start time was ${start}`)
  const own = clockOfThisComputer()
  assert.equal(a.signed(A.startUtcOffset), own.utcOffsetSeconds)
  assert.equal(a.value(A.zoneOk), 1)
  assert.equal(a.signed(A.zoneStandardOffset), own.zone.standardOffsetSeconds)
  assert.equal(a.zoneName, own.zone.name)
})

test('a start offset given without a zone leaves the zone unknown', async () => {
  const core = await boot({ clock: { startMs: 86_400_000, utcOffsetSeconds: 7200 } })
  assert.equal(answersOf(core).value(A.zoneOk), 0)
})

test('a core offered no clock is refused one', async () => {
  const core = await boot({ clock: false })
  const a = answersOf(core)
  assert.equal(a.value(A.clockOffered), 0)
  assert.equal(requestOf(core, REQUEST.clock).result, 'declined')
  core.runFrame()
  assert.equal(answersOf(core).value(A.nowOk), 0)
})

test('what a core leaves untouched in a state is zero, whatever the memory held', async () => {
  const core = await boot()
  core.runFrame()
  const clean = core.saveState()
  // The probe reports 64 bytes more than its machine fills.
  assert.equal(clean.length, core.stateSize)
  assert.deepEqual([...clean.subarray(clean.length - 64)], new Array(64).fill(0))
  // Dirty the memory a state is next written into, and take the state again.
  const m = core.module
  const at = m._rl_alloc(core.stateSize)
  m.HEAPU8.fill(0xaa, at, at + core.stateSize)
  m._rl_free(at)
  assert.deepEqual(core.saveState(), clean)
})

test('a core that needs its picture gets it on the frames that are run again, and the page gets nothing', async () => {
  const core = await boot({ drawFramesRunAgain: true })
  core.runFrame()
  core.takeAudio(1 << 20)
  core.runFrameHeadless()
  const a = answersOf(core)
  // Drawn, and still told it is a replay.
  assert.equal(a.value(A.av) & 3, 3)
  assert.equal(a.value(A.phase), 1)
  assert.equal(a.value(A.pictures), 2)
  // Nothing of it reached the sound queue.
  assert.equal(core.audioAvailable, 0)
})

test('a core is offered the extended disc interface, and the host counts its discs', async () => {
  const core = await boot()
  assert.equal(answersOf(core).value(A.discInterface), 2)
  assert.equal(core.discCount, 3)
  assert.equal(core.disc, 0)
  assert.equal(core.discEjected, false)
})

test('a disc is swapped as a player does: the tray opens, the disc changes, the tray closes', async () => {
  const core = await boot()
  assert.equal(core.swapDisc(2), true)
  assert.equal(core.disc, 2)
  assert.equal(core.discEjected, false)
  assert.equal(answersOf(core).value(A.discTrayMoves), 2)
  // A disc the core does not hold is not swapped in, and the drive is left as it was.
  assert.equal(core.swapDisc(3), false)
  assert.equal(core.disc, 2)
  assert.equal(core.discEjected, false)
})

test('the disc to start on is told to the core before its game loads', async () => {
  const core = await boot({ startDisc: { index: 1, file: 'disc-2.probe' } })
  assert.equal(answersOf(core).value(A.discInitial), 2)
  assert.equal(core.disc, 1)
  // An instance not told a disc starts on the first.
  const other = await boot()
  assert.equal(answersOf(other).value(A.discInitial), 0)
  assert.equal(other.disc, 0)
})

test('an option given before the core starts reaches a core that reads it as it starts', async () => {
  // RetroArch sets a core's options before retro_init, and a core may read one
  // there: Opera seeds its random numbers then.
  const given = await boot({ options: [['rl_probe_start', 'on']] })
  assert.equal(answersOf(given).value(A.optionAtStart), 2)
  const plain = await boot()
  assert.equal(answersOf(plain).value(A.optionAtStart), 1)
})

test('a picture the core draws on its side is handed turned upright, the turns it asks for', async () => {
  // The same machine (the first four bytes seed it), shown plain and turned.
  const plain = await HostedCore.create(createModule, { game: new Uint8Array([1, 2, 3, 4, 0, 0]), name: 'a.probe' })
  plain.runFrame()
  const { width: w, height: h } = plain.picture
  const shown = plain.pictureBytes().slice()
  const at = (x, y) => shown.subarray((y * w + x) * 4, (y * w + x) * 4 + 4).join(',')
  for (const turns of [1, 2, 3]) {
    const turned = await HostedCore.create(createModule, { game: new Uint8Array([1, 2, 3, 4, 0x52, turns]), name: 'a.probe' })
    turned.runFrame()
    assert.equal(answersOf(turned).value(A.rotation), turns + 1)
    const sideways = turns % 2 === 1
    const { width, height } = turned.picture
    assert.deepEqual([width, height], sideways ? [h, w] : [w, h])
    const bytes = turned.pictureBytes()
    const got = (x, y) => bytes.subarray((y * width + x) * 4, (y * width + x) * 4 + 4).join(',')
    // Where each plain pixel lands: a quarter turn brings the right edge to the top.
    for (const [x, y] of [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1], [5, 7], [40, 30]]) {
      const [tx, ty] = turns === 1 ? [y, w - 1 - x] : turns === 2 ? [w - 1 - x, h - 1 - y] : [h - 1 - y, x]
      assert.equal(got(tx, ty), at(x, y), `turns ${turns}, pixel ${x},${y}`)
    }
    // The core names the shape of the picture as shown, so it is handed as it is.
    assert.equal(turned.info.aspectRatio, plain.info.aspectRatio)
    assert.deepEqual([turned.info.maxWidth, turned.info.maxHeight], sideways ? [plain.info.maxHeight, plain.info.maxWidth] : [plain.info.maxWidth, plain.info.maxHeight])
  }
  assert.equal(answersOf(plain).value(A.rotation), 0)
})

// libretro's device numbers, key codes and modifier bits.
const DEVICE = { joypad: 1, mouse: 2, keyboard: 3, analog: 5, pointer: 6 }
const RETROK_A = 97
const RETROK_LSHIFT = 304
const RETROKMOD_SHIFT = 1
const JOYPAD_A = 8

test('the host says it has a keyboard, a mouse, analog sticks and a pointer, and takes a keyboard callback', async () => {
  const core = await boot()
  const a = answersOf(core)
  for (const device of Object.values(DEVICE)) assert.equal((a.value(A.inputDevices) >> device) & 1, 1)
  assert.equal(a.value(A.keyboardCallback), 1)
})

test('a key is held from the frame after it is pressed, and the callback has its event before that frame runs', async () => {
  const core = await boot()
  core.runFrame()
  core.setKey(RETROK_LSHIFT, true, 0, RETROKMOD_SHIFT)
  core.setKey(RETROK_A, true, 'A', RETROKMOD_SHIFT)
  let a = answersOf(core)
  assert.equal(a.value(A.keyA), 0, 'not before the next frame')
  assert.equal(a.value(A.keyEvents), 0)
  core.runFrame()
  a = answersOf(core)
  assert.equal(a.value(A.keyA), 1)
  assert.equal(a.value(A.keyEvents), 2, 'both events, in order')
  assert.equal(a.value(A.lastKey), 0x10000 | RETROK_A)
  assert.equal(a.value(A.lastCharacter), 'A'.codePointAt(0))
  assert.equal(a.value(A.lastModifiers), RETROKMOD_SHIFT)
  assert.equal(a.value(A.keyEventFrame), 1, 'given as the second frame starts, before it runs')
  core.runFrame()
  assert.equal(answersOf(core).value(A.keyEvents), 2, 'each event once')
  assert.equal(answersOf(core).value(A.keyA), 1, 'held while not let go')
  core.setKey(RETROK_A, false)
  core.runFrame()
  a = answersOf(core)
  assert.equal(a.value(A.keyA), 0)
  assert.equal(a.value(A.lastKey), RETROK_A)
  core.setKey(0, true)
  core.setKey(100000, true)
  core.runFrame()
  assert.equal(answersOf(core).value(A.keyEvents), 3, 'a code no key has is no event')
})

test('the mouse moves by what was added up for the frame, and a frame with no motion reads none', async () => {
  const core = await boot()
  core.moveMouse(5, -3)
  core.moveMouse(4, -1)
  core.setMouseButtons(1 | 4)
  core.scrollMouse(1, -2)
  core.runFrame()
  let a = answersOf(core)
  assert.equal(a.signed(A.mouseX), 9)
  assert.equal(a.signed(A.mouseY), -4)
  assert.equal(a.value(A.mouseButtons), 1 | 4)
  assert.equal(a.value(A.mouseWheel), 1 | 8, 'up, and left')
  assert.equal(a.signed(A.mousePort1X), 0, 'the mouse is on port 0 alone')
  core.runFrame()
  a = answersOf(core)
  assert.equal(a.signed(A.mouseX), 0)
  assert.equal(a.signed(A.mouseY), 0)
  assert.equal(a.value(A.mouseWheel), 0)
  assert.equal(a.value(A.mouseButtons), 1 | 4, 'buttons stay held')
  core.moveMouse(40000, -40000)
  core.runFrame()
  a = answersOf(core)
  assert.equal(a.signed(A.mouseX), 32767, 'held to what a core reads')
  assert.equal(a.signed(A.mouseY), -32768)
})

test('the pointer is a place on the picture from the frame after it is set, and stays there', async () => {
  const core = await boot()
  core.setPointer(-32767, 1200, true)
  let a = answersOf(core)
  assert.equal(a.value(A.pointerPressed), 0, 'not before the next frame')
  core.runFrame()
  a = answersOf(core)
  assert.equal(a.signed(A.pointerX), -32767)
  assert.equal(a.signed(A.pointerY), 1200)
  assert.equal(a.value(A.pointerPressed), 1, 'one finger, on port 0 alone')
  assert.equal(a.value(A.pointerTouches), 1)
  assert.equal(a.value(A.pointerOutside), 0, 'the edge is on the picture')
  core.runFrame()
  assert.equal(answersOf(core).value(A.pointerPressed), 1, 'held while not let go')
  core.setPointer(500, -600, false)
  core.runFrame()
  a = answersOf(core)
  assert.equal(a.signed(A.pointerX), 500, 'a mouse that presses nothing still has a place')
  assert.equal(a.signed(A.pointerY), -600)
  assert.equal(a.value(A.pointerPressed), 0)
  assert.equal(a.value(A.pointerTouches), 0)
})

test('a pointer outside the picture reads as the edge it went past, and presses nothing', async () => {
  const core = await boot()
  core.setPointer(40000, -32768, true)
  core.runFrame()
  const a = answersOf(core)
  assert.equal(a.signed(A.pointerX), 32767)
  assert.equal(a.signed(A.pointerY), -32767)
  assert.equal(a.value(A.pointerPressed), 0)
  assert.equal(a.value(A.pointerTouches), 0)
  assert.equal(a.value(A.pointerOutside), 1)
})

test('a stick reads from the frame after it is set, on its own port, and a held button reads all the way down', async () => {
  const core = await boot()
  core.setAnalog(0, 0, 12000, -500)
  core.setAnalog(1, 1, 300, -32768)
  core.setInput(0, 1 << JOYPAD_A)
  core.runFrame()
  let a = answersOf(core)
  assert.equal(a.signed(A.analogLeftX), 12000)
  assert.equal(a.signed(A.analogRightY), -32768)
  assert.equal(a.signed(A.analogButtonA), 0x7fff)
  core.setAnalog(0, 0, 70000, 0)
  core.setInput(0, 0)
  core.runFrame()
  a = answersOf(core)
  assert.equal(a.signed(A.analogLeftX), 32767)
  assert.equal(a.signed(A.analogButtonA), 0)
})

/** A game that shows a message and asks to be ended on a frame, 0 being as it loads. */
const endingGame = (frame) => new Uint8Array([1, 2, 3, 4, 'E'.charCodeAt(0), frame])
/** One that only shows the message. */
const speakingGame = (frame) => new Uint8Array([1, 2, 3, 4, 'S'.charCodeAt(0), frame])

test('a message is the one of the last frame, or of the load', async () => {
  const atLoad = await boot({ game: speakingGame(0) })
  assert.equal(atLoad.lastMessage, 'this game cannot go on')
  atLoad.runFrame()
  assert.equal(atLoad.lastMessage, '')

  const later = await boot({ game: speakingGame(2) })
  later.runFrame()
  assert.equal(later.lastMessage, '')
  later.runFrame()
  assert.equal(later.lastMessage, 'this game cannot go on')
  assert.equal(later.ended, false)
  later.runFrame()
  assert.equal(later.lastMessage, '')
  assert.equal(later.frameCount, 3)
})

test('a game the core asks to end runs no more frames, and the page is told, with what the core said', async () => {
  const core = await boot({ game: endingGame(2) })
  core.runFrame()
  assert.equal(core.ended, false)
  assert.equal(core.lastMessage, '')
  core.runFrame()
  assert.equal(core.ended, true)
  assert.equal(core.lastMessage, 'this game cannot go on')
  const a = answersOf(core)
  assert.equal(a.value(A.endTaken), 1)
  assert.equal(a.value(A.pictures), 2)

  core.runFrame()
  core.runFrameHeadless()
  assert.equal(core.frameCount, 2)
  assert.equal(answersOf(core).value(A.pictures), 2)
})

test('a game the core asks to end as it loads was refused, in the words the core showed', async () => {
  await assert.rejects(boot({ game: endingGame(0) }), /the core refused the game a\.probe: this game cannot go on/)
})

test('a module takes another game after one the core ended', async () => {
  const core = await boot({ game: endingGame(1) })
  core.runFrame()
  assert.equal(core.ended, true)
  const m = core.module
  m._rl_unload_game()
  assert.equal(m._rl_ended(), 0)
  const at = m._rl_alloc(8)
  m.HEAPU8.set([1, 2, 3, 4, 5, 6, 7, 8], at)
  assert.equal(m._rl_load_game(at, 8, m.stringToNewUTF8('/rl/game/b.probe')), 1)
  core.runFrame()
  core.runFrame()
  assert.equal(core.ended, false)
  assert.equal(core.frameCount, 2)
})
