// The determinism test a core has to pass before it is offered for netplay.
//
// usage: node determinism.mjs <module.mjs> <game file> [--frames N] [--seeds 1,2,3]
//          [--max-lag F] [--checkpoint F] [--window F] [--late-port P] [--kept-states]
//          [--draw-again] [--hold <button>]... [--sabotage]
//          [--system <file>]... [--option key=value]... [--json <report.json>]
//
// --system places a file in the core's system directory (a BIOS the core
// needs); --option sets one of the core's options before the game loads.
// --hold adds a button to the ones the players press (select, l, r, l2, r2,
// l3, r3): the test leaves them out, and a core whose own frontend acts on
// one of them (a button that turns the screen) is checked with it.
//
// One instance runs straight through with the inputs of two players. A second
// instance plays the same match the way rollback does: it does not know one
// player's input until some frames later, guesses it, and when the guess was
// wrong it loads the state of the first wrong frame and runs again from
// there, without picture or sound. The late player is the one on --late-port
// (1 by default; 0 for a game that only reads the first controller, or the
// wrong guesses would change nothing). The two must agree:
//
//   - at fixed points, the machine state, byte for byte;
//   - a state saved, loaded and saved again gives the same bytes;
//   - after such a point, with the same inputs, every picture and every
//     sample of the frames that follow.
//
// The last one is what catches a state that leaves something out: what is not
// in the state shows up on the screen or in the sound some frames later.
//
// --draw-again draws the frames that are run again too (their picture is
// thrown away): for a core in which skipping the picture changes the machine,
// which the test shows as states that differ with pictures that agree.
//
// --sabotage runs one frame again with a wrong input, at the 41st rollback of
// each match, and leaves it so. The test must then fail: it is how to know
// that the game reacts to the late player and that a wrong frame is caught. A
// match with fewer rollbacks sabotages nothing, and the tool says so and ends
// with 2.
//
// Every instance of a match starts from the state the first one had before
// its first frame, as the two sides of a netplay session start from one
// state sent across, and every instance is given the same calendar clock,
// held, as a session gives its two sides. The test says, apart:
//
//   - whether an instance started later begins in that state by itself, given
//     the session's clock and offered no clock at all: a core that reads the
//     computer's clock when it starts does not;
//   - whether the instance that gave its starting state and the one that
//     loaded it stay the same machine: a core may drop on a load something it
//     holds right after it starts, and then the side that sends a state has
//     to load it too.
//
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HostedCore } from '../host/web/hosted-core.mjs'
import { commandLineOf } from './command-line.mjs'

const line = commandLineOf(
  'node determinism.mjs <module.mjs> <game file> [--frames N] [--seeds 1,2,3] [--max-lag F] [--checkpoint F] [--window F] [--late-port P] [--kept-states] [--draw-again] [--hold <button>]... [--sabotage] [--system <file>]... [--option key=value]... [--json <report.json>]',
  2,
  {
    valued: ['frames', 'seeds', 'max-lag', 'checkpoint', 'window', 'late-port', 'json', 'system', 'option', 'hold'],
    said: ['kept-states', 'draw-again', 'sabotage'],
  },
)
const [modulePath, gamePath] = line.files.map((p) => resolve(p))
const FRAMES = Number(line.value('frames', '6000'))
const SEEDS = line.value('seeds', '1,2,3').split(',').map(Number)
const MAX_LAG = Number(line.value('max-lag', '6'))
const CHECKPOINT = Number(line.value('checkpoint', '300'))
const WINDOW = Number(line.value('window', '60'))
const LATE_PORT = Number(line.value('late-port', '1'))
const SHORT_LIVED = !line.has('kept-states')
const SABOTAGE = line.has('sabotage')
/** The rollbacks before the one that --sabotage spoils. */
const BEFORE_SABOTAGE = 40
// Frames run again are drawn too, and their picture thrown away here: for a
// core in which skipping the picture changes the machine.
const DRAW_AGAIN = line.has('draw-again')
const runAgain = (core) => {
  if (!DRAW_AGAIN) return core.runFrameHeadless()
  core.runFrameAs({ present: true, phase: 'replay' })
  core.takeAudio(1 << 20)
}

