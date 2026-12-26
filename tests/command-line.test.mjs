// usage: node --test tests/command-line.test.mjs
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readCommandLine } from './command-line.mjs'

const read = (...words) => readCommandLine(words, { valued: ['frames', 'option', 'system'], said: ['draw-again'] })

test('the files and the options may come in any order', () => {
  const line = read('--frames', '600', 'core.mjs', '--draw-again', 'game.bin')
  assert.deepEqual(line.files, ['core.mjs', 'game.bin'])
  assert.equal(line.value('frames', '100'), '600')
  assert.equal(line.has('draw-again'), true)
})

test('what is not given has the value the tool names, or none', () => {
  const line = read('core.mjs')
  assert.equal(line.value('frames', '100'), '100')
  assert.equal(line.value('frames'), undefined)
  assert.deepEqual(line.every('system'), [])
  assert.deepEqual(line.pairs('option'), [])
  assert.equal(line.has('draw-again'), false)
})

test('an option given several times keeps every value', () => {
  assert.deepEqual(read('--system', 'a.rom', '--system', 'b.rom').every('system'), ['a.rom', 'b.rom'])
})

test('a core\'s option keeps every sign of its value', () => {
  const line = read('--option', 'core_renderer=software', '--option', 'core_args=-x=1 -y=2', '--option', 'core_empty=')
  assert.deepEqual(line.pairs('option'), [['core_renderer', 'software'], ['core_args', '-x=1 -y=2'], ['core_empty', '']])
  assert.throws(() => read('--option', 'core_renderer').pairs('option'), /--option takes key=value, not core_renderer/)
  assert.throws(() => read('--option', '=software').pairs('option'), /takes key=value/)
})

test('an option the tool does not have stops it, and so does one with no value', () => {
  assert.throws(() => read('core.mjs', '--frame', '600'), /no such option: --frame/)
  assert.throws(() => read('core.mjs', '--frames'), /--frames takes a value/)
})
