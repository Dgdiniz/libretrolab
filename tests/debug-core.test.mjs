// What a core that offers the retrolab.debug families has to do, checked on
// a linked module and a game: the second consumer of those families, after
// the app's debugger.
//
// usage: RL_MODULE=<module.mjs> RL_GAME=<game file> node --test tests/debug-core.test.mjs
//
// A family the core does not offer skips its checks; a table the core offers
// with another size or version than asked for fails. RL_FRAMES (60 unless
// set) is how many frames the comparisons run. When the core needs a BIOS,
// RL_SYSTEM names the files, separated by commas. RL_WATCH names an address
// the game writes from outside the processor (a DMA) in every frame, for the
// check that such a write stops the run. RL_CALL names functions the game
// calls, separated by semicolons, each an address, or an address, a colon
// and the kinds of the frames the processor is in at the function's first
// instruction when its calls are followed from the start, innermost first
// ("0x080000fc:call,interrupt"), for the check that the call stack finds
// them. Run it with games that use interrupts, wait for them, use DMA and
// make calls: tests/roms/make_gba_debug_testrom.py writes two such programs
// for the Game Boy Advance.
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { HostedCore, logEntries } from '../host/web/hosted-core.mjs'

const modulePath = resolve(process.env.RL_MODULE ?? '')
const gamePath = resolve(process.env.RL_GAME ?? '')
const { default: createModule } = await import(pathToFileURL(modulePath).href)
const game = readFileSync(gamePath)
const files = Object.fromEntries(
  (process.env.RL_SYSTEM ?? '').split(',').filter(Boolean).map((path) => [basename(path), readFileSync(resolve(path))]),
)
const FRAMES = Number(process.env.RL_FRAMES ?? '60')
const WATCH = process.env.RL_WATCH ? Number(process.env.RL_WATCH) : null
const CALLS = (process.env.RL_CALL ?? '').split(';').filter(Boolean).map((entry) => {
  const [address, kinds] = entry.split(':')
  return { address: Number(address), kinds: kinds ? kinds.split(',') : null }
})
const CLOCK = { startMs: Date.UTC(2026, 0, 1, 12, 0, 0), utcOffsetSeconds: 0, held: true }
const boot = () =>
  HostedCore.create(createModule, { game: new Uint8Array(game), name: basename(gamePath), files, clock: CLOCK })

const probe = await boot()
const families = probe.debugFamilies
const refused = probe.debugRefused
const skipUnless = (...needed) => needed.every((name) => families[name]) ? false : `the core offers no ${needed.join(', ')}`

/** Runs a frame one instruction at a time; returns how many it ran. */
function stepFrame(core) {
  let executed = 0
  for (;;) {
    const result = core.debugRun('step')
    executed += result.executed
    if (result.reason === 'frame-end') return executed
    assert.equal(result.reason, 'stepped')
  }
}

test('no table is offered with another size or version than asked for', () => {
  assert.deepEqual(refused, [])
})

test('the processors describe themselves: names, registers, one program counter, fields inside their register', { skip: skipUnless('cpu') }, () => {
  const cpus = probe.cpus
  assert.ok(cpus.length >= 1)
  cpus.forEach((cpu, index) => {
    assert.ok(cpu.name && cpu.architecture === cpu.architecture.toLowerCase(), `processor ${index}`)
    assert.ok(cpu.addressBits > 0 && cpu.addressBits <= 64)
    const registers = probe.registers(index)
    assert.ok(registers.length > 0)
    assert.equal(new Set(registers.map((r) => r.name)).size, registers.length, 'register names are unique')
    assert.ok(registers.filter((r) => r.pc).length <= 1, 'at most one program counter')
    for (const r of registers) {
      assert.ok(r.bits > 0 && r.bits <= 64, r.name)
      for (const field of r.fields) assert.ok(field.lowBit + field.bits <= r.bits, `${r.name}.${field.name}`)
    }
    assert.notEqual(probe.nextInstruction(index), null)
  })
})

test('a register the core reads keeps its value across a write of the same value', { skip: skipUnless('cpu') }, async () => {
  const core = await boot()
  core.runFrame()
  const registers = core.registers(0)
  const index = registers.findIndex((r) => !r.pc && !r.readOnly && !r.flags && core.readRegister(0, registers.indexOf(r)) !== null)
  assert.ok(index >= 0, 'a general register to write')
  const before = core.readRegister(0, index)
  assert.equal(core.writeRegister(0, index, before), true)
  assert.equal(core.readRegister(0, index), before)
})

