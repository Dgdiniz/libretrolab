// Runs a core linked with rl_host without a browser and reports what it did.
//
// usage: node headless.mjs <module.mjs> <game file> [--frames N] [--json <report.json>]
//          [--system <file>]... [--option key=value]... [--short-lived-states]
//
// --system places a file in the core's system directory (a BIOS the core
// needs); --option sets one of the core's options before the game loads.
//
// The run is scripted: the same buttons are pressed at the same frames every
// time, so two runs must produce the same pictures, the same samples and the
// same machine state. The report says whether they did.
//
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { commandLineOf } from './command-line.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const line = commandLineOf(
  'node headless.mjs <module.mjs> <game file> [--frames N] [--json <report.json>] [--system <file>]... [--option key=value]... [--short-lived-states]',
  2,
  { valued: ['frames', 'json', 'system', 'option'], said: ['short-lived-states'] },
)
const [modulePath, gamePath] = line.files.map((p) => resolve(p))
const FRAMES = Number(line.value('frames', '600'))
const game = readFileSync(gamePath)
const systemFiles = line.every('system').map((path) => [basename(path), readFileSync(resolve(path))])
const coreOptions = line.pairs('option')
const { default: createCore } = await import(pathToFileURL(modulePath).href)

/** The names of the environment requests, read from the API header itself. */
function environmentNames() {
  const header = readFileSync(resolve(here, '../host/include/libretro.h'), 'utf8')
  const names = new Map()
  const define = /^#define\s+(RETRO_ENVIRONMENT_[A-Z0-9_]+)\s+\(?\s*(\d+)\s*(\|\s*RETRO_ENVIRONMENT_EXPERIMENTAL)?\s*(\|\s*RETRO_ENVIRONMENT_PRIVATE)?\s*\)?/gm
  for (const m of header.matchAll(define)) {
    const value = Number(m[2]) | (m[3] ? 0x10000 : 0) | (m[4] ? 0x20000 : 0)
    if (!names.has(value)) names.set(value, m[1].replace('RETRO_ENVIRONMENT_', ''))
  }
  return names
}

/** Which buttons controller 1 holds at a frame: a fixed, repeatable script. */
function buttonsAt(frame) {
  const step = Math.floor(frame / 20)
  const order = [0, 1 << 8, 1 << 0, 1 << 4, 1 << 5, 1 << 6, 1 << 7, 1 << 3, (1 << 8) | (1 << 4)]
  return order[step % order.length]
}

const SHORT_LIVED = line.has('short-lived-states')

/** Bytes of the core's memory: with no room for them the address would be 0, and writing there spoils the core's own. */
function room(core, length) {
  const at = core._rl_alloc(length)
  if (!at) throw new Error(`the module has no room for ${length} bytes`)
  return at
}

async function boot() {
  const core = await createCore({ printErr: (text) => process.stderr.write(`${text}\n`) })
  // Rollback takes a state and loads it back within the run; a core is told so.
  if (SHORT_LIVED) {
    core._rl_set_fast_savestates(1)
    core._rl_set_savestate_context(3)
  }
  core.FS.mkdirTree('/rl/system')
  core.FS.mkdirTree('/rl/save')
  for (const [name, bytes] of systemFiles) core.FS.writeFile(`/rl/system/${name}`, bytes)
  core._rl_set_directories(core.stringToNewUTF8('/rl/system'), core.stringToNewUTF8('/rl/save'))
  // One calendar clock for every instance, held: a core that emulates a clock
  // then starts the same each time, and the instances can be compared.
  core._rl_set_start_time(Date.UTC(2026, 0, 1, 12, 0, 0) / 1000, 0, 0)
  core._rl_set_clock_held(1)
  // Options before the core starts, as RetroArch sets them: a core may read
  // one as it starts.
  for (const [key, value] of coreOptions) {
    if (!core._rl_set_option(core.stringToNewUTF8(key), core.stringToNewUTF8(value))) throw new Error(`option ${key} refused`)
  }
  if (!core._rl_init()) throw new Error('rl_init failed')
  // The core says, per kind of file, whether it wants the bytes or the file.
  const path = `/rl/game/${basename(gamePath)}`
  const pathPointer = core.stringToNewUTF8(path)
  let loaded
  if (core._rl_content_needs_file(pathPointer)) {
    core.FS.mkdirTree('/rl/game')
    core.FS.writeFile(path, game)
    loaded = core._rl_load_game(0, 0, pathPointer)
  } else {
    const data = room(core, game.length)
    core.HEAPU8.set(game, data)
    loaded = core._rl_load_game(data, game.length, pathPointer)
  }
  if (!loaded) throw new Error('rl_load_game failed')
  return core
}

