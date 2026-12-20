// The debugger's part of the host, checked against the probe core
// (tests/probe/probe_core.c): its memory map, its processor of 16
// instructions a frame, and its breakpoints.
//
// usage: tests/probe/build.sh <probe.mjs> && RL_PROBE=<probe.mjs> node --test tests/debug-host.test.mjs
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { HostedCore } from '../host/web/hosted-core.mjs'

const { default: createModule } = await import(pathToFileURL(resolve(process.env.RL_PROBE ?? '')).href)

const boot = (bytes = [1, 2, 3, 4, 5, 6, 7, 8]) =>
  HostedCore.create(createModule, { game: new Uint8Array(bytes), name: 'a.probe' })

// The probe's processor: 16 instructions a frame, from 0x100, two bytes each.
const CODE = 0x100
const STEPS = 16
const SYSTEM_RAM = 2

test('the families a core offers are listed, and memory comes from the map', async () => {
  const core = await boot()
  assert.deepEqual(core.debugFamilies, { memory: true, cpu: true, exec: true, break: true, disasm: true })
  assert.deepEqual(core.debugRefused, [])
  assert.equal(core.requests.find((r) => r.command === 36 + 0x10000)?.result, 'answered')
  assert.equal(core.requests.find((r) => r.command === 33)?.result, 'answered')
})

test('a table that says another version is refused, and the rest is kept', async () => {
  const core = await boot([1, 2, 3, 4, 'L'.charCodeAt(0), 0, 0, 0])
  assert.deepEqual(core.debugFamilies, { memory: true, cpu: true, exec: true, break: false, disasm: true })
  assert.deepEqual(core.debugRefused, ['break'])
})

test('the regions are the descriptors with memory behind them, named by the map or by their kind', async () => {
  const core = await boot()
  assert.deepEqual(core.memoryRegions, [
    { name: 'WRAM', start: 0x2000, length: 64, writable: true, addressed: true, kind: 'system', bigEndian: false },
    { name: 'ROM', start: 0, length: 16, writable: false, addressed: true, kind: null, bigEndian: false },
    { name: 'MIR', start: 0x4000, length: 64, writable: true, addressed: true, kind: 'system', bigEndian: false },
    { name: 'LATE', start: 0x1000, length: 64, writable: true, addressed: true, kind: 'system', bigEndian: false },
    { name: 'TAB', start: 0x8020, length: 32, writable: true, addressed: true, kind: null, bigEndian: false },
  ])
})

test('a region walks only the addresses its descriptor claims, and never past its memory', async () => {
  const core = await boot()
  // TAB claims 32 bytes at 0x8020, then 0x8060 ...: its length (64) is more
  // than one window, and its memory starts 32 bytes into a 64-byte table.
  const table = core.readRegion(4, 0, 64)
  assert.deepEqual([...table], Array.from({ length: 32 }, (_, i) => 32 + i))
  assert.deepEqual(core.readMemory(0x8060, 4), { bytes: new Uint8Array([32, 33, 34, 35]), mapped: 4 })
  assert.equal(core.readMemory(0x8040, 4).mapped, 0)
})

test('a descriptor with no memory claims its addresses before the ones that follow it', async () => {
  const core = await boot()
  core.writeRegion(0, 0, new Uint8Array([0x77]))
  assert.equal(core.readMemory(0x1000, 1).mapped, 0)
  assert.deepEqual(core.readMemory(0x1100, 1), { bytes: new Uint8Array([0x77]), mapped: 1 })
})

test('a region is read and written by offset, never past its end, and a constant one is not written', async () => {
  const core = await boot()
  assert.equal(core.writeRegion(0, 5, new Uint8Array([0xaa, 0xbb])), 2)
  assert.deepEqual([...core.readRegion(0, 4, 4)], [0, 0xaa, 0xbb, 0])
  assert.equal(core.readRegion(0, 62, 8).length, 2)
  assert.equal(core.readRegion(0, 64, 8).length, 0)
  assert.equal(core.writeRegion(1, 0, new Uint8Array([1])), 0)
  assert.deepEqual([...core.readRegion(1, 0, 5)], [...new TextEncoder().encode('PROBE')])
})

test('memory by address follows the map: a mirror with disconnected bits, and a hole that reads as nothing', async () => {
  const core = await boot()
  core.writeRegion(0, 5, new Uint8Array([0x5a]))
  // 0x4005, 0x4105 (bit 8 not wired) and 0x7f45 (bits 8-13 not wired, then
  // folded into 64 bytes) are all the RAM's sixth byte.
  for (const address of [0x2005, 0x4005, 0x4105, 0x7f45]) {
    assert.equal(core.readMemory(address, 1).bytes[0], 0x5a, `at ${address.toString(16)}`)
  }
  // 0x1000 is a descriptor with no memory, 0x3fff nothing at all.
  assert.deepEqual(core.readMemory(0x1000, 4), { bytes: new Uint8Array(4), mapped: 0 })
  assert.equal(core.readMemory(0x3ffe, 4).mapped, 2)
})