test('reading the registers and the next instruction changes nothing in the machine', { skip: skipUnless('cpu') }, async () => {
  const core = await boot()
  const registers = core.registers(0)
  for (let frame = 0; frame < 30; frame++) {
    core.runFrame()
    const before = core.stateHash()
    registers.forEach((_, r) => core.readRegister(0, r))
    core.nextInstruction(0)
    assert.equal(core.stateHash(), before, `after frame ${frame + 1}`)
  }
})

test('reading the bus changes nothing in the machine', { skip: skipUnless('cpu') }, async () => {
  const read = await boot()
  const untouched = await boot()
  for (let frame = 0; frame < 5; frame++) {
    read.runFrame()
    untouched.runFrame()
    read.busRead(0, read.nextInstruction(0), 256)
  }
  assert.equal(read.stateHash(), untouched.stateHash())
})

test('a frame run one instruction at a time, or through the run with nothing armed, leaves the same machine as a frame run whole', { skip: skipUnless('exec') }, async () => {
  // Compared at every frame's end: two machines that part inside a frame can
  // meet again at the next interrupt, and a comparison at the end alone
  // would miss it.
  const stepped = await boot()
  const ran = await boot()
  const whole = await boot()
  for (let frame = 0; frame < FRAMES; frame++) {
    whole.runFrame()
    stepFrame(stepped)
    assert.equal(ran.debugRun('run').reason, 'frame-end')
    const expected = whole.stateHash()
    assert.equal(stepped.stateHash(), expected, `stepped, frame ${frame + 1}`)
    assert.equal(ran.stateHash(), expected, `run, frame ${frame + 1}`)
  }
  assert.equal(stepped.frameCount, whole.frameCount)
})

test('a budget gives control back inside the frame', { skip: skipUnless('exec') }, async () => {
  const core = await boot()
  core.runFrame()
  const result = core.debugRun('run', { budget: 100 })
  if (result.reason === 'budget') {
    assert.equal(result.executed, 100)
    assert.equal(core.midFrame, true)
  } else {
    assert.equal(result.reason, 'frame-end')
    assert.ok(result.executed <= 100)
  }
})

test('a frame stopped in the middle, then asked for whole, is finished and not run again', { skip: skipUnless('exec') }, async () => {
  const stopped = await boot()
  const whole = await boot()
  for (let frame = 0; frame < 3; frame++) {
    whole.runFrame()
    stopped.runFrame()
  }
  assert.equal(stopped.debugRun('run', { budget: 5 }).reason, 'budget')
  stopped.runFrame()
  whole.runFrame()
  assert.equal(stopped.midFrame, false)
  assert.equal(stopped.frameCount, whole.frameCount)
  assert.equal(stopped.stateHash(), whole.stateHash())
})

/**
 * The instructions the processor runs in a frame, in order, and how many
 * frames come before it: a breakpoint on every address stops before each
 * one, and each call runs one. (The next instruction read before a step is
 * not always the one the step runs: a processor waiting for an interrupt
 * runs the interrupt's code first.) A game may wait for whole frames running
 * almost nothing: the frame traced is the first, from the second on, that
 * runs 8 instructions.
 */
async function traceFrame() {
  const traced = await boot()
  const everywhere = 2 ** Math.min(traced.cpus[0].addressBits, 52) - 1
  let frames = 0
  let addresses = []
  while (frames < 300) {
    traced.runFrame()
    frames++
    const state = traced.saveState()
    assert.equal(traced.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: 0, last: everywhere }]), true)
    addresses = []
    for (let i = 0; i < 400; i++) {
      const result = traced.debugRun('run')
      if (result.reason !== 'break') break
      assert.ok(result.executed <= 1)
      addresses.push(result.address)
    }
    traced.setBreakpoints([])
    if (addresses.length >= 8) break
    if (traced.midFrame) traced.debugRun('finish')
    assert.equal(traced.loadState(state), true)
  }
  assert.ok(addresses.length >= 8, 'a frame that runs 8 instructions')
  return { frames, addresses }
}

test('an execute breakpoint stops before its instruction, where the instructions before it ran, and calling again goes past it', { skip: skipUnless('exec', 'break') }, async () => {
  const { frames, addresses } = await traceFrame()
  const target = addresses[Math.floor(addresses.length / 2)]
  const before = addresses.indexOf(target)

  const core = await boot()
  for (let frame = 0; frame < frames; frame++) core.runFrame()
  assert.ok(core.breakpointKinds(0).includes('execute'))
  assert.equal(core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: target }]), true)
  const hit = core.debugRun('run')
  assert.equal(hit.reason, 'break')
  assert.equal(hit.address, target)
  assert.equal(hit.executed, before)
  assert.equal(hit.breakpoint, 0)
  assert.equal(hit.access, 'execute')
  assert.equal(core.nextInstruction(0), target)

  const again = core.debugRun('run', { budget: 1 })
  assert.equal(again.executed, 1)

  assert.equal(core.setBreakpoints([]), true)
  assert.equal(core.debugRun('run').reason, 'frame-end')
})

