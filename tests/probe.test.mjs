// What the host tells a core, read back from the probe core: a libretro core
// with no console in it that keeps the host's answers where a test can see
// them (tests/probe/probe_core.c).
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
  pointerPressed: 45, pointerTouches: 46, pointerOutside: 47, endTaken: 48, noPointer: 49,
  cardTaken: 50, contextResets: 51, contextDestroys: 52, port0: 53, port1: 54, port2: 55, count: 56,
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

/** A game that asks the probe for something: a letter, and a number that goes with it. */
const askingGame = (letter, number = 0) => new Uint8Array([1, 2, 3, 4, letter.charCodeAt(0), number])

/** Loads another game into the module, its first one gone; whether the core took it. */
function loadAnother(core, game) {
  const m = core.module
  m._rl_unload_game()
  const at = m._rl_alloc(game.length)
  m.HEAPU8.set(game, at)
  return m._rl_load_game(at, game.length, m.stringToNewUTF8('/rl/game/b.probe')) === 1
}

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

test('a frame drawn for the core alone brings no picture to show', async () => {
  const core = await boot({ drawFramesRunAgain: true })
  core.runFrame()
  assert.equal(core.picture.fresh, true)
  core.runFrameHeadless()
  assert.equal(core.picture.fresh, false)
  core.runFrame()
  assert.equal(core.picture.fresh, true)
  // One a caller asks to see is shown, whatever its phase.
  core.runFrameAs({ present: true, phase: 'replay' })
  assert.equal(core.picture.fresh, true)
})

test('before its first frame a game has no picture, and the last one goes with its game', async () => {
  const core = await boot()
  const none = { pointer: 0, length: 0, width: 0, height: 0, fresh: false }
  assert.deepEqual(core.picture, none)
  assert.equal(core.pictureBytes().length, 0)
  core.runFrame()
  assert.equal(core.picture.fresh, true)
  assert.equal(core.pictureBytes().length, 64 * 48 * 4)
  core.module._rl_unload_game()
  assert.deepEqual(core.picture, none)
  assert.equal(core.pictureBytes().length, 0)
})

test('a size that changes keeps the largest one the core named, unless it names a larger', async () => {
  const core = await boot({ game: askingGame('Z') })
  core.runFrame()
  const sizes = () => [core.info.baseWidth, core.info.baseHeight, core.info.maxWidth, core.info.maxHeight]
  assert.deepEqual(sizes(), [64, 48, 64, 48])
  // On its second frame the core halves its picture and names no largest size.
  core.runFrame()
  assert.deepEqual(sizes(), [32, 24, 64, 48])
  assert.equal(core.info.aspectRatio, 1)
})

test('a core that names no format for its pictures has the one libretro starts from, in every start of the module', async () => {
  const core = await boot()
  assert.equal(core.info.pixelFormat, 'XRGB8888')
  core.unload()
  assert.equal(core.module._rl_init(), 1)
  assert.equal(loadAnother(core, askingGame('F')), true)
  assert.equal(core.info.pixelFormat, '0RGB1555')
})

test('a request made with no pointer is answered as libretro says it may be made', async () => {
  const core = await boot({ game: askingGame('Q') })
  // What to draw, the options, the kind of state and the phase only ask
  // whether the host knows them; a disc interface of none takes back the one
  // given. The timing and the card's context have nothing to read or fill.
  assert.equal(answersOf(core).value(A.noPointer), 1 | 2 | 4 | 8 | 16)
  assert.deepEqual([core.discCount, core.disc, core.swapDisc(0)], [0, -1, false], 'the drive went with its interface')
  assert.equal(core.info.fps, 60)
  core.runFrame()
  assert.equal(core.frameCount, 1)
})

test('an option and a state with nothing in them are refused', async () => {
  const core = await boot()
  const m = core.module
  const text = m.stringToNewUTF8('rl_probe_start')
  assert.equal(m._rl_set_option(0, text), 0)
  assert.equal(m._rl_set_option(text, 0), 0)
  assert.equal(m._rl_state_load(0, core.stateSize), 0)
  assert.equal(m._rl_state_save(0, core.stateSize), 0)
  m._rl_free(text)
})