const game = readFileSync(gamePath)
const systemFiles = Object.fromEntries(line.every('system').map((path) => [basename(path), readFileSync(resolve(path))]))
const coreOptions = line.pairs('option')
const { default: createModule } = await import(pathToFileURL(modulePath).href)
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** A small generator with a seed: the same seed gives the same match. */
function generator(seed) {
  let x = (seed * 2654435761) >>> 0 || 1
  return () => {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17
    x ^= x << 5; x >>>= 0
    return x / 4294967296
  }
}

// RetroPad bits a player may hold: the pad, the four face buttons, Start,
// and the buttons --hold adds.
const EXTRA_BUTTONS = { select: 1 << 2, l: 1 << 10, r: 1 << 11, l2: 1 << 12, r2: 1 << 13, l3: 1 << 14, r3: 1 << 15 }
const HELD = [1 << 4, 1 << 5, 1 << 6, 1 << 7, 1 << 0, 1 << 8, 1 << 1, 1 << 9, 1 << 3]
for (const name of line.every('hold')) {
  if (!(name in EXTRA_BUTTONS)) {
    console.error(`--hold takes one of ${Object.keys(EXTRA_BUTTONS).join(', ')}`)
    process.exit(2)
  }
  HELD.push(EXTRA_BUTTONS[name])
}

/** What one player holds at each frame: buttons change every few frames. */
function inputsOf(next, frames) {
  const out = new Uint16Array(frames)
  let held = 0
  let until = 0
  for (let frame = 0; frame < frames; frame++) {
    if (frame >= until) {
      held = 0
      const count = Math.floor(next() * 3)
      for (let i = 0; i < count; i++) held |= HELD[Math.floor(next() * HELD.length)]
      until = frame + 1 + Math.floor(next() * 24)
    }
    out[frame] = held
  }
  return out
}

/**
 * The calendar clock every instance is given: one start time, held, as the
 * two sides of a session are given. A core that emulates a clock and takes it
 * from the frontend then starts the same on both sides.
 */
const SESSION_CLOCK = { startMs: Date.UTC(2026, 0, 1, 12, 0, 0), utcOffsetSeconds: 0, held: true }

async function bootAlone(clock = SESSION_CLOCK) {
  const core = await HostedCore.create(createModule, {
    game: new Uint8Array(game),
    name: basename(gamePath),
    files: systemFiles,
    options: coreOptions,
    clock,
    moduleOptions: { print: () => {}, printErr: () => {} },
  })
  // Rollback takes a state and loads it back within the run; a core is told so.
  core.setShortLivedStates(SHORT_LIVED)
  return core
}

/** Loads a state the core has to take: one it refuses leaves the machine as it was, and what is compared after it says nothing. */
function load(core, state, what) {
  if (!core.loadState(state)) throw new Error(`the core refused ${what}`)
}

/** The state every instance starts from: the first instance's, before its first frame. */
let start = null

async function boot() {
  const core = await bootAlone()
  if (!start) start = core.saveState()
  else load(core, start, 'the starting state')
  return core
}

const pictureOf = (core) => digest(core.pictureBytes())
function soundOf(core) {
  const m = core.module
  const at = m._rl_audio_data()
  return digest(m.HEAPU8.subarray(at, at + m._rl_audio_frames() * 4))
}

/** `one` is the player whose input is known at once; `two` is the late one. */
function hold(core, one, two) {
  core.setInput(1 - LATE_PORT, one)
  core.setInput(LATE_PORT, two)
}

function present(core, one, two) {
  hold(core, one, two)
  core.runFrame()
  core.takeAudio(1 << 20)
}

function resimulate(core, one, two) {
  hold(core, one, two)
  runAgain(core)
}