test('a step runs one instruction, or ends the frame', { skip: skipUnless('exec') }, async () => {
  const core = await boot()
  core.runFrame()
  for (let i = 0; i < 2000; i++) {
    const result = core.debugRun('step')
    if (result.reason === 'frame-end') {
      assert.ok(result.executed <= 1)
      return
    }
    assert.equal(result.reason, 'stepped')
    assert.equal(result.executed, 1)
  }
})

/**
 * The RAM regions with console addresses, from the memory map: those the map
 * calls system RAM, else every writable one. (A region of hardware
 * registers changes with no write of the program's.)
 */
function ramRegions(core) {
  const regions = core.memoryRegions
    .map((region, index) => ({ region, index }))
    .filter(({ region }) => region.addressed && region.writable && region.length >= 64)
  const system = regions.filter(({ region }) => region.kind === 'system')
  return system.length ? system : regions
}

/** The first frame, from the start, in which the game changes a byte of its RAM, and that byte's address. */
async function firstWrite() {
  const finder = await boot()
  const regions = ramRegions(finder)
  const snapshot = () => regions.map(({ region, index }) => finder.readRegion(index, 0, Math.min(region.length, 0x40000)))
  let before = snapshot()
  for (let frame = 1; frame <= 300; frame++) {
    finder.runFrame()
    const after = snapshot()
    for (let k = 0; k < regions.length; k++) {
      const offset = after[k].findIndex((byte, i) => byte !== before[k][i])
      if (offset >= 0) return { frame, address: regions[k].region.start + offset }
    }
    before = after
  }
  return null
}

test('a write breakpoint stops after the access, naming the address written', { skip: skipUnless('exec', 'break') }, async (t) => {
  const core = await boot()
  if (!core.breakpointKinds(0).includes('write')) {
    t.skip('the core checks no write breakpoint')
    return
  }
  const write = await firstWrite()
  if (!write) {
    t.skip('the game writes no RAM in its first 300 frames')
    return
  }
  for (let frame = 1; frame < write.frame; frame++) core.runFrame()
  assert.equal(core.setBreakpoints([{ cpu: 0, kinds: ['write'], first: write.address }]), true)
  const hit = core.debugRun('run')
  assert.equal(hit.reason, 'break')
  assert.equal(hit.access, 'write')
  assert.equal(hit.breakpoint, 0)
  const at = write.address.toString(16)
  assert.ok(hit.accessed <= write.address && hit.accessed + 64 > write.address, `accessed ${hit.accessed.toString(16)} reaches ${at}`)
  // With the list empty the frame ends.
  assert.equal(core.setBreakpoints([]), true)
  assert.equal(core.debugRun('run').reason, 'frame-end')
})

test('a read breakpoint over the RAM stops at a read of it', { skip: skipUnless('exec', 'break') }, async (t) => {
  const core = await boot()
  if (!core.breakpointKinds(0).includes('read')) {
    t.skip('the core checks no read breakpoint')
    return
  }
  const list = ramRegions(core).map(({ region }) => ({ cpu: 0, kinds: ['read'], first: region.start, last: region.start + region.length - 1 }))
  assert.equal(core.setBreakpoints(list), true)
  let hit = null
  for (let frame = 0; frame < 300 && !hit; frame++) {
    const result = core.debugRun('run')
    if (result.reason === 'break') hit = result
    else assert.equal(result.reason, 'frame-end')
  }
  if (!hit) {
    t.skip('the game reads no RAM in its first 300 frames')
    return
  }
  assert.equal(hit.access, 'read')
  const region = ramRegions(core)[hit.breakpoint].region
  assert.ok(hit.accessed >= region.start && hit.accessed < region.start + region.length)
})

test('a read or write breakpoint that never fires leaves the machine as frames run whole', { skip: skipUnless('exec', 'break') }, async (t) => {
  const watched = await boot()
  const kinds = watched.breakpointKinds(0).filter((kind) => kind !== 'execute')
  if (!kinds.length) {
    t.skip('the core checks no read or write breakpoint')
    return
  }
  const whole = await boot()
  const bits = watched.cpus[0].addressBits
  const nowhere = bits >= 32 ? 0xffff_fff0 : 2 ** bits - 16
  assert.equal(watched.setBreakpoints([{ cpu: 0, kinds, first: nowhere, last: nowhere + 15 }]), true)
  for (let frame = 0; frame < FRAMES; frame++) {
    whole.runFrame()
    assert.equal(watched.debugRun('run').reason, 'frame-end')
    assert.equal(watched.stateHash(), whole.stateHash(), `frame ${frame + 1}`)
  }
})

