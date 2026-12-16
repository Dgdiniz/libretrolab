// The parts of the fingerprint that use no core: the script, the picture
// summary, the comparison.
//
// usage: node --test tests/fingerprint-core.test.mjs
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FINGERPRINT_DEFAULTS, firstDifference, fnv1a64, scriptRandom, scriptedButtons } from './fingerprint-core.mjs'

test('the script is the same sequence everywhere', () => {
  const a = scriptRandom(1)
  const b = scriptRandom(1)
  const first = [a(), a(), a()]
  assert.deepEqual(first, [b(), b(), b()])
  // mulberry32 seeded with 1, as 32-bit numbers: its well-known first three
  // outputs (0.6270739…, 0.0027357…, 0.5274470…) times 2^32. Another
  // program that follows the script must reproduce them.
  assert.deepEqual(first, [2693262067, 11749833, 2265367787])
  const other = scriptRandom(2)
  assert.notDeepEqual(first, [other(), other(), other()])
})

test('each player holds a choice for a few frames, of the twelve buttons only', () => {
  const frames = scriptedButtons(400, FINGERPRINT_DEFAULTS.seed, 4)
  assert.equal(frames.length, 400)
  for (let frame = 0; frame < frames.length; frame++) {
    if (frame % 4 !== 0) assert.deepEqual(frames[frame], frames[frame - 1])
    for (const buttons of frames[frame]) assert.equal(buttons & ~0xfff, 0)
  }
  assert.ok(frames.some(([p1]) => p1 !== 0), 'the first player presses something')
  assert.ok(frames.some(([, p2]) => p2 !== 0), 'the second player presses something')
  assert.deepEqual(scriptedButtons(400, 1, 4), frames)
})

test('a picture is summarised with FNV-1a over its bytes', () => {
  assert.equal(fnv1a64(new Uint8Array()), 0xcbf29ce484222325n)
  assert.equal(fnv1a64(new TextEncoder().encode('a')), 0xaf63dc4c8601ec8cn)
})

test('two fingerprints are compared point by point', () => {
  const point = (frame, state = 'a', picture = 'b') => ({ frame, state, picture })
  const one = { points: [point(0), point(300)] }
  assert.equal(firstDifference(one, { points: [point(0), point(300)] }), null)
  assert.deepEqual(firstDifference(one, { points: [point(0), point(300, 'c')] }), { index: 1, a: point(300), b: point(300, 'c') })
  assert.deepEqual(firstDifference(one, { points: [point(0)] }), { index: 1, a: point(300), b: null })
  assert.deepEqual(firstDifference({ points: [point(0)] }, one), { index: 1, a: null, b: point(300) })
})