async function match(seed) {
  const next = generator(seed)
  const one = inputsOf(next, FRAMES + WINDOW)
  const two = inputsOf(next, FRAMES + WINDOW)

  // ---- the reference: straight through --------------------------------
  const a = await boot()
  const reference = { states: new Map(), pictures: [], sounds: [] }
  for (let frame = 0; frame < FRAMES + WINDOW; frame++) {
    if (frame % CHECKPOINT === 0) reference.states.set(frame, digest(a.saveState()))
    present(a, one[frame], two[frame])
    reference.pictures.push(pictureOf(a))
    reference.sounds.push(soundOf(a))
  }
  reference.last = digest(a.saveState())

  // ---- the same match, played the way rollback plays it ---------------
  const b = await boot()
  const ring = new Map() // frame → the state at the start of that frame
  const used = new Uint16Array(FRAMES + WINDOW) // what player two was taken to hold
  let known = -1 // player two's input is known up to this frame
  const result = {
    seed,
    rollbacks: 0,
    framesRunAgain: 0,
    deepest: 0,
    sabotaged: false,
    stateMismatches: [],
    unstableBytes: [],
    pictureMismatches: [],
    soundMismatches: [],
  }

  const runAgainFrom = (first, last) => {
    load(b, ring.get(first), `the state of frame ${first}`)
    for (let frame = first; frame <= last; frame++) {
      used[frame] = two[Math.min(frame, known)]
      ring.set(frame, b.saveState())
      const wrong = SABOTAGE && result.rollbacks === BEFORE_SABOTAGE && frame === first
      if (wrong) result.sabotaged = true
      resimulate(b, one[frame], wrong ? used[frame] ^ (1 << 4) ^ (1 << 8) : used[frame])
    }
    result.rollbacks++
    result.framesRunAgain += last - first + 1
    result.deepest = Math.max(result.deepest, last - first + 1)
  }

  /** Player two's inputs up to `frame` arrive; wrong guesses are run again. */
  const arrive = (upTo, current) => {
    let firstWrong = -1
    for (let frame = known + 1; frame <= upTo; frame++) {
      if (used[frame] !== two[frame] && firstWrong < 0) firstWrong = frame
    }
    known = upTo
    if (firstWrong >= 0) runAgainFrom(firstWrong, current)
  }

  for (let frame = 0; frame < FRAMES + WINDOW; frame++) {
    const atCheckpoint = frame % CHECKPOINT === 0
    const inWindow = frame % CHECKPOINT < WINDOW

    if (atCheckpoint) {
      // Everything played so far is known now: the two instances must agree.
      if (frame > 0) arrive(frame - 1, frame - 1)
      const state = b.saveState()
      if (digest(state) !== reference.states.get(frame)) result.stateMismatches.push(frame)
      // Saved, loaded and saved again: the same bytes.
      load(b, state, `its own state of frame ${frame}`)
      if (digest(b.saveState()) !== digest(state)) result.unstableBytes.push(frame)
    }

    // In the window after a checkpoint both players are known at once, so
    // every picture and sample can be compared with the reference's.
    if (inWindow) known = frame
    used[frame] = known >= frame ? two[frame] : known >= 0 ? two[known] : 0
    ring.set(frame, b.saveState())
    ring.delete(frame - MAX_LAG - 2)
    present(b, one[frame], used[frame])
    if (inWindow) {
      if (pictureOf(b) !== reference.pictures[frame]) result.pictureMismatches.push(frame)
      if (soundOf(b) !== reference.sounds[frame]) result.soundMismatches.push(frame)
    } else {
      // Outside it, player two's inputs arrive late, a few frames at a time.
      const oldest = Math.max(known, frame - MAX_LAG)
      const upTo = Math.min(frame, oldest + Math.floor(next() * 3))
      if (upTo > known) arrive(upTo, frame)
    }
  }
  // The match is over and every input is known: the same machine at the end.
  const last = FRAMES + WINDOW - 1
  arrive(last, last)
  if (digest(b.saveState()) !== reference.last) result.stateMismatches.push(last + 1)
  return result
}