test('calling again goes past only the instruction the call before stopped at', { skip: skipUnless('cpu', 'exec', 'break') }, async (t) => {
  const core = await boot()
  const pc = core.registers(0).findIndex((r) => r.pc && !r.readOnly)
  if (pc < 0) {
    t.skip('the core offers no program counter to write')
    return
  }
  const { frames, addresses } = await traceFrame()
  // Two instructions that run once each, the first before the second.
  const once = addresses.filter((a) => addresses.indexOf(a) === addresses.lastIndexOf(a))
  if (once.length < 2) {
    t.skip('the frame traced runs no two instructions once each')
    return
  }
  const [first, second] = once
  for (let frame = 0; frame < frames; frame++) core.runFrame()
  core.setBreakpoints([
    { cpu: 0, kinds: ['execute'], first },
    { cpu: 0, kinds: ['execute'], first: second },
  ])
  assert.equal(core.debugRun('run').address, first)
  assert.equal(core.debugRun('run').address, second)
  // Sent back to the first: it is not the instruction the call before
  // stopped at, so its breakpoint fires before anything runs.
  assert.equal(core.writeRegister(0, pc, first), true)
  const again = core.debugRun('run')
  assert.equal(again.reason, 'break')
  assert.equal(again.address, first)
  assert.equal(again.executed, 0)
})

test('the program counter reads as the next instruction, and writing it back moves nothing', { skip: skipUnless('cpu') }, async (t) => {
  const core = await boot()
  for (let frame = 0; frame < 3; frame++) core.runFrame()
  const pc = core.registers(0).findIndex((r) => r.pc)
  if (pc < 0) {
    t.skip('the core names no program counter')
    return
  }
  const value = core.readRegister(0, pc)
  assert.equal(Number(value), core.nextInstruction(0))
  if (core.registers(0)[pc].readOnly) return
  assert.equal(core.writeRegister(0, pc, value), true)
  assert.equal(core.nextInstruction(0), Number(value))
  assert.equal(core.readRegister(0, pc), value)
})

test('reading the bus anywhere, and the disassembly there, changes nothing in the machine', { skip: skipUnless('cpu') }, async () => {
  const read = await boot()
  const untouched = await boot()
  for (let frame = 0; frame < 3; frame++) {
    read.runFrame()
    untouched.runFrame()
  }
  // 256 places spread over the whole address space.
  const bits = read.cpus[0].addressBits
  const spacing = 2 ** Math.max(Math.min(bits, 52) - 8, 0)
  for (let i = 0; i < 256; i++) {
    read.busRead(0, i * spacing, 16)
    if (read.debugFamilies.disasm) read.disassemble(0, i * spacing, 4)
  }
  for (let frame = 0; frame < 3; frame++) {
    read.runFrame()
    untouched.runFrame()
  }
  assert.equal(read.stateHash(), untouched.stateHash())
})

test('a byte written through the bus reads back through the memory map', { skip: skipUnless('cpu', 'memory') }, async () => {
  const core = await boot()
  core.runFrame()
  for (const region of core.memoryRegions.filter((r) => r.addressed)) {
    const at = region.start
    const before = core.busRead(0, at, 1)
    if (before.length !== 1) continue
    const value = before[0] ^ 0x5a
    if (core.busWrite(0, at, new Uint8Array([value])) !== 1) continue
    assert.equal(core.busRead(0, at, 1)[0], value, `${region.name}, by the bus`)
    const mapped = core.readMemory(at, 1)
    if (mapped.mapped === 1) assert.equal(mapped.bytes[0], value, `${region.name}, by the map`)
    core.busWrite(0, at, before)
  }
})

test('a write made outside the processor (RL_WATCH) stops the run, and the frame still ends', { skip: WATCH === null ? 'RL_WATCH names no address' : skipUnless('exec', 'break') }, async () => {
  const core = await boot()
  core.runFrame()
  assert.equal(core.setBreakpoints([{ cpu: 0, kinds: ['write'], first: WATCH }]), true)
  const hit = core.debugRun('run')
  assert.equal(hit.reason, 'break')
  assert.equal(hit.access, 'write')
  assert.ok(hit.accessed <= WATCH && hit.accessed + 4 > WATCH)
  let stops = 1
  let result
  do {
    result = core.debugRun('run')
    if (result.reason === 'break') stops++
  } while (result.reason !== 'frame-end' && stops < 1000)
  assert.equal(result.reason, 'frame-end')
  assert.ok(stops > 1, 'the write stops the run each time it is made')
})

