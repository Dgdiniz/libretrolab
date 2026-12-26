// A core linked with rl_host, as one JavaScript object.
//
// The module the linker produces exports the rl_* functions; this wraps them
// so a program deals in bytes, numbers and typed arrays and never in
// addresses. It runs wherever the module runs: a page, a worker, Node.
//
// One HostedCore is one module instance holding one game. A second instance
// (a determinism check, the other side of a netplay test) is a second module.
//
// SPDX-License-Identifier: MIT

const SYSTEM_DIR = '/rl/system'
const SAVE_DIR = '/rl/save'
const GAME_DIR = '/rl/game'

/** Samples the sound queue holds before it drops the oldest: about 0.7 s at 48 kHz. */
const AUDIO_QUEUE_SAMPLES = 65536

/** What becomes of the machine a frame leaves (enum retro_execution_phase). */
const PHASES = { retained: 0, replay: 1, speculative: 2 }

/** The name the canvas for the graphics card is registered under in the module. */
const GPU_TARGET = '!rl-gpu'

/**
 * The calendar clock of this computer, as a core that emulates a clock is
 * given it: the time now, the local offset from UTC, and the zone.
 */
export function clockOfThisComputer(now = new Date()) {
  const year = now.getFullYear()
  // Standard time is the offset a zone keeps when no daylight saving is in
  // effect: the smaller of the year's two offsets east of UTC.
  const january = -new Date(year, 0, 1).getTimezoneOffset() * 60
  const july = -new Date(year, 6, 1).getTimezoneOffset() * 60
  let name = ''
  try {
    name = new Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch {
    name = ''
  }
  return {
    startMs: now.getTime(),
    utcOffsetSeconds: -now.getTimezoneOffset() * 60,
    held: false,
    zone: { standardOffsetSeconds: Math.min(january, july), name },
  }
}

function messageOf(module) {
  const at = module._rl_last_message()
  return at ? module.UTF8ToString(at).trim() : ''
}

/**
 * `length` bytes of the module's memory. It throws where there is no room:
 * the address would be 0, and what is written there goes over the core's own
 * memory.
 */
function room(module, length) {
  const at = module._rl_alloc(length)
  if (!at) throw new Error(`the module has no room for ${length} bytes`)
  return at
}

/** Runs `use` with each text in the module's memory, in the order given, and frees them. */
function withTexts(module, texts, use) {
  const pointers = texts.map((text) => module.stringToNewUTF8(text))
  try {
    return use(...pointers)
  } finally {
    for (const at of pointers) module._rl_free(at)
  }
}

// What rl_host.h and libretrolab.h number.
const DEBUG_FAMILIES = { memory: 1, cpu: 2, exec: 4, break: 8, disasm: 16, log: 32, calls: 64 }
const REGION_FLAGS = { writable: 1, system: 2, save: 4, video: 8, addressed: 16, bigEndian: 32 }
const REGISTER_FLAGS = { pc: 1, sp: 2, flags: 4, readOnly: 8 }
const EXEC_MODES = { run: 1, step: 2, finish: 3 }
const EXEC_REASONS = { 1: 'frame-end', 2: 'break', 3: 'stepped', 4: 'budget', 5: 'error' }
const BREAK_KINDS = { execute: 1, read: 2, write: 4 }
const ACCESS_NAMES = { 1: 'execute', 2: 'read', 4: 'write' }
const FRAME_KINDS = { 1: 'call', 2: 'interrupt' }
/** The bytes of one logged instruction: eight 32-bit words. */
const LOGGED_BYTES = 32
/** The lines one call of the core's decoder writes at most. */
const DECODE_MAX = 256

export class HostedCore {
  /**
   * @param {(options?: object) => Promise<object>} createModule the module's factory
   * @param {{ game: Uint8Array, name: string, files?: Record<string, Uint8Array>, siblings?: Record<string, Uint8Array>, options?: Array<[string, string]>, moduleOptions?: object }} input
   *   `name` is the game's file name (the core reads its extension); `files`
   *   are placed in the system directory before the core starts (a BIOS);
   *   `siblings` are placed beside the game (the tracks a cue sheet names);
   *   `options` are pairs of a core option's key and value, set before the
   *   core starts, as RetroArch sets them: the host keeps a value until the
   *   core declares its option, and a core that reads an option as it starts
   *   (Opera reads its random seed then) reads the value given. A key the
   *   core never declares is kept and changes nothing.
   *
   *   `clock` is the calendar clock a core that emulates one starts from:
   *   `{ startMs, utcOffsetSeconds, held, zone: { standardOffsetSeconds, name } }`.
   *   Left out, it is this computer's clock at this moment, running. Two
   *   instances given the same `startMs` start with the same clock, and
   *   `held: true` keeps the core from reading the time again, which is what
   *   the two sides of a netplay session and an input replay need. `false`
   *   offers the core no clock: it then does what it did before frontends
   *   offered one.
   *
   *   `drawFramesRunAgain: true` is for a core in which the picture is part
   *   of the machine (its renderer sets something the game can read): a
   *   frame run again is then drawn like any other, and its picture and
   *   sound are thrown away here. The determinism test says which cores
   *   need it: states that differ while the pictures agree.
   *
   *   A game the core reads as a file, and every sibling, is handed to the
   *   module's file system without a copy: the caller must not use those
   *   arrays afterwards. A disc image is hundreds of megabytes, and a second
   *   copy of it is what a page runs out of memory on.
   *
   *   `gpuCanvas` is a canvas (or an OffscreenCanvas) a core that draws with
   *   the graphics card may take a WebGL 2 context on. It belongs to this
   *   instance for its life: a context stays on its canvas. Each picture
   *   the core draws there is left on that canvas, at the picture's size
   *   (`picture.width` by `picture.height`), right side up, until the next
   *   frame runs. A module linked without that support, or a core that
   *   draws in software, leaves the canvas alone.
   *
   *   `startDisc` is, for a game whose playlist names several discs, the
   *   disc to start on: `{ index, file }`, from 0, and the disc's file name
   *   among the siblings. A core that can be told it before the game loads
   *   is told it; one that cannot, or that starts on its first disc all the
   *   same, has the disc swapped in once the game has loaded. It throws when
   *   the core takes it neither way.
   */
  static async create(createModule, { game, name, files = {}, siblings = {}, options = [], clock, drawFramesRunAgain = false, gpuCanvas = null, moduleOptions = {}, startDisc = null }) {
    // A copy: the factory turns the object it is given into the module itself,
    // so two instances made from one options object would be one instance.
    const module = await createModule({ ...moduleOptions })
    for (const dir of [SYSTEM_DIR, SAVE_DIR, GAME_DIR]) module.FS.mkdirTree(dir)
    for (const [file, bytes] of Object.entries(files)) module.FS.writeFile(`${SYSTEM_DIR}/${file}`, bytes)
    for (const [file, bytes] of Object.entries(siblings)) {
      module.FS.writeFile(`${GAME_DIR}/${file}`, bytes, { canOwn: true })
    }
    withTexts(module, [SYSTEM_DIR, SAVE_DIR], (system, save) => module._rl_set_directories(system, save))
    if (gpuCanvas && module.specialHTMLTargets && module._rl_gpu_offer) {
      module.specialHTMLTargets[GPU_TARGET] = gpuCanvas
      withTexts(module, [GPU_TARGET], (target) => module._rl_gpu_offer(target))
    }
    if (clock !== false) {
      const own = clockOfThisComputer()
      const startMs = clock?.startMs ?? own.startMs
      const seconds = Math.floor(startMs / 1000)
      module._rl_set_start_time(seconds, Math.round((startMs - seconds * 1000) * 1e6), clock?.utcOffsetSeconds ?? own.utcOffsetSeconds)
      module._rl_set_clock_held(clock?.held ? 1 : 0)
      const zone = clock?.zone ?? (clock?.utcOffsetSeconds === undefined ? own.zone : null)
      if (zone) {
        withTexts(module, [zone.name ?? ''], (zoneName) => module._rl_set_time_zone(zone.standardOffsetSeconds, zoneName))
      }
    }
    for (const [key, value] of options) {
      const taken = withTexts(module, [key, value], (k, v) => module._rl_set_option(k, v))
      if (!taken) throw new Error(`the host has no room left for the option ${key}`)
    }
    if (!module._rl_init()) throw new Error('the core refused to start')

    const starts = startDisc && startDisc.index > 0 ? startDisc.index : null
    if (starts !== null) {
      withTexts(module, [`${GAME_DIR}/${startDisc.file}`], (disc) => module._rl_disc_set_initial(starts, disc))
    }

    // The core says, per kind of file, whether it wants the bytes or the file.
    const path = `${GAME_DIR}/${name}`
    const loaded = withTexts(module, [path], (pathPointer) => {
      if (module._rl_content_needs_file(pathPointer)) {
        module.FS.writeFile(path, game, { canOwn: true })
        return module._rl_load_game(0, 0, pathPointer)
      }
      const data = room(module, game.length)
      module.HEAPU8.set(game, data)
      return module._rl_load_game(data, game.length, pathPointer)
    })
    if (!loaded) {
      const shown = messageOf(module)
      throw new Error(`the core refused the game ${name}${shown ? `: ${shown}` : ''}`)
    }
    const core = new HostedCore(module, { drawFramesRunAgain })
    if (starts !== null && core.disc !== starts && !core.swapDisc(starts)) {
      core.unload()
      throw new Error(`the core did not take disc ${starts + 1} of the game ${name}`)
    }
    return core
  }

  constructor(module, { drawFramesRunAgain = false } = {}) {
    this.module = module
    this.drawFramesRunAgain = drawFramesRunAgain
    /** The last frame was run again and drawn for the core alone: nobody is to show it. */
    this.drawnForTheCore = false
    this.queue = new Float32Array(AUDIO_QUEUE_SAMPLES)
    this.queueStart = 0
    this.queueLength = 0
    this.queueDropped = 0
  }

  // ---- what the core says about itself and the game ---------------------

  get info() {
    const m = this.module
    return {
      library: m.UTF8ToString(m._rl_library_name()),
      version: m.UTF8ToString(m._rl_library_version()),
      extensions: m.UTF8ToString(m._rl_valid_extensions()),
      fps: m._rl_fps(),
      sampleRate: m._rl_sample_rate(),
      baseWidth: m._rl_base_width(),
      baseHeight: m._rl_base_height(),
      maxWidth: m._rl_max_width(),
      maxHeight: m._rl_max_height(),
      aspectRatio: m._rl_aspect_ratio(),
      region: m._rl_region() === 0 ? 'NTSC' : 'PAL',
      pixelFormat: ['0RGB1555', 'XRGB8888', 'RGB565'][m._rl_pixel_format()] ?? 'unknown',
      hostAbi: m._rl_host_abi(),
    }
  }

  get frameCount() {
    return this.module._rl_frame_count()
  }

  /** The module's memory: the picture and the samples are read straight from it. */
  get memoryBuffer() {
    return this.module.HEAPU8.buffer
  }

  // ---- running -----------------------------------------------------------

  /** The buttons of one port, one bit per RetroPad button, from the next frame on. */
  setInput(port, buttons) {
    this.module._rl_set_input(port, buttons >>> 0)
  }

  /**
   * A port's analog stick from the next frame on: `stick` 0 the left, 1 the
   * right; `x` and `y` from -32768 to 32767, right and down positive.
   */
  setAnalog(port, stick, x, y) {
    this.module._rl_set_analog(port, stick, x | 0, y | 0)
  }

  /**
   * Plugs a controller into a port: the `device` of one of its kinds
   * (`portKinds`), or one of libretro's own numbers. A game that is running is
   * told at once, and those that load after start with it. Whether the host has
   * the port.
   */
  setPortDevice(port, device) {
    return !!this.module._rl_set_port_device(port, device)
  }

  /** The kinds of controller the core offers for a port, each `{ device, name }`; none when it names none. */
  portKinds(port) {
    const m = this.module
    return Array.from({ length: m._rl_port_kind_count(port) }, (_, index) => ({
      device: m._rl_port_kind_device(port, index),
      name: m.UTF8ToString(m._rl_port_kind_name(port, index)),
    }))
  }

  /**
   * A key pressed or let go: a RETROK_ code, the character it types (a string
   * or a code point; 0 for none) and the RETROKMOD_ bits held. The core sees
   * it from the next frame on.
   */
  setKey(keycode, down, character = 0, modifiers = 0) {
    const point = typeof character === 'string' ? (character.codePointAt(0) ?? 0) : character
    this.module._rl_set_key(keycode, down ? 1 : 0, point >>> 0, modifiers)
  }

  /** The mouse's motion in pixels, added up until the next frame takes it. */
  moveMouse(dx, dy) {
    this.module._rl_move_mouse(dx | 0, dy | 0)
  }

  /** The mouse buttons held: 1 the left, 2 the right, 4 the middle, 8 and 16 the side ones. */
  setMouseButtons(buttons) {
    this.module._rl_set_mouse_buttons(buttons >>> 0)
  }

  /** Wheel steps, up and right positive, added up until the next frame takes them. */
  scrollMouse(vertical, horizontal = 0) {
    this.module._rl_scroll_mouse(vertical | 0, horizontal | 0)
  }

  /**
   * A finger on the picture, or the mouse for a core that wants a place on it:
   * `x` and `y` from -32767 (left, top) to 32767 (right, bottom), a larger
   * number for a place outside; `down` while it is held. From the next frame on.
   */
  setPointer(x, y, down) {
    this.module._rl_set_pointer(x | 0, y | 0, down ? 1 : 0)
  }

  /** Runs one frame and queues its samples. */
  runFrame() {
    const m = this.module
    this.drawnForTheCore = false
    m._rl_run_frame()
    const frames = m._rl_audio_frames()
    if (frames > 0) this.#queueSamples(m._rl_audio_data(), frames * 2)
  }

  /**
   * Runs again a frame that ran before, with corrected input: no picture, no
   * sound, and the core is told it is a replay. It is what rollback does.
   */
  runFrameHeadless() {
    // Told it is a replay either way; drawn only where the core needs it.
    this.drawnForTheCore = this.drawFramesRunAgain
    if (this.drawFramesRunAgain) this.module._rl_run_frame_as(1, PHASES.replay)
    else this.module._rl_run_frame_headless()
  }

  /**
   * Runs one frame saying both things apart: whether its picture and sound
   * are wanted, and what becomes of the machine it leaves: 'retained' (run
   * for the first time and kept), 'replay' (run again with corrected input)
   * or 'speculative' (thrown away, as run-ahead does).
   */
  runFrameAs({ present = true, phase = 'retained' } = {}) {
    const m = this.module
    if (!(phase in PHASES)) throw new Error(`no such phase: ${phase}`)
    this.drawnForTheCore = false
    m._rl_run_frame_as(present ? 1 : 0, PHASES[phase])
    if (!present) return
    const frames = m._rl_audio_frames()
    if (frames > 0) this.#queueSamples(m._rl_audio_data(), frames * 2)
  }

  reset() {
    this.module._rl_reset()
  }

  /**
   * Whether the core asked for its game to be ended: it is over, or it cannot
   * go on, and `lastMessage` has what the core said of it. No frame runs from
   * then on.
   */
  get ended() {
    return !!this.module._rl_ended?.()
  }

  /** The message the core asked to be shown in the last frame, or as its game loaded; empty with none. */
  get lastMessage() {
    return messageOf(this.module)
  }

  // ---- picture -----------------------------------------------------------

  /**
   * The last picture: its size, whether the last frame brought it (`fresh`),
   * and where it is in the module's memory, 8-bit RGBA with no padding.
   * `pointer` and `length` are 0 for one that is not there: before the game's
   * first, or drawn with the graphics card and left on the canvas.
   */
  get picture() {
    const m = this.module
    const width = m._rl_video_width()
    const height = m._rl_video_height()
    const pointer = m._rl_video_data()
    return { pointer, length: pointer ? width * height * 4 : 0, width, height, fresh: !this.drawnForTheCore && !!m._rl_video_fresh() }
  }

  /** A view of the last picture, valid until the next frame runs; empty for one that is not in memory. */
  pictureBytes() {
    const { pointer, length } = this.picture
    return this.module.HEAPU8.subarray(pointer, pointer + length)
  }

  // ---- drawing with the graphics card -------------------------------------

  /** Whether the core draws with the graphics card, on the canvas it was given. */
  get gpuActive() {
    return !!this.module._rl_gpu_active?.()
  }

  /** Whether the browser has taken the context away: frames run, nothing is drawn. */
  get gpuLost() {
    return !!this.module._rl_gpu_lost?.()
  }

  /** How many times the context came back after being lost. */
  get gpuRestores() {
    return this.module._rl_gpu_restores?.() ?? 0
  }

  /** Bytes the core copied into buffers on the card by mapping them, since the module started. */
  get gpuMappedBytes() {
    return this.module._rl_gpu_mapped_bytes?.() ?? 0
  }

  /** The functions the core asked for that this browser does not offer. */
  get gpuMissingFunctions() {
    const m = this.module
    const at = m._rl_gpu_missing_functions?.()
    const list = at ? m.UTF8ToString(at) : ''
    return list ? list.split(' ') : []
  }

  /**
   * With true, each picture drawn on the card is also read back into memory,
   * where `picture` and `pictureBytes()` find it, at the cost of a read from
   * the card every frame.
   */
  setGpuReadback(enabled) {
    this.module._rl_gpu_set_readback?.(enabled ? 1 : 0)
  }

  // ---- sound -------------------------------------------------------------

  /** Stereo-interleaved samples waiting to be taken. */
  get audioAvailable() {
    return this.queueLength
  }

  /** Samples dropped because nobody took them in time. */
  get audioDropped() {
    return this.queueDropped
  }

  /** Takes at most `count` stereo-interleaved samples, as floats, oldest first. */
  takeAudio(count) {
    const take = Math.min(count & ~1, this.queueLength)
    const out = new Float32Array(take)
    const size = this.queue.length
    const first = Math.min(take, size - this.queueStart)
    out.set(this.queue.subarray(this.queueStart, this.queueStart + first))
    if (take > first) out.set(this.queue.subarray(0, take - first), first)
    this.queueStart = (this.queueStart + take) % size
    this.queueLength -= take
    return out
  }

  #queueSamples(pointer, count) {
    const samples = this.module.HEAP16.subarray(pointer >> 1, (pointer >> 1) + count)
    const size = this.queue.length
    const overflow = this.queueLength + count - size
    if (overflow > 0) {
      this.queueStart = (this.queueStart + overflow) % size
      this.queueLength -= overflow
      this.queueDropped += overflow
    }
    let at = (this.queueStart + this.queueLength) % size
    for (let i = 0; i < count; i++) {
      this.queue[at] = samples[i] / 32768
      at = at + 1 === size ? 0 : at + 1
    }
    this.queueLength += count
  }

  // ---- state and memory --------------------------------------------------

  /**
   * Tells the core whether the states it is asked for are short-lived (taken
   * and loaded back within the same run, as rollback does) or kept. A core
   * may save more in a short-lived state, so that the frames after a load are
   * exactly the frames that followed the save.
   */
  setShortLivedStates(enabled) {
    this.module._rl_set_fast_savestates(enabled ? 1 : 0)
    // RETRO_SAVESTATE_CONTEXT_ROLLBACK_NETPLAY is 3; the normal context is 0.
    this.module._rl_set_savestate_context(enabled ? 3 : 0)
  }

  get stateSize() {
    return this.module._rl_state_size()
  }

  /** The machine's state, as the core serializes it. */
  saveState() {
    const m = this.module
    const size = m._rl_state_size()
    if (!size) throw new Error('the core keeps no state')
    const at = room(m, size)
    const ok = m._rl_state_save(at, size)
    const bytes = m.HEAPU8.slice(at, at + size)
    m._rl_free(at)
    if (!ok) throw new Error('the core could not save its state')
    return bytes
  }

  /** Loads a state. Accepts the bare state and the RetroArch container around one. */
  loadState(bytes) {
    const state = unwrapState(bytes)
    const m = this.module
    const at = room(m, state.length)
    m.HEAPU8.set(state, at)
    const ok = m._rl_state_load(at, state.length)
    m._rl_free(at)
    return !!ok
  }

  /**
   * A summary of the machine's state, computed inside the module: 64 bits,
   * as a BigInt. Two instances in the same state give the same summary when
   * the core's state is complete and its bytes are stable.
   */
  stateHash() {
    const m = this.module
    if (!this.hashAt) this.hashAt = room(m, 8)
    if (!m._rl_state_hash(this.hashAt)) throw new Error('the core could not summarise its state')
    const view = new DataView(m.HEAPU8.buffer, this.hashAt, 8)
    return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true))
  }

  /** A memory region the core exposes (0 is the save RAM), or null. */
  memory(id) {
    const m = this.module
    const size = m._rl_memory_size(id)
    const at = m._rl_memory_data(id)
    return at && size ? m.HEAPU8.subarray(at, at + size) : null
  }

  // ---- the debugger --------------------------------------------------------
  //
  // Memory is answered by the host from the core's memory map (or, with none,
  // its RAM, SRAM, VRAM and RTC blocks); processors, running in pieces of a
  // frame, breakpoints, the disassembly, the instruction log and the call
  // stack come from the core when it offers them. Addresses are numbers,
  // exact up to 2^53.

  /** What the loaded game offers a debugger: memory, cpu, exec, break, disasm, log, calls. */
  get debugFamilies() {
    const bits = this.module._rl_debug_families()
    return Object.fromEntries(Object.entries(DEBUG_FAMILIES).map(([name, bit]) => [name, !!(bits & bit)]))
  }

  /** The families the core offered with a table of another size or version. */
  get debugRefused() {
    const bits = this.module._rl_debug_refused()
    return Object.keys(DEBUG_FAMILIES).filter((name) => bits & DEBUG_FAMILIES[name])
  }

  /**
   * The memory regions: { name, start, length, writable, addressed, kind,
   * bigEndian }. `addressed` says `start` is an address of the console; a
   * region of a core with no memory map has none.
   */
  get memoryRegions() {
    const m = this.module
    const regions = []
    const count = m._rl_debug_region_count()
    for (let i = 0; i < count; i++) {
      const flags = m._rl_debug_region_flags(i)
      regions.push({
        name: m.UTF8ToString(m._rl_debug_region_name(i)),
        start: m._rl_debug_region_start(i),
        length: m._rl_debug_region_length(i),
        writable: !!(flags & REGION_FLAGS.writable),
        addressed: !!(flags & REGION_FLAGS.addressed),
        kind: flags & REGION_FLAGS.video ? 'video' : flags & REGION_FLAGS.save ? 'save'
          : flags & REGION_FLAGS.system ? 'system' : null,
        bigEndian: !!(flags & REGION_FLAGS.bigEndian),
      })
    }
    return regions
  }

  #withBuffer(length, use) {
    const m = this.module
    const at = room(m, Math.max(1, length))
    try {
      return use(at)
    } finally {
      m._rl_free(at)
    }
  }

  /** A region's bytes from `offset`: fewer than asked at its end. */
  readRegion(index, offset, length) {
    return this.#withBuffer(length, (at) => {
      const done = this.module._rl_debug_region_read(index, offset, at, length)
      return this.module.HEAPU8.slice(at, at + done)
    })
  }

  /** Writes bytes into a region from `offset`; returns how many it took. */
  writeRegion(index, offset, bytes) {
    return this.#withBuffer(bytes.length, (at) => {
      this.module.HEAPU8.set(bytes, at)
      return this.module._rl_debug_region_write(index, offset, at, bytes.length)
    })
  }

  /**
   * Memory by the console's addresses, through the memory map: { bytes,
   * mapped }, a byte no region maps reading as 0.
   */
  readMemory(address, length) {
    return this.#withBuffer(length, (at) => {
      const mapped = this.module._rl_debug_memory_read(address, at, length)
      return { bytes: this.module.HEAPU8.slice(at, at + length), mapped }
    })
  }

  /** The processors: { name, architecture, addressBits, steppable }. */
  get cpus() {
    const m = this.module
    const cpus = []
    const count = m._rl_debug_cpu_count()
    for (let i = 0; i < count; i++) {
      cpus.push({
        name: m.UTF8ToString(m._rl_debug_cpu_name(i)),
        architecture: m.UTF8ToString(m._rl_debug_cpu_architecture(i)),
        addressBits: m._rl_debug_cpu_address_bits(i),
        steppable: !!(m._rl_debug_cpu_flags(i) & 1),
      })
    }
    return cpus
  }

  /**
   * A processor's registers: { name, group, bits, pc, sp, flags, readOnly,
   * fields: [{ name, lowBit, bits }] }.
   */
  registers(cpu) {
    const m = this.module
    const registers = []
    const count = m._rl_debug_register_count(cpu)
    for (let r = 0; r < count; r++) {
      const flags = m._rl_debug_register_flags(cpu, r)
      const fields = []
      const fieldCount = m._rl_debug_field_count(cpu, r)
      for (let f = 0; f < fieldCount; f++) {
        fields.push({
          name: m.UTF8ToString(m._rl_debug_field_name(cpu, r, f)),
          lowBit: m._rl_debug_field_low_bit(cpu, r, f),
          bits: m._rl_debug_field_bits(cpu, r, f),
        })
      }
      registers.push({
        name: m.UTF8ToString(m._rl_debug_register_name(cpu, r)),
        group: m.UTF8ToString(m._rl_debug_register_group(cpu, r)),
        bits: m._rl_debug_register_bits(cpu, r),
        pc: !!(flags & REGISTER_FLAGS.pc),
        sp: !!(flags & REGISTER_FLAGS.sp),
        flags: !!(flags & REGISTER_FLAGS.flags),
        readOnly: !!(flags & REGISTER_FLAGS.readOnly),
        fields,
      })
    }
    return registers
  }

  /** A register's value as a BigInt, or null when it holds none now. */
  readRegister(cpu, reg) {
    const m = this.module
    if (!this.halvesAt) this.halvesAt = room(m, 8)
    if (!m._rl_debug_register_read(cpu, reg, this.halvesAt)) return null
    const view = new DataView(m.HEAPU8.buffer, this.halvesAt, 8)
    return (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true))
  }

  /** Writes a register (a number or a BigInt); true when the core took it. */
  writeRegister(cpu, reg, value) {
    const v = BigInt.asUintN(64, BigInt(value))
    return !!this.module._rl_debug_register_write(cpu, reg, Number(v & 0xffffffffn), Number(v >> 32n))
  }

  /** The address of the processor's next instruction, or null. */
  nextInstruction(cpu) {
    const address = this.module._rl_debug_next_instruction(cpu)
    return address < 0 ? null : address
  }

  /** Memory as the processor's bus maps it, with no effect on the machine. */
  busRead(cpu, address, length) {
    return this.#withBuffer(length, (at) => {
      const done = this.module._rl_debug_bus_read(cpu, address, at, length)
      return this.module.HEAPU8.slice(at, at + done)
    })
  }

  busWrite(cpu, address, bytes) {
    return this.#withBuffer(bytes.length, (at) => {
      this.module.HEAPU8.set(bytes, at)
      return this.module._rl_debug_bus_write(cpu, address, at, bytes.length)
    })
  }

  /** Whether a state can be saved and loaded while a frame is stopped in the middle. */
  get statesMidFrame() {
    return !!(this.module._rl_debug_exec_flags() & 1)
  }

  /** Whether a frame is stopped in the middle. */
  get midFrame() {
    return !!this.module._rl_debug_mid_frame()
  }

  /**
   * Runs as `mode` asks ('run', 'step' or 'finish'), `budget` instructions at
   * most (0: no limit but the frame's end), and says why it stopped:
   * { reason, cpu, address, executed, breakpoint, access, accessed }, with
   * `reason` one of 'frame-end', 'break', 'stepped', 'budget', 'error'. When
   * the frame ends its samples are queued, as runFrame queues them.
   */
  debugRun(mode, { cpu = 0, budget = 0 } = {}) {
    const m = this.module
    if (!(mode in EXEC_MODES)) throw new Error(`no such mode: ${mode}`)
    this.drawnForTheCore = false
    const code = m._rl_debug_run(EXEC_MODES[mode], cpu, budget)
    if (code === 0) throw new Error('the core runs in no pieces smaller than a frame')
    const reason = EXEC_REASONS[code] ?? 'error'
    if (reason === 'frame-end') {
      const frames = m._rl_audio_frames()
      if (frames > 0) this.#queueSamples(m._rl_audio_data(), frames * 2)
    }
    return {
      reason,
      cpu: m._rl_debug_result_cpu(),
      address: m._rl_debug_result_address(),
      executed: m._rl_debug_result_executed(),
      breakpoint: reason === 'break' ? m._rl_debug_result_breakpoint() : null,
      access: reason === 'break' ? ACCESS_NAMES[m._rl_debug_result_access()] ?? null : null,
      accessed: reason === 'break' ? m._rl_debug_result_accessed() : null,
    }
  }

  /** The kinds of breakpoint the core checks on a processor: 'execute', 'read', 'write'. */
  breakpointKinds(cpu) {
    const bits = this.module._rl_debug_break_kinds(cpu)
    return Object.keys(BREAK_KINDS).filter((kind) => bits & BREAK_KINDS[kind])
  }

  /**
   * Replaces the breakpoints: [{ cpu, kinds: ['execute' ...], first, last }].
   * An empty list disarms. Returns true when the core took the list.
   */
  setBreakpoints(list) {
    const words = new Uint32Array(list.length * 6)
    list.forEach((b, i) => {
      const kinds = b.kinds.reduce((bits, kind) => {
        if (!(kind in BREAK_KINDS)) throw new Error(`no such kind of breakpoint: ${kind}`)
        return bits | BREAK_KINDS[kind]
      }, 0)
      const last = b.last ?? b.first
      words.set([b.cpu ?? 0, kinds, b.first % 2 ** 32, Math.floor(b.first / 2 ** 32),
        last % 2 ** 32, Math.floor(last / 2 ** 32)], i * 6)
    })
    return this.#withBuffer(words.byteLength, (at) => {
      this.module.HEAPU8.set(new Uint8Array(words.buffer), at)
      return !!this.module._rl_debug_set_breakpoints(at, list.length)
    })
  }

  /**
   * Up to `count` instructions of a processor from `address` on, as its
   * disassembler writes them: [{ address, size, text }].
   */
  disassemble(cpu, address, count) {
    const m = this.module
    const done = m._rl_debug_disassemble(cpu, address, count)
    const instructions = []
    for (let i = 0; i < done; i++) {
      instructions.push({
        address: m._rl_debug_instruction_address(i),
        size: m._rl_debug_instruction_size(i),
        text: m.UTF8ToString(m._rl_debug_instruction_text(i)),
      })
    }
    return instructions
  }

  /** The most instructions of a processor a log keeps: 0 for one the core does not log. */
  logCapacity(cpu) {
    return this.module._rl_debug_log_capacity(cpu)
  }

  /**
   * Starts a log of the last `entries` instructions a processor runs, empty,
   * in the place of any it had; 0 stops it. Whether the core took it.
   */
  armLog(cpu, entries) {
    return !!this.module._rl_debug_log_arm(cpu, entries >>> 0)
  }

  /**
   * Takes the oldest instructions the log holds, at most `count`, as the
   * core wrote them: { bytes, count, lost }, 32 bytes an instruction
   * (`logEntries` reads them), and `lost` how many the log had let go unread
   * because it was full.
   */
  readLogBytes(cpu, count = 65536) {
    return this.#withBuffer(count * LOGGED_BYTES, (at) => {
      const done = this.module._rl_debug_log_read(cpu, at, count)
      return { bytes: this.module.HEAPU8.slice(at, at + done * LOGGED_BYTES), count: done, lost: this.module._rl_debug_log_lost() }
    })
  }

  /** As `readLogBytes`, each instruction as { address, size, mode, bytes }. */
  readLog(cpu, count = 65536) {
    const { bytes, lost } = this.readLogBytes(cpu, count)
    return { entries: logEntries(bytes), lost }
  }

  /**
   * The lines of logged instructions, decoded from what each entry holds:
   * [{ address, size, text }]. Takes the entries as `readLog` gives them, or
   * their bytes; stops at the first the core cannot decode. Each call of the
   * core is given an instruction more on either side than the lines it
   * keeps: a core may write an instruction with the one beside it (a half
   * of a Thumb long branch as the whole call).
   */
  decodeLog(cpu, entries) {
    const m = this.module
    const bytes = entries instanceof Uint8Array ? entries : logBytes(entries)
    const total = Math.floor(bytes.length / LOGGED_BYTES)
    const lines = []
    let first = 0
    while (first < total) {
      const from = Math.max(0, first - 1)
      const wanted = Math.min(DECODE_MAX - 2, total - first)
      const to = Math.min(total, first + wanted + 1)
      const kept = this.#withBuffer((to - from) * LOGGED_BYTES, (at) => {
        m.HEAPU8.set(bytes.subarray(from * LOGGED_BYTES, to * LOGGED_BYTES), at)
        const decoded = m._rl_debug_log_decode(cpu, at, to - from)
        const end = Math.min(first + wanted, from + decoded)
        for (let i = first - from; i < end - from; i++) {
          lines.push({
            address: m._rl_debug_instruction_address(i),
            size: m._rl_debug_instruction_size(i),
            text: m.UTF8ToString(m._rl_debug_instruction_text(i)),
          })
        }
        return Math.max(0, end - first)
      })
      if (kept === 0) break
      first += kept
    }
    return lines
  }

  /** Starts following the calls a processor makes (true), or stops (false). Whether the core took it. */
  followCalls(cpu, on) {
    return !!this.module._rl_debug_calls_follow(cpu, on ? 1 : 0)
  }

  /** How many frames a processor is in: more than `callStack` lists past 256. */
  callDepth(cpu) {
    return this.module._rl_debug_call_stack(cpu)
  }

  /**
   * The frames a processor is in, innermost first (the 256 innermost):
   * [{ kind, call, target, returnAddress, stack }], `kind` 'call' or
   * 'interrupt'. None for a processor that is not followed.
   */
  callStack(cpu) {
    const m = this.module
    const kept = Math.min(m._rl_debug_call_stack(cpu), 256)
    const frames = []
    for (let i = 0; i < kept; i++) {
      frames.push({
        kind: FRAME_KINDS[m._rl_debug_frame_kind(i)] ?? null,
        call: m._rl_debug_frame_call(i),
        target: m._rl_debug_frame_target(i),
        returnAddress: m._rl_debug_frame_return(i),
        stack: m._rl_debug_frame_stack(i),
      })
    }
    return frames
  }

  // ---- discs -------------------------------------------------------------

  /** How many discs the core holds: 0 for a core with no disc interface. */
  get discCount() {
    return this.module._rl_disc_count()
  }

  /** The disc in the drive, from 0; -1 for a core with no disc interface. */
  get disc() {
    return this.module._rl_disc_index()
  }

  /** Whether the drive's tray is open. */
  get discEjected() {
    return !!this.module._rl_disc_ejected()
  }

  /**
   * Puts disc `index` (from 0) in the drive, as a player does: the tray
   * opens, the disc changes, the tray closes. Whether the core took it.
   */
  swapDisc(index) {
    return !!this.module._rl_disc_swap(index >>> 0)
  }

  // ---- options and requests ----------------------------------------------

  get options() {
    const m = this.module
    const list = []
    for (let i = 0; i < m._rl_option_count(); i++) {
      list.push({
        key: m.UTF8ToString(m._rl_option_key(i)),
        spec: m._rl_option_spec(i) ? m.UTF8ToString(m._rl_option_spec(i)) : null,
        value: m._rl_option_value(i) ? m.UTF8ToString(m._rl_option_value(i)) : null,
      })
    }
    return list
  }

  setOption(key, value) {
    return !!withTexts(this.module, [key, value], (k, v) => this.module._rl_set_option(k, v))
  }

  /** Every request the core made of the host, with how it was answered. */
  get requests() {
    const m = this.module
    const list = []
    for (let i = 0; i < m._rl_env_count(); i++) {
      list.push({
        command: m._rl_env_command(i),
        calls: m._rl_env_calls(i),
        result: { 1: 'answered', 2: 'declined', 3: 'unknown' }[m._rl_env_result(i)],
      })
    }
    return list
  }

  unload() {
    this.module._rl_deinit()
  }
}

