// What a core that offers the retrolab.debug families has to do, checked on
// a linked module and a game: the second consumer of those families, after
// the app's debugger.
//
// usage: RL_MODULE=<module.mjs> RL_GAME=<game file> node --test tests/debug-core.test.mjs
//
// A family the core does not offer skips its checks; a table the core offers
// with another size or version than asked for fails. RL_FRAMES (60 unless
// set) is how many frames the comparisons run. When the core needs a BIOS,
// RL_SYSTEM names the files, separated by commas.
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

test('a frame run one instruction at a time leaves the same machine as a frame run whole', { skip: skipUnless('exec') }, async () => {
  const stepped = await boot()
  const whole = await boot()
  for (let frame = 0; frame < FRAMES; frame++) {
    whole.runFrame()
    stepFrame(stepped)
  }
  assert.equal(stepped.frameCount, whole.frameCount)
  assert.equal(stepped.stateHash(), whole.stateHash())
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
  stopped.debugRun('run', { budget: 500 })
  stopped.runFrame()
  whole.runFrame()
  assert.equal(stopped.midFrame, false)
  assert.equal(stopped.frameCount, whole.frameCount)
  assert.equal(stopped.stateHash(), whole.stateHash())
})

test('an execute breakpoint stops before its instruction, where the instructions before it ran, and calling again goes past it', { skip: skipUnless('exec', 'break') }, async () => {
  // The instructions the processor runs, a frame in, in order: a breakpoint
  // on every address stops before each one, and each call runs one. (The
  // next instruction read before a step is not always the one the step runs:
  // a processor waiting for an interrupt runs the interrupt's code first.)
  // A game may wait for whole frames running almost nothing: the frame
  // traced is the first, from the second on, that runs 50 instructions.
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
    if (addresses.length >= 50) break
    if (traced.midFrame) traced.debugRun('finish')
    assert.equal(traced.loadState(state), true)
  }
  assert.ok(addresses.length >= 50, 'a frame that runs 50 instructions')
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

test('a breakpoint never reached lets the frame end', { skip: skipUnless('exec', 'break') }, async () => {
  const core = await boot()
  const bits = core.cpus[0].addressBits
  const nowhere = bits >= 32 ? 0xffff_fff0 : 2 ** bits - 16
  core.setBreakpoints([{ cpu: 0, kinds: ['execute'], first: nowhere, last: nowhere + 15 }])
  assert.equal(core.debugRun('run').reason, 'frame-end')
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
  first.debugRun('run', { budget: 777 })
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