test('a breakpoint never reached lets the frame end', { skip: skipUnless('exec', 'break') }, async () => {
  const core = await boot()
  const bits = core.cpus[0].addressBits
  const nowhere = bits >= 32 ? 0xffff_fff0 : 2 ** bits - 16
  core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: nowhere, last: nowhere + 15 }])
  assert.equal(core.debugRun('run').reason, 'frame-end')
})

test('the disassembly follows the instructions in memory, and reading it changes nothing', { skip: skipUnless('cpu', 'disasm') }, async () => {
  const core = await boot()
  for (let frame = 0; frame < 5; frame++) core.runFrame()
  const before = core.stateHash()
  const at = core.nextInstruction(0)
  const list = core.disassemble(0, at, 16)
  assert.ok(list.length >= 1)
  assert.equal(list[0].address, at)
  list.forEach((instruction, i) => {
    assert.ok(instruction.size > 0 && instruction.text.length > 0, `instruction ${i}`)
    if (i) assert.equal(instruction.address, list[i - 1].address + list[i - 1].size)
  })
  assert.equal(core.stateHash(), before)
})

test('a step the core cannot do is an error, and changes nothing', { skip: skipUnless('exec') }, async () => {
  const core = await boot()
  core.runFrame()
  const before = core.stateHash()
  assert.equal(core.debugRun('step', { cpu: core.cpus.length }).reason, 'error')
  assert.equal(core.stateHash(), before)
  assert.equal(core.midFrame, false)
})

test('a state taken while a frame is stopped loads there, and the two machines go on the same', { skip: skipUnless('exec') }, async (t) => {
  const first = await boot()
  if (!first.statesMidFrame) {
    t.skip('the core takes states only at a frame boundary')
    return
  }
  const second = await boot()
  for (let frame = 0; frame < 5; frame++) {
    first.runFrame()
    second.runFrame()
  }
  // Stopped a few instructions into a frame; a game that waits through most
  // of its frames may run none in some.
  for (let tries = 0; tries < 60 && !first.midFrame; tries++) first.debugRun('run', { budget: 3 })
  assert.equal(first.midFrame, true)
  const state = first.saveState()
  assert.equal(second.loadState(state), true)
  // A state loaded ends the stop: the next frame runs from where it was taken.
  assert.equal(second.midFrame, false)
  first.runFrame()
  second.runFrame()
  for (let frame = 0; frame < 30; frame++) {
    first.runFrame()
    second.runFrame()
  }
  assert.equal(second.stateHash(), first.stateHash())
})

// ---- the instruction log ---------------------------------------------------

const hex = (address) => `0x${address.toString(16)}`

/** Every instruction a log holds, read in pieces and let go: { bytes, count, lost }. */
function drainLog(core) {
  const pieces = []
  let count = 0
  let lost = 0
  for (;;) {
    const piece = core.readLogBytes(0, 65536)
    lost += piece.lost
    if (!piece.count) break
    pieces.push(piece.bytes)
    count += piece.count
  }
  const bytes = new Uint8Array(count * 32)
  let at = 0
  for (const piece of pieces) {
    bytes.set(piece, at)
    at += piece.length
  }
  return { bytes, count, lost }
}

test('the log holds what a run ran, in the order execute breakpoints everywhere find it', { skip: skipUnless('exec', 'break', 'log') }, async () => {
  const { frames, addresses } = await traceFrame()
  const core = await boot()
  for (let frame = 0; frame < frames; frame++) core.runFrame()
  const capacity = core.logCapacity(0)
  assert.ok(capacity > 0, 'the core logs the first processor')
  const budget = Math.min(addresses.length, capacity)
  assert.equal(core.armLog(0, budget), true)
  const result = core.debugRun('run', { budget })
  const log = drainLog(core)
  assert.equal(log.lost, 0)
  assert.equal(log.count, result.executed, 'the run logged the instructions it said it ran')
  assert.deepEqual(logEntries(log.bytes).map((entry) => entry.address), addresses.slice(0, result.executed))
})

