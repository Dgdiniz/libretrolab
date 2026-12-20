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
// check that such a write stops the run. Run it with games that use
// interrupts, wait for them and use DMA: tests/roms/make_gba_debug_testrom.py
// writes two such programs for the Game Boy Advance.
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { HostedCore } from '../host/web/hosted-core.mjs'

const modulePath = resolve(process.env.RL_MODULE ?? '')
const gamePath = resolve(process.env.RL_GAME ?? '')
const { default: createModule } = await import(pathToFileURL(modulePath).href)
const game = readFileSync(gamePath)
const files = Object.fromEntries(
  (process.env.RL_SYSTEM ?? '').split(',').filter(Boolean).map((path) => [basename(path), readFileSync(resolve(path))]),
)
const FRAMES = Number(process.env.RL_FRAMES ?? '60')
const WATCH = process.env.RL_WATCH ? Number(process.env.RL_WATCH) : null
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