function timed(fn, repeat) {
  const start = performance.now()
  for (let i = 0; i < repeat; i++) fn()
  return (performance.now() - start) / repeat
}

/** A fast, non-cryptographic summary of bytes: FNV-1a, 32 bits. */
function fnv1a(bytes) {
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

async function costs() {
  const core = await boot()
  const next = generator(99)
  const one = inputsOf(next, 2000)
  const two = inputsOf(next, 2000)
  for (let frame = 0; frame < 600; frame++) present(core, one[frame], two[frame])
  let frame = 600
  const state = core.saveState()
  const measured = {
    frameMs: timed(() => { present(core, one[frame], two[frame]); frame++ }, 600),
    frameAgainMs: timed(() => { resimulate(core, one[frame], two[frame]); frame++ }, 600),
    stateBytes: state.length,
    saveMs: timed(() => core.saveState(), 300),
    loadMs: timed(() => load(core, state, 'its own state'), 300),
    sha256Ms: timed(() => digest(state), 100),
    fnv1aMs: timed(() => fnv1a(state), 20),
  }
  // What one frame of a rollback match costs on top of the frame itself:
  // a state saved every frame, and a rollback of seven frames now and then.
  measured.rollbackOfSevenMs = measured.loadMs + 7 * (measured.frameAgainMs + measured.saveMs)
  return measured
}

/** Whether putting the game back gives the machine a fresh instance has. */
async function factoryReset() {
  const next = generator(7)
  const before = inputsOf(next, 500)
  const after = inputsOf(next, 300)
  const play = (core, inputs) => {
    for (let i = 0; i < inputs.length; i++) {
      core.setInput(0, inputs[i])
      core.setInput(1, 0)
      core.runFrame()
      core.takeAudio(1 << 20)
    }
  }
  const fresh = await boot()
  play(fresh, after)
  const expected = digest(fresh.saveState())

  const outcome = {}
  // The core's own reset, as the reset button of the console.
  const reset = await boot()
  play(reset, before)
  reset.reset()
  play(reset, after)
  outcome.reset = digest(reset.saveState()) === expected

  // The game taken out and put back, in the same instance.
  const reloaded = await boot()
  play(reloaded, before)
  const m = reloaded.module
  const path = m.stringToNewUTF8(`/rl/game/${basename(gamePath)}`)
  m._rl_unload_game()
  let loaded
  if (m._rl_content_needs_file(path)) {
    loaded = m._rl_load_game(0, 0, path)
  } else {
    const data = m._rl_alloc(game.length)
    if (!data) throw new Error('the module has no room for the game')
    m.HEAPU8.set(game, data)
    loaded = m._rl_load_game(data, game.length, path)
  }
  if (loaded) {
    reloaded.setShortLivedStates(SHORT_LIVED)
    play(reloaded, after)
    outcome.gameReloaded = digest(reloaded.saveState()) === expected
  } else {
    outcome.gameReloaded = null
  }
  return outcome
}

const probe = await boot()
const info = probe.info
const startedAt = Date.now()
console.log(`${info.library} ${info.version}  ${info.fps.toFixed(4)} fps  (states: ${SHORT_LIVED ? 'short-lived' : 'kept'})`)
console.log(`${FRAMES} frames a match, the player on port ${LATE_PORT} up to ${MAX_LAG} frames late, a checkpoint every ${CHECKPOINT} frames, ${WINDOW} frames compared after each`)

const matches = []
let failed = false
for (const seed of SEEDS) {
  const result = await match(seed)
  matches.push(result)
  const ok = result.stateMismatches.length + result.unstableBytes.length + result.pictureMismatches.length + result.soundMismatches.length === 0
  failed ||= !ok
  const first = (list) => (list.length ? `${list.length}, the first at frame ${list[0]}` : 'none')
  if (SABOTAGE && !result.sabotaged) {
    console.log(`  seed ${seed}: nothing was sabotaged, the match had ${result.rollbacks} rollbacks and the wrong input goes into the ${BEFORE_SABOTAGE + 1}st: ask for more frames`)
    continue
  }
  console.log(
    `  ${ok ? 'ok  ' : 'FAIL'} seed ${seed}: ${result.rollbacks} rollbacks, ${result.framesRunAgain} frames run again, the deepest ${result.deepest}`
    + (ok ? '' : `\n       states that differ: ${first(result.stateMismatches)}; unstable bytes: ${first(result.unstableBytes)}; pictures: ${first(result.pictureMismatches)}; sound: ${first(result.soundMismatches)}`),
  )
}

const measured = await costs()
console.log(
  `costs: frame ${measured.frameMs.toFixed(3)} ms, a frame run again ${measured.frameAgainMs.toFixed(3)} ms, `
  + `state ${measured.stateBytes} bytes, save ${measured.saveMs.toFixed(3)} ms, load ${measured.loadMs.toFixed(3)} ms, `
  + `SHA-256 ${measured.sha256Ms.toFixed(3)} ms, FNV-1a ${measured.fnv1aMs.toFixed(3)} ms; `
  + `a rollback of seven frames ${measured.rollbackOfSevenMs.toFixed(2)} ms`,
)
const reset = await factoryReset()

// An instance started now, some seconds after the first: the same start by
// itself? Asked twice: given the session's clock, and offered no clock at all.
while (Date.now() - startedAt < 2100) await new Promise((done) => setTimeout(done, 100))
const late = await bootAlone()
const startsAlike = digest(late.saveState()) === digest(start)
const firstUnclocked = await bootAlone(false)
const firstUnclockedState = digest(firstUnclocked.saveState())
await new Promise((done) => setTimeout(done, 2100))
const lateUnclocked = await bootAlone(false)
const startsAlikeUnclocked = digest(lateUnclocked.saveState()) === firstUnclockedState
console.log(
  `start: given the session's clock, an instance started later ${startsAlike ? 'begins in the same state' : 'does NOT begin in the same state: a session has to send one side\'s state to the other'}; `
  + `offered no clock, it ${startsAlikeUnclocked ? 'begins in the same state too' : 'does NOT'}`,
)

// The instance that gives its starting state and the one that loads it: the
// same machine from then on? A core may drop, on a load, something it holds
// right after it starts; the side that sends a state then has to load it too.
const giver = await bootAlone()
const taker = await bootAlone()
load(taker, giver.saveState(), 'the starting state')
const quiet = new Uint16Array(1)
let giverStaysAlike = true
for (let frame = 0; frame < 120 && giverStaysAlike; frame++) {
  for (const core of [giver, taker]) {
    core.setInput(0, quiet[0])
    core.setInput(1, quiet[0])
    core.runFrameHeadless()
  }
  giverStaysAlike = digest(giver.saveState()) === digest(taker.saveState())
}
console.log(`starting state: the instance that gave it and the one that loaded it ${giverStaysAlike ? 'stay the same machine' : 'do NOT stay the same machine: the side that sends a state has to load it too'}`)
const says = (value) => (value === null ? 'the core refused the game' : value ? 'the same machine as a fresh instance' : 'NOT the machine a fresh instance has')
console.log(`reset: the core's reset gives ${says(reset.reset)}; the game taken out and put back gives ${says(reset.gameReloaded)}`)

const jsonPath = line.value('json')
if (jsonPath) {
  writeFileSync(resolve(jsonPath), `${JSON.stringify({ info, frames: FRAMES, maxLag: MAX_LAG, checkpoint: CHECKPOINT, window: WINDOW, latePort: LATE_PORT, shortLived: SHORT_LIVED, matches, costs: measured, reset, startsAlike, startsAlikeUnclocked, giverStaysAlike }, null, 2)}\n`)
}
if (SABOTAGE && matches.some((result) => !result.sabotaged)) process.exit(2)
process.exit(failed ? 1 : 0)