test('each step logs the instruction it ran, with the bytes the bus reads there and the line the disassembly writes', { skip: skipUnless('cpu', 'exec', 'log') }, async () => {
  const core = await boot()
  for (let frame = 0; frame < 5; frame++) core.runFrame()
  assert.equal(core.armLog(0, Math.min(core.logCapacity(0), 64)), true)
  let compared = 0
  for (let i = 0; i < 3000; i++) {
    const next = core.nextInstruction(0)
    const bytes = core.busRead(0, next, 16)
    const [line] = families.disasm ? core.disassemble(0, next, 1) : []
    const result = core.debugRun('step')
    const { entries, lost } = core.readLog(0)
    assert.equal(lost, 0)
    assert.equal(entries.length, result.executed, `step ${i + 1} logged what it ran`)
    // A processor waiting for an interrupt runs the handler's first
    // instruction: the one read before the step did not run.
    if (entries.length !== 1 || entries[0].address !== next) continue
    const [entry] = entries
    const at = hex(next)
    assert.ok(entry.size > 0 && entry.size <= 16, at)
    assert.deepEqual(entry.bytes, bytes.slice(0, entry.size), `the bytes at ${at}`)
    if (line) {
      // The disassembly may read one instruction from two the processor
      // runs one after the other (a Thumb long branch): the log has the first.
      assert.ok(entry.size <= line.size, at)
      const [decoded] = core.decodeLog(0, entries)
      assert.equal(decoded.address, entry.address)
      assert.equal(decoded.size, entry.size)
      if (entry.size === line.size) assert.equal(decoded.text, line.text, `the line at ${at}`)
    }
    compared++
  }
  assert.ok(compared > 0, 'a step ran the instruction read before it')
})

test('a full log lets the oldest go, and says how many it let go', { skip: skipUnless('exec', 'log') }, async () => {
  const whole = await boot()
  const short = await boot()
  for (let frame = 0; frame < 5; frame++) {
    whole.runFrame()
    short.runFrame()
  }
  assert.equal(whole.armLog(0, Math.min(whole.logCapacity(0), 4096)), true)
  assert.equal(short.armLog(0, 16), true)
  const all = whole.debugRun('run', { budget: 500 })
  assert.equal(short.debugRun('run', { budget: 500 }).executed, all.executed)
  const full = drainLog(whole)
  const last = drainLog(short)
  assert.equal(full.count, all.executed)
  assert.equal(last.count, Math.min(16, all.executed))
  assert.equal(last.lost, all.executed - last.count)
  assert.deepEqual(last.bytes, full.bytes.slice((full.count - last.count) * 32))
})

test('a log armed again starts empty, and a log no one armed holds nothing', { skip: skipUnless('exec', 'log') }, async () => {
  const core = await boot()
  core.runFrame()
  assert.equal(drainLog(core).count, 0)
  assert.equal(core.armLog(0, Math.min(core.logCapacity(0), 4096)), true)
  core.debugRun('run', { budget: 10 })
  assert.equal(core.armLog(0, Math.min(core.logCapacity(0), 4096)), true)
  assert.deepEqual(drainLog(core), { bytes: new Uint8Array(0), count: 0, lost: 0 })
  assert.equal(core.armLog(core.cpus.length, 16), false, 'a processor the core does not have')
  assert.equal(core.armLog(0, core.logCapacity(0) + 1), false, 'more than the core keeps')
  assert.equal(core.armLog(0, 0), true)
  core.runFrame()
  assert.equal(drainLog(core).count, 0)
})

test('a run a breakpoint stops logs the instructions before the stop, and not the one an execute breakpoint stopped before', { skip: skipUnless('exec', 'break', 'log') }, async () => {
  const { frames, addresses } = await traceFrame()
  const target = addresses[Math.floor(addresses.length / 2)]
  const before = addresses.indexOf(target)
  const core = await boot()
  for (let frame = 0; frame < frames; frame++) core.runFrame()
  assert.equal(core.armLog(0, Math.min(core.logCapacity(0), 4096)), true)
  assert.equal(core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: target }]), true)
  const hit = core.debugRun('run')
  assert.equal(hit.reason, 'break')
  const log = drainLog(core)
  assert.equal(log.count, hit.executed)
  assert.deepEqual(logEntries(log.bytes).map((entry) => entry.address), addresses.slice(0, before))
  // Going on runs that instruction, and logs it.
  const on = core.debugRun('run', { budget: 1 })
  assert.equal(on.executed, 1)
  assert.deepEqual(logEntries(drainLog(core).bytes).map((entry) => entry.address), [target])
  core.setBreakpoints([])
  if (core.midFrame) core.debugRun('finish')
  drainLog(core)
  // A write breakpoint stops after the instruction that wrote, which ran.
  if (!core.breakpointKinds(0).includes('write')) return
  const write = await firstWrite()
  if (!write) return
  const writer = await boot()
  for (let frame = 1; frame < write.frame; frame++) writer.runFrame()
  assert.equal(writer.armLog(0, Math.min(writer.logCapacity(0), 1 << 20)), true)
  assert.equal(writer.setBreakpoints([{ cpu: 0, kinds: ['write'], first: write.address }]), true)
  const wrote = writer.debugRun('run')
  assert.equal(wrote.reason, 'break')
  const written = drainLog(writer)
  assert.equal(written.lost, 0)
  assert.equal(written.count, wrote.executed)
})