test('the processor describes itself and its registers, and a register may hold no value', async () => {
  const core = await boot()
  assert.deepEqual(core.cpus, [{ name: 'Probe', architecture: 'probe', addressBits: 16, steppable: true }])
  const registers = core.registers(0)
  assert.deepEqual(registers.map((r) => r.name), ['pc', 'acc', 'flags', 'shadow'])
  assert.equal(registers[0].pc, true)
  assert.equal(registers[0].readOnly, false)
  assert.deepEqual(registers[2].fields, [{ name: 'Z', lowBit: 0, bits: 1 }, { name: 'C', lowBit: 1, bits: 1 }])
  assert.equal(core.readRegister(0, 3), null)
  assert.equal(core.writeRegister(0, 1, 0x1234_5678), true)
  assert.equal(core.readRegister(0, 1), 0x1234_5678n)
  assert.equal(core.writeRegister(0, 0, 0), false)
  assert.equal(core.writeRegister(0, 0, CODE + 6), true)
  assert.equal(core.nextInstruction(0), CODE + 6)
})

test('the bus reads without effect and stops at the end of the address space', async () => {
  const core = await boot()
  assert.equal(core.busWrite(0, 0x2000, new Uint8Array([7, 8])), 2)
  assert.deepEqual([...core.busRead(0, 0x2000, 3)], [7, 8, 0])
  assert.equal(core.busRead(0, 0xfffe, 8).length, 2)
})

test('a step runs one instruction and the frame goes on; the frame ends on its last instruction', async () => {
  const core = await boot()
  assert.equal(core.nextInstruction(0), CODE)
  const first = core.debugRun('step')
  assert.deepEqual(first, { reason: 'stepped', cpu: 0, address: CODE + 2, executed: 1, breakpoint: null, access: null, accessed: null })
  assert.equal(core.midFrame, true)
  for (let i = 1; i < STEPS - 1; i++) assert.equal(core.debugRun('step').reason, 'stepped')
  const frames = core.frameCount
  const last = core.debugRun('step')
  assert.equal(last.reason, 'frame-end')
  assert.equal(last.address, CODE)
  assert.equal(core.midFrame, false)
  assert.equal(core.frameCount, frames + 1)
  assert.equal(core.audioAvailable > 0, true)
})

test('a frame stepped through leaves the same machine as one run whole', async () => {
  const stepped = await boot()
  const whole = await boot()
  for (let frame = 0; frame < 3; frame++) {
    whole.setInput(0, 1 << frame)
    stepped.setInput(0, 1 << frame)
    whole.runFrame()
    let result
    do result = stepped.debugRun('step')
    while (result.reason === 'stepped')
    assert.equal(result.reason, 'frame-end')
  }
  assert.equal(stepped.stateHash(), whole.stateHash())
  assert.equal(stepped.readRegister(0, 1), whole.readRegister(0, 1))
  assert.equal(stepped.frameCount, whole.frameCount)
})

test('an execute breakpoint fires before its instruction; calling again goes past it', async () => {
  const core = await boot()
  assert.deepEqual(core.breakpointKinds(0), ['execute'])
  assert.equal(core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: CODE + 10 }]), true)
  const hit = core.debugRun('run')
  assert.deepEqual(hit, { reason: 'break', cpu: 0, address: CODE + 10, executed: 5, breakpoint: 0, access: 'execute', accessed: CODE + 10 })
  const again = core.debugRun('run')
  assert.equal(again.reason, 'frame-end')
  assert.equal(again.executed, STEPS - 5)
  // In the next frame it fires again.
  assert.equal(core.debugRun('run').reason, 'break')
})

test('a breakpoint on the first instruction of a frame fires before anything runs', async () => {
  const core = await boot()
  core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: CODE }])
  const hit = core.debugRun('run')
  assert.equal(hit.reason, 'break')
  assert.equal(hit.executed, 0)
  assert.equal(core.midFrame, true)
})