test('with no room in the module nothing is written, and the caller is told', async () => {
  const core = await boot()
  core.runFrame()
  const state = core.saveState()
  const m = core.module
  const alloc = m._rl_alloc
  const start = m.HEAPU8.slice(0, 4096)
  m._rl_alloc = () => 0
  assert.throws(() => core.saveState(), /the module has no room for \d+ bytes/)
  assert.throws(() => core.loadState(state), /the module has no room/)
  assert.throws(() => core.stateHash(), /the module has no room/)
  assert.throws(() => core.readMemory(0x2000, 16), /the module has no room/)
  assert.deepEqual(m.HEAPU8.slice(0, 4096), start, 'the memory at address 0 is as it was')
  m._rl_alloc = alloc
  assert.deepEqual(core.saveState(), state)

  const full = async (given) => Object.assign(await createModule(given), { _rl_alloc: () => 0 })
  await assert.rejects(
    HostedCore.create(full, { game: askingGame('S', 9), name: 'a.probe' }),
    /the module has no room for 6 bytes/,
  )
})

test('no text handed to the module is left behind in it', async () => {
  const held = new Set()
  const counting = async (given) => {
    const m = await createModule(given)
    // The linker's functions put themselves in the module at their first
    // call: made here, so the counting one below stays there.
    m._rl_free(0)
    const { stringToNewUTF8, _rl_free } = m
    m.stringToNewUTF8 = (text) => {
      const at = stringToNewUTF8(text)
      held.add(at)
      return at
    }
    m._rl_free = (at) => {
      held.delete(at)
      _rl_free(at)
    }
    return m
  }
  const core = await HostedCore.create(counting, {
    game: askingGame('D'), name: 'a.probe', options: [['rl_probe_start', 'on']], startDisc: { index: 1, file: 'disc-2.probe' },
  })
  core.setOption('rl_probe_start', 'off')
  assert.equal(held.size, 0)
})