test('frames run with a log armed, or with the calls followed, leave the machine frames run whole leave, at every frame', { skip: families.log || families.calls ? false : 'the core offers no log and follows no call' }, async () => {
  const whole = await boot()
  const logged = families.log ? await boot() : null
  const ran = families.log && families.exec ? await boot() : null
  const followed = families.calls ? await boot() : null
  logged?.armLog(0, logged.logCapacity(0))
  ran?.armLog(0, ran.logCapacity(0))
  ran?.followCalls(0, families.calls)
  followed?.followCalls(0, true)
  for (let frame = 0; frame < FRAMES; frame++) {
    whole.runFrame()
    logged?.runFrame()
    followed?.runFrame()
    if (ran) assert.equal(ran.debugRun('run').reason, 'frame-end')
    const expected = whole.stateHash()
    if (logged) assert.equal(logged.stateHash(), expected, `logged, frame ${frame + 1}`)
    if (followed) assert.equal(followed.stateHash(), expected, `followed, frame ${frame + 1}`)
    if (ran) assert.equal(ran.stateHash(), expected, `logged through the run, frame ${frame + 1}`)
  }
})

test('a state loaded leaves the log as it was, and the frames run again from it log the same', { skip: skipUnless('log') }, async () => {
  const core = await boot()
  for (let frame = 0; frame < 3; frame++) core.runFrame()
  const state = core.saveState()
  assert.equal(core.armLog(0, core.logCapacity(0)), true)
  const first = []
  for (let frame = 0; frame < 3; frame++) {
    core.runFrame()
    first.push(drainLog(core))
  }
  // A fourth frame runs, and its log is not read before the load.
  core.runFrame()
  assert.equal(core.loadState(state), true)
  const held = drainLog(core)
  for (let frame = 0; frame < 3; frame++) {
    core.runFrame()
    const again = drainLog(core)
    assert.equal(again.count, first[frame].count, `frame ${frame + 1}`)
    assert.equal(again.lost, first[frame].lost, `frame ${frame + 1}`)
    assert.deepEqual(again.bytes, first[frame].bytes, `frame ${frame + 1}`)
  }
  // What ran before the load was still to be read: the fourth frame, which
  // runs the same again.
  core.runFrame()
  const fourth = drainLog(core)
  assert.ok(held.count > 0)
  assert.equal(held.count, fourth.count)
  assert.deepEqual(held.bytes, fourth.bytes)
})

// ---- the call stack ----------------------------------------------------------

/** Whether two lists of frames are the same. */
const sameFrames = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** The longest run of frames, outermost, that two lists of frames share. */
function sharedOutside(before, now) {
  let shared = 0
  while (shared < before.length && shared < now.length
    && sameFrames(before[before.length - 1 - shared], now[now.length - 1 - shared])) shared++
  return shared
}