function frameBytes(core) {
  const at = core._rl_video_data()
  const size = at ? core._rl_video_width() * core._rl_video_height() * 4 : 0
  return core.HEAPU8.subarray(at, at + size)
}

function audioBytes(core) {
  const at = core._rl_audio_data()
  return core.HEAPU8.subarray(at, at + core._rl_audio_frames() * 4)
}

function saveState(core) {
  const size = core._rl_state_size()
  const at = room(core, size)
  const ok = core._rl_state_save(at, size)
  const bytes = core.HEAPU8.slice(at, at + size)
  core._rl_free(at)
  if (!ok) throw new Error('rl_state_save failed')
  return bytes
}

function loadState(core, bytes) {
  const at = room(core, bytes.length)
  core.HEAPU8.set(bytes, at)
  const ok = core._rl_state_load(at, bytes.length)
  core._rl_free(at)
  if (!ok) throw new Error('rl_state_load failed')
}

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** The sample rates the core reported, in the order it first reported each. */
const ratesSeen = []

/** Runs frames [from, to) and returns what came out of them. */
function run(core, from, to, { headless = false } = {}) {
  const picture = createHash('sha256')
  const sound = createHash('sha256')
  let samples = 0
  let expected = 0
  let fresh = 0
  for (let frame = from; frame < to; frame++) {
    core._rl_set_input(0, buttonsAt(frame))
    if (headless) {
      core._rl_run_frame_headless()
      continue
    }
    // A core may change its sample rate as the game runs: a frame is
    // expected to bring what the rate it began with gives.
    const rate = core._rl_sample_rate()
    if (!ratesSeen.includes(rate)) ratesSeen.push(rate)
    expected += rate / core._rl_fps()
    core._rl_run_frame()
    picture.update(frameBytes(core))
    sound.update(audioBytes(core))
    samples += core._rl_audio_frames()
    fresh += core._rl_video_fresh()
  }
  return { picture: picture.digest('hex'), sound: sound.digest('hex'), samples, expected, fresh }
}

function timed(fn, repeat = 1) {
  const start = performance.now()
  for (let i = 0; i < repeat; i++) fn()
  return (performance.now() - start) / repeat
}

const half = Math.floor(FRAMES / 2)
const names = environmentNames()

// Run 1: straight through, with a state taken half way.
const a = await boot()
const info = {
  library: `${a.UTF8ToString(a._rl_library_name())} ${a.UTF8ToString(a._rl_library_version())}`.trim(),
  extensions: a.UTF8ToString(a._rl_valid_extensions()),
  needFullpath: !!a._rl_need_fullpath(),
  fps: a._rl_fps(),
  sampleRate: a._rl_sample_rate(),
  base: `${a._rl_base_width()}x${a._rl_base_height()}`,
  max: `${a._rl_max_width()}x${a._rl_max_height()}`,
  aspect: a._rl_aspect_ratio(),
  region: a._rl_region() === 0 ? 'NTSC' : 'PAL',
  hostAbi: a._rl_host_abi(),
}
const firstHalf = run(a, 0, half)
const stateAtHalf = saveState(a)
const secondHalf = run(a, half, FRAMES)
const stateAtEnd = saveState(a)
info.pixelFormat = ['0RGB1555', 'XRGB8888', 'RGB565'][a._rl_pixel_format()] ?? String(a._rl_pixel_format())
info.picture = `${a._rl_video_width()}x${a._rl_video_height()}`

// The same state again, and what follows it, must repeat exactly.
loadState(a, stateAtHalf)
const stateReloaded = saveState(a)
const replay = run(a, half, FRAMES)
const stateAfterReplay = saveState(a)

// Run 2: a second instance, the first half without picture or sound.
const b = await boot()
run(b, 0, half, { headless: true })
const stateHeadlessHalf = saveState(b)
const secondHalfB = run(b, half, FRAMES)
const stateEndB = saveState(b)

// Run 3: a third instance, straight through, to compare the first half too.
const c = await boot()
const firstHalfC = run(c, 0, half)