test('an option past the room the host has for them stops the start, by its name', async () => {
  const options = Array.from({ length: 257 }, (_, i) => [`rl_test_${i}`, 'x'])
  await assert.rejects(boot({ options }), /the host has no room left for the option rl_test_256/)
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

test('a disc the drive refuses leaves the tray as it was', async () => {
  const closed = await boot({ game: askingGame('D', 4) })
  assert.equal(closed.swapDisc(1), false)
  assert.equal(closed.disc, 0)
  assert.equal(closed.discEjected, false)

  const open = await boot({ game: askingGame('D', 1 | 4) })
  assert.equal(open.discEjected, true)
  assert.equal(open.swapDisc(1), false)
  assert.equal(open.disc, 0)
  assert.equal(open.discEjected, true)
  // One it takes closes the tray, as a player does.
  assert.equal(open.swapDisc(2), true)
  assert.equal(open.disc, 2)
  assert.equal(open.discEjected, false)
})

test('a core that starts on its first disc all the same has the one asked for swapped in', async () => {
  const core = await boot({ game: askingGame('D', 2), startDisc: { index: 2, file: 'disc-3.probe' } })
  assert.equal(answersOf(core).value(A.discInitial), 3, 'it was told')
  assert.equal(core.disc, 2)
  assert.equal(core.discEjected, false)
  await assert.rejects(
    boot({ game: askingGame('D', 2 | 4), startDisc: { index: 1, file: 'disc-2.probe' } }),
    /the core did not take disc 2 of the game a\.probe/,
  )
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
    assert.deepEqual([turned.info.baseWidth, turned.info.baseHeight], sideways ? [plain.info.baseHeight, plain.info.baseWidth] : [plain.info.baseWidth, plain.info.baseHeight])
  }
  assert.equal(answersOf(plain).value(A.rotation), 0)
})

// libretro's device numbers, key codes and modifier bits.
const DEVICE = { joypad: 1, mouse: 2, keyboard: 3, analog: 5, pointer: 6 }
// RETRO_DEVICE_SUBCLASS(RETRO_DEVICE_ANALOG, 1): a kind of its own of the probe core.
const PAD_WITH_STICKS = ((1 + 1) << 8) | 5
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

test('the kinds of controller a core offers are kept by port, with no end mark among them', async () => {
  const core = await boot()
  assert.deepEqual(core.portKinds(0), [
    { device: DEVICE.joypad, name: 'Pad' },
    { device: PAD_WITH_STICKS, name: 'Pad with sticks' },
  ])
  assert.deepEqual(core.portKinds(1), [{ device: DEVICE.joypad, name: 'Pad' }])
  assert.deepEqual(core.portKinds(2), [])
  assert.deepEqual(core.portKinds(8), [], 'a port the host does not have')
  assert.equal(core.module._rl_port_kind_device(0, 2), 0)
  assert.equal(core.module._rl_port_kind_name(0, 2), 0)
})

test('a game starts with a pad on its first two ports, and with what was plugged in before it loaded', async () => {
  const core = await boot()
  /** What the core was told of a port: a device's number, or null when it was told nothing. */
  const plugged = (port) => (answersOf(core).value(A.port0 + port) || 0) - 1
  assert.deepEqual([plugged(0), plugged(1), plugged(2)], [DEVICE.joypad, DEVICE.joypad, -1])

  assert.equal(core.setPortDevice(0, PAD_WITH_STICKS), true)
  assert.equal(plugged(0), PAD_WITH_STICKS, 'a running game is told at once')
  assert.equal(core.setPortDevice(8, DEVICE.joypad), false, 'a port the host does not have')

  core.module._rl_unload_game()
  core.setPortDevice(2, DEVICE.joypad)
  loadAnother(core, new Uint8Array([1, 2, 3, 4]))
  assert.deepEqual([plugged(0), plugged(1), plugged(2)], [PAD_WITH_STICKS, DEVICE.joypad, DEVICE.joypad])
})

test('a core that ends takes its kinds of controller with it, and gives them again as it starts', async () => {
  const core = await boot()
  const m = core.module
  m._rl_deinit()
  assert.equal(m._rl_port_kind_count(0), 0)
  assert.equal(m._rl_init(), 1)
  assert.equal(m._rl_port_kind_count(0), 2)
})

/** A game that shows a message and asks to be ended on a frame, 0 being as it loads. */
const endingGame = (frame) => askingGame('E', frame)
/** One that only shows the message. */
const speakingGame = (frame) => askingGame('S', frame)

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
  core.module._rl_unload_game()
  assert.equal(core.ended, false)
  assert.equal(loadAnother(core, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), true)
  core.runFrame()
  core.runFrame()
  assert.equal(core.ended, false)
  assert.equal(core.frameCount, 2)
})

test('what was said of a game is read after it went, and is not taken for the next one\'s', async () => {
  const core = await boot({ game: speakingGame(1) })
  core.runFrame()
  core.module._rl_unload_game()
  assert.equal(core.lastMessage, 'this game cannot go on')
  // Refused without a word: there is nothing to show.
  assert.equal(loadAnother(core, askingGame('N')), false)
  assert.equal(core.lastMessage, '')

  // Refused with one, which goes as the next game loads.
  assert.equal(loadAnother(core, endingGame(0)), false)
  assert.equal(core.lastMessage, 'this game cannot go on')
  assert.equal(loadAnother(core, askingGame('F')), true)
  assert.equal(core.lastMessage, '')

  await assert.rejects(boot({ game: askingGame('N') }), /the core refused the game a\.probe$/)
})

test('a core that asks for the card in a module linked without it is given none, and draws in memory', async () => {
  const canvas = { getContext: () => assert.fail('the canvas was asked for a context') }
  const core = await boot({ game: askingGame('G'), gpuCanvas: canvas })
  assert.equal(answersOf(core).value(A.cardTaken), 0)
  assert.equal(core.gpuActive, false)
  core.runFrame()
  assert.equal(core.pictureBytes().length, 64 * 48 * 4)
  assert.equal(answersOf(core).value(A.contextResets), 0)
})