test('the call stack starts empty, and follows the calls and the returns step by step', { skip: skipUnless('cpu', 'exec', 'calls') }, async (t) => {
  const core = await boot()
  assert.deepEqual(core.callStack(0), [], 'no frame before following starts')
  assert.equal(core.followCalls(0, true), true)
  assert.deepEqual(core.callStack(0), [], 'no frame when it starts')
  assert.equal(core.followCalls(core.cpus.length, true), false, 'a processor the core does not have')
  const sp = core.registers(0).findIndex((r) => r.sp)
  const stackPointer = () => (sp >= 0 ? Number(core.readRegister(0, sp)) : null)
  // With the log, the frames are checked against the instruction each step ran.
  const logged = families.log && core.armLog(0, Math.min(core.logCapacity(0), 64))
  let before = []
  let depthBefore = 0
  let begun = 0
  let ended = 0
  for (let i = 0; i < 20000; i++) {
    const result = core.debugRun('step')
    const ran = logged ? core.readLog(0).entries : []
    const now = core.callStack(0)
    const depth = core.callDepth(0)
    const next = core.nextInstruction(0)
    const stack = stackPointer()
    const step = `step ${i + 1}`
    assert.equal(now.length, Math.min(depth, 256), `${step}: the frames listed`)
    if (depth > now.length || depthBefore > before.length) {
      // Past the frames the host keeps, the list is a window that moves.
      before = now
      depthBefore = depth
      continue
    }
    let left
    let added
    if (depth === depthBefore && depth && !sameFrames(now, before) && sameFrames(now.slice(1), before.slice(0, -1))) {
      // A call past the frames the core keeps dropped the outermost.
      left = []
      added = [now[0]]
    } else {
      const shared = sharedOutside(before, now)
      left = before.slice(0, before.length - shared)
      added = now.slice(0, now.length - shared)
    }
    if (left.length) {
      // The outermost frame that ended did so with the stack pointer back
      // where the code called started, or above: it returned, or the
      // program left it; or an interrupt came first where it returns to.
      const outermost = left[left.length - 1]
      const interrupted = added.some((frame) => frame.kind === 'interrupt' && frame.returnAddress === outermost.returnAddress)
      assert.ok(interrupted || stack === null || stack >= outermost.stack,
        `${step}: the frame that returns to ${hex(outermost.returnAddress)} ended with the stack pointer at ${hex(stack)}, below ${hex(outermost.stack)}`)
      ended += left.length
    }
    assert.ok(added.length <= 2, `${step} began ${added.length} frames`)
    if (added.length === 1) {
      const [frame] = added
      const instruction = ran.length === 1 ? ran[0] : null
      if (frame.kind === 'call') {
        assert.equal(frame.target, next, `${step}: the call at ${hex(frame.call)} went where the processor is`)
        if (stack !== null) assert.equal(frame.stack, stack, `${step}: the call at ${hex(frame.call)} gives the stack pointer the code called starts with`)
        if (instruction) {
          const end = instruction.address + instruction.size
          assert.equal(frame.returnAddress, end, `${step}: the call at ${hex(frame.call)} returns after the instruction that made it`)
          // That instruction, or the first of the two halves it ends (a
          // Thumb long branch), as the disassembly reads it.
          const [whole] = frame.call === instruction.address || !families.disasm ? [] : core.disassemble(0, frame.call, 1)
          assert.ok(frame.call === instruction.address || (whole && whole.address + whole.size === end),
            `${step}: the call at ${hex(frame.call)} is the instruction at ${hex(instruction.address)} that ran`)
        }
      } else {
        assert.equal(frame.kind, 'interrupt', `${step}: a frame is a call or an interrupt`)
        // From the hardware, it returns to the instruction it came before;
        // raised by the instruction that ran, past it.
        const raised = instruction && frame.call === instruction.address && frame.returnAddress === instruction.address + instruction.size
        assert.ok(frame.returnAddress === frame.call || raised, `${step}: the interrupt at ${hex(frame.call)} returns to ${hex(frame.returnAddress)}`)
      }
    }
    if (result.executed === 1 && logged) assert.equal(ran.length, 1)
    begun += added.length
    before = now
    depthBefore = depth
  }
  if (!begun) {
    assert.ok(!CALLS.length, 'the game RL_CALL names makes calls, and none was followed')
    t.skip('the game made no call in 20 000 instructions')
    return
  }
  assert.ok(ended > 0, 'a frame ended')
  // Stopping drops the frames, and starting again knows none.
  assert.equal(core.followCalls(0, false), true)
  assert.deepEqual(core.callStack(0), [])
})

test('a state loaded, or a reset, leaves no frame, and following changes nothing a state holds', { skip: skipUnless('cpu', 'exec', 'calls') }, async (t) => {
  const core = await boot()
  const plain = await boot()
  core.followCalls(0, true)
  core.runFrame()
  plain.runFrame()
  const state = core.saveState()
  assert.deepEqual(state, plain.saveState(), 'the state of a machine whose calls are followed is the same')
  let depth = 0
  for (let i = 0; i < 50000 && !depth; i++) {
    core.debugRun('step')
    depth = core.callStack(0).length
  }
  if (!depth) {
    t.skip('the game made no call in 50 000 instructions')
    return
  }
  if (core.midFrame && !core.statesMidFrame) core.debugRun('finish')
  if (core.callStack(0).length) {
    assert.equal(core.loadState(state), true)
    assert.deepEqual(core.callStack(0), [], 'none after a state is loaded')
  }
  for (let i = 0; i < 50000 && !core.callStack(0).length; i++) core.debugRun('step')
  if (core.midFrame) core.debugRun('finish')
  core.reset()
  assert.deepEqual(core.callStack(0), [], 'none after a reset')
})

test('the call stack at a function the game calls (RL_CALL) has it innermost, in the frames named', { skip: !CALLS.length ? 'RL_CALL names no function' : skipUnless('exec', 'break', 'calls') }, async () => {
  for (const { address, kinds } of CALLS) {
    const core = await boot()
    assert.equal(core.followCalls(0, true), true)
    assert.equal(core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: address }]), true)
    let hit = null
    for (let call = 0; call < 300 && !hit; call++) {
      const result = core.debugRun('run')
      if (result.reason === 'break') hit = result
    }
    assert.ok(hit, `the game reaches ${hex(address)}`)
    const frames = core.callStack(0)
    assert.equal(frames[0]?.target, address, `the innermost frame, at ${hex(address)}`)
    if (kinds) assert.deepEqual(frames.map((frame) => frame.kind), kinds, `the frames at ${hex(address)}`)
  }
})