/**
 * Logged instructions as the core writes them, 32 bytes each (rl_host.h):
 * [{ address, size, mode, bytes }], `bytes` the instruction's own.
 */
export function logEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entries = []
  for (let at = 0; at + LOGGED_BYTES <= bytes.length; at += LOGGED_BYTES) {
    const size = view.getUint32(at + 8, true)
    entries.push({
      address: view.getUint32(at + 4, true) * 2 ** 32 + view.getUint32(at, true),
      size,
      mode: view.getUint32(at + 12, true),
      bytes: bytes.slice(at + 16, at + 16 + Math.min(size, 16)),
    })
  }
  return entries
}

/** The bytes the core reads logged instructions from: `logEntries` the other way. */
export function logBytes(entries) {
  const bytes = new Uint8Array(entries.length * LOGGED_BYTES)
  const view = new DataView(bytes.buffer)
  entries.forEach((entry, i) => {
    const at = i * LOGGED_BYTES
    view.setUint32(at, entry.address % 2 ** 32, true)
    view.setUint32(at + 4, Math.floor(entry.address / 2 ** 32), true)
    view.setUint32(at + 8, entry.size, true)
    view.setUint32(at + 12, entry.mode, true)
    bytes.set(entry.bytes.subarray(0, 16), at + 16)
  })
  return bytes
}

/**
 * RetroArch wraps a core's state in a container: "RASTATE" and a version
 * byte, then blocks of a four-letter name and a little-endian size, each
 * padded to eight bytes. The block named "MEM " is the core's own state.
 * Bytes that do not start with that header are returned as they are.
 */
export function unwrapState(bytes) {
  const header = 'RASTATE'
  for (let i = 0; i < header.length; i++) {
    if (bytes[i] !== header.charCodeAt(i)) return bytes
  }
  let at = 8
  while (at + 8 <= bytes.length) {
    const name = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3])
    const size = (bytes[at + 4] | (bytes[at + 5] << 8) | (bytes[at + 6] << 16) | (bytes[at + 7] << 24)) >>> 0
    at += 8
    if (name === 'MEM ') return bytes.subarray(at, at + size)
    if (name === 'END ') break
    at += (size + 7) & ~7
  }
  throw new Error('the state container holds no core state')
}