test('calling again goes past only the instruction the call before stopped at', async () => {
  const core = await boot()
  core.setBreakpoints([
    { cpu: 0, kinds: ['execute'], first: CODE + 4 },
    { cpu: 0, kinds: ['execute'], first: CODE + 10 },
  ])
  assert.equal(core.debugRun('run').address, CODE + 4)
  assert.equal(core.debugRun('run').address, CODE + 10)
  // Moved back to the first breakpoint's instruction: it is not the one the
  // call before stopped at, so it fires at once.
  assert.equal(core.writeRegister(0, 0, CODE + 4), true)
  const again = core.debugRun('run')
  assert.equal(again.reason, 'break')
  assert.equal(again.address, CODE + 4)
  assert.equal(again.executed, 0)
})

test('a call the core cannot do starts no frame, and the input for it waits', async () => {
  const core = await boot()
  core.moveMouse(5, 0)
  core.scrollMouse(1)
  assert.equal(core.debugRun('step', { cpu: 3 }).reason, 'error')
  assert.equal(core.midFrame, false)
  core.runFrame()
  const answers = new DataView(core.memory(SYSTEM_RAM).buffer, core.memory(SYSTEM_RAM).byteOffset)
  // The probe's answers 35 (mouse x) and 38 (wheel) as read by the last frame.
  assert.equal(answers.getInt32(35 * 4, true), 5)
  assert.equal(answers.getUint32(38 * 4, true), 1)
})

test('a list the core cannot check is refused whole, and the one it had is kept', async () => {
  const core = await boot()
  core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: CODE + 4 }])
  assert.equal(core.setBreakpoints([{ cpu: 0, kinds: ['write'], first: 0x2000 }]), false)
  assert.equal(core.setBreakpoints([{ cpu: 1, kinds: ['execute'], first: CODE }]), false)
  assert.equal(core.debugRun('run').address, CODE + 4)
  assert.equal(core.setBreakpoints([]), true)
  assert.equal(core.debugRun('run').reason, 'frame-end')
})

test('the budget gives control back inside the frame', async () => {
  const core = await boot()
  const result = core.debugRun('run', { budget: 3 })
  assert.equal(result.reason, 'budget')
  assert.equal(result.executed, 3)
  assert.equal(core.midFrame, true)
})

test('a frame stopped in the middle is finished by the core, not started again, when a frame is asked for', async () => {
  const stopped = await boot()
  const whole = await boot()
  stopped.setInput(0, 0b101)
  whole.setInput(0, 0b101)
  stopped.debugRun('run', { budget: 7 })
  // The input changes while the frame is stopped: the frame keeps what it
  // latched when it began.
  stopped.setInput(0, 0)
  stopped.runFrame()
  whole.runFrame()
  assert.equal(stopped.midFrame, false)
  assert.equal(stopped.frameCount, 1)
  assert.equal(stopped.stateHash(), whole.stateHash())
  assert.equal(stopped.readRegister(0, 1), whole.readRegister(0, 1))
})

test('finishing a frame checks no breakpoint', async () => {
  const core = await boot()
  core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: CODE + 2, last: CODE + 30 }])
  assert.equal(core.debugRun('run').reason, 'break')
  const finished = core.debugRun('finish')
  assert.equal(finished.reason, 'frame-end')
  assert.equal(finished.executed, STEPS - 1)
})

test('with a frame stopped in the middle, a core that cannot save there refuses states', async () => {
  const core = await boot()
  assert.equal(core.statesMidFrame, false)
  const before = core.saveState()
  core.debugRun('step')
  assert.throws(() => core.saveState(), /could not save/)
  assert.equal(core.loadState(before), false)
  assert.throws(() => core.stateHash(), /could not summarise/)
  core.debugRun('finish')
  assert.equal(core.loadState(before), true)
})

test('a reset ends a stop, and the next frame starts from the reset machine', async () => {
  const core = await boot()
  core.debugRun('step')
  core.reset()
  assert.equal(core.midFrame, false)
  assert.equal(core.nextInstruction(0), CODE)
  assert.equal(core.debugRun('run').executed, STEPS)
})

test('the disassembly comes from the core, and stops where its code ends', async () => {
  const core = await boot()
  assert.deepEqual(core.disassemble(0, CODE, 3), [
    { address: CODE, size: 2, text: 'add acc, #1' },
    { address: CODE + 2, size: 2, text: 'add acc, #2' },
    { address: CODE + 4, size: 2, text: 'add acc, #3' },
  ])
  assert.equal(core.disassemble(0, CODE + 28, 8).length, 2)
  assert.deepEqual(core.disassemble(0, 0x2000, 4), [])
  assert.equal(core.disassemble(0, CODE, 1000).length, STEPS)
  assert.deepEqual(core.disassemble(1, CODE, 4), [])
})

test('the answers the probe keeps are still read through the blocks', async () => {
  const core = await boot()
  assert.notEqual(core.memory(SYSTEM_RAM), null)
})