const checks = {
  'two runs give the same pictures and samples': firstHalf.picture === firstHalfC.picture && firstHalf.sound === firstHalfC.sound,
  'a loaded state saves back to the same bytes': digest(stateReloaded) === digest(stateAtHalf),
  'what follows a loaded state repeats': replay.picture === secondHalf.picture && replay.sound === secondHalf.sound,
  'the machine ends in the same state after the replay': digest(stateAfterReplay) === digest(stateAtEnd),
  'frames run without picture or sound leave the same state': digest(stateHeadlessHalf) === digest(stateAtHalf),
  'and the same frames follow them': secondHalfB.picture === secondHalf.picture && secondHalfB.sound === secondHalf.sound && digest(stateEndB) === digest(stateAtEnd),
  'the picture changes over the run': firstHalf.picture !== secondHalf.picture,
  'no sample was dropped': a._rl_audio_overflowed() === 0,
}

// Costs, measured on a fourth instance so the numbers above are untouched.
const d = await boot()
run(d, 0, 120)
let frame = 120
const costs = {
  frameMs: timed(() => { d._rl_set_input(0, buttonsAt(frame++)); d._rl_run_frame() }, 600),
  frameHeadlessMs: timed(() => { d._rl_set_input(0, buttonsAt(frame++)); d._rl_run_frame_headless() }, 600),
  stateBytes: d._rl_state_size(),
}
const sample = saveState(d)
costs.stateSaveMs = timed(() => saveState(d), 200)
costs.stateLoadMs = timed(() => loadState(d, sample), 200)
costs.stateHashMs = timed(() => digest(sample), 200)

const requests = []
for (let i = 0; i < a._rl_env_count(); i++) {
  const command = a._rl_env_command(i)
  requests.push({
    command,
    name: names.get(command) ?? `unknown (${command})`,
    calls: a._rl_env_calls(i),
    result: { 1: 'answered', 2: 'declined', 3: 'unknown' }[a._rl_env_result(i)],
  })
}
const options = []
for (let i = 0; i < a._rl_option_count(); i++) {
  options.push({ key: a.UTF8ToString(a._rl_option_key(i)), value: a.UTF8ToString(a._rl_option_value(i)) })
}

const wasmPath = modulePath.replace(/\.mjs$/, '.wasm')
const wasmBytes = readFileSync(wasmPath)
const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes)).map((i) => `${i.module}.${i.name}`)

const report = {
  states: SHORT_LIVED ? 'short-lived' : 'kept',
  module: { wasmBytes: wasmBytes.length, jsBytes: readFileSync(modulePath).length, sha256: digest(wasmBytes), imports },
  game: { bytes: game.length, sha256: digest(game) },
  info,
  frames: FRAMES,
  samples: firstHalf.samples + secondHalf.samples,
  expectedSamples: Math.round(firstHalf.expected + secondHalf.expected),
  sampleRates: [...ratesSeen],
  freshPictures: firstHalf.fresh + secondHalf.fresh,
  digests: { picture: [firstHalf.picture, secondHalf.picture], sound: [firstHalf.sound, secondHalf.sound], stateAtEnd: digest(stateAtEnd) },
  checks,
  costs,
  requests,
  options,
}
const jsonPath = line.value('json')
if (jsonPath) writeFileSync(resolve(jsonPath), `${JSON.stringify(report, null, 2)}\n`)

const failed = Object.entries(checks).filter(([, ok]) => !ok)
console.log(`${info.library}  ${info.picture} ${info.pixelFormat}  ${info.fps.toFixed(4)} fps  ${report.sampleRates.join(' Hz, then ')} Hz  ${info.region}  (states: ${report.states})`)
console.log(`module: ${(wasmBytes.length / 1024).toFixed(0)} KiB wasm, ${imports.length} imports`)
console.log(`${FRAMES} frames: ${report.samples} sample frames (expected about ${report.expectedSamples}), ${report.freshPictures} new pictures`)
for (const [name, ok] of Object.entries(checks)) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`)
console.log(`costs: frame ${costs.frameMs.toFixed(3)} ms, without picture or sound ${costs.frameHeadlessMs.toFixed(3)} ms, state ${costs.stateBytes} bytes, save ${costs.stateSaveMs.toFixed(3)} ms, load ${costs.stateLoadMs.toFixed(3)} ms, hash ${costs.stateHashMs.toFixed(3)} ms`)
console.log(`requests: ${requests.map((r) => `${r.name}${r.result === 'answered' ? '' : ` [${r.result}]`} x${r.calls}`).join(', ')}`)
console.log(`options: ${options.length}`)
process.exit(failed.length ? 1 : 0)
