// host/src/rl_gl.js, the part of OpenGL ES 3.0 it answers in place of
// Emscripten: mapped buffers and waiting for the card. The library is
// evaluated here with stand-ins for what Emscripten links beside it, so the
// test needs neither a build nor a graphics card.
//
// usage: node --test tests/gl-library.test.mjs
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../host/src/rl_gl.js', import.meta.url), 'utf8')

const MAP_READ = 0x1
const MAP_WRITE = 0x2
const INVALIDATE_RANGE = 0x4
const FLUSH_EXPLICIT = 0x10
const UNSYNCHRONIZED = 0x20
const ARRAY_BUFFER = 0x8892
const PIXEL_PACK_BUFFER = 0x88eb

/**
 * The library's functions over one buffer of `bytes` bytes (named 7, bound
 * to every target) and 256 bytes of module memory.
 */
function library(bytes = 32) {
  const memory = new Uint8Array(256)
  const buffer = Uint8Array.from({ length: bytes }, (_, i) => 100 + i)
  const calls = []
  let next = 16
  const GLctx = {
    getBufferSubData(target, from, into, at, length) {
      calls.push('read')
      into.set(buffer.subarray(from, from + length), at)
    },
    bufferSubData(target, to, from, at, length) {
      calls.push('write')
      buffer.set(from.subarray(at, at + length), to)
    },
    flush: () => calls.push('flush'),
    clientWaitSync(sync, flags, timeout) {
      calls.push(`ask ${sync} ${flags} ${timeout}`)
      return 0x911b // GL_TIMEOUT_EXPIRED
    },
  }
  const GL = { mappedBuffers: {}, syncs: [null, 'fence'], errors: [], recordError: (code) => GL.errors.push(code) }
  const freed = []
  const malloc = (size) => {
    const at = next
    next += size
    return at
  }
  let entries
  // The names the library's code finds beside it once Emscripten has linked
  // it: `$name` is a plain name, a C function has an underscore in front.
  const evaluate = new Function(
    'addToLibrary', 'GL', 'GLctx', 'HEAPU8', '_malloc', '_free', 'err',
    'emscriptenWebGLGetBufferBinding', 'emscriptenWebGLValidateMapBufferTarget',
    `var rlMappedBytes = 0;\n${source}`,
  )
  evaluate(
    (given) => { entries = given },
    GL, GLctx, memory, malloc, (at) => freed.push(at), () => {},
    () => 7,
    (target) => target === ARRAY_BUFFER || target === PIXEL_PACK_BUFFER,
  )
  return { ...entries, GL, memory, buffer, calls, freed }
}

test('a range mapped for reading holds what the buffer holds, and is not written back', () => {
  const gl = library()
  const at = gl.glMapBufferRange(PIXEL_PACK_BUFFER, 4, 8, MAP_READ)
  assert.notEqual(at, 0)
  assert.deepEqual([...gl.memory.subarray(at, at + 8)], [104, 105, 106, 107, 108, 109, 110, 111])
  gl.memory[at] = 1
  assert.equal(gl.glUnmapBuffer(PIXEL_PACK_BUFFER), 1)
  assert.equal(gl.buffer[4], 104)
  assert.deepEqual(gl.calls, ['read'])
  assert.deepEqual(gl.freed, [at])
  assert.equal(gl.rl_gl_mapped_bytes(), 0)
})

test('a range mapped for writing is written when it is unmapped, whatever the driver was told', () => {
  for (const access of [MAP_WRITE, MAP_WRITE | UNSYNCHRONIZED, MAP_WRITE | INVALIDATE_RANGE | UNSYNCHRONIZED]) {
    const gl = library()
    const at = gl.glMapBufferRange(ARRAY_BUFFER, 0, 4, access)
    gl.memory.set([1, 2, 3, 4], at)
    assert.equal(gl.glUnmapBuffer(ARRAY_BUFFER), 1)
    assert.deepEqual([...gl.buffer.subarray(0, 5)], [1, 2, 3, 4, 104])
    assert.deepEqual(gl.calls, ['write'])
    assert.equal(gl.rl_gl_mapped_bytes(), 4)
  }
})

test('a range mapped for both starts from the buffer and is written back', () => {
  const gl = library()
  const at = gl.glMapBufferRange(ARRAY_BUFFER, 0, 4, MAP_READ | MAP_WRITE)
  gl.memory[at + 1] = 9
  gl.glUnmapBuffer(ARRAY_BUFFER)
  assert.deepEqual([...gl.buffer.subarray(0, 4)], [100, 9, 102, 103])
})

test('a range whose changes are flushed one by one is not written again', () => {
  const gl = library()
  gl.glMapBufferRange(ARRAY_BUFFER, 0, 4, MAP_WRITE | FLUSH_EXPLICIT)
  gl.glUnmapBuffer(ARRAY_BUFFER)
  assert.deepEqual(gl.calls, [])
})

test('a map for neither, a target that is no buffer, and an unmap with no map are errors', () => {
  const gl = library()
  assert.equal(gl.glMapBufferRange(ARRAY_BUFFER, 0, 4, UNSYNCHRONIZED), 0)
  assert.equal(gl.glMapBufferRange(0x0de1, 0, 4, MAP_WRITE), 0)
  assert.equal(gl.glUnmapBuffer(ARRAY_BUFFER), 0)
  assert.deepEqual(gl.GL.errors, [0x502, 0x500, 0x502])
})

test('a core that waits for the card is told it is done, and one that asks gets the answer', () => {
  const gl = library()
  assert.equal(gl.glClientWaitSync(1, 0, 1000, 0), 0x911c)
  assert.equal(gl.glClientWaitSync(1, 0, 0, 1), 0x911c)
  assert.deepEqual(gl.calls, ['flush', 'flush'])
  assert.equal(gl.glClientWaitSync(1, 1, 0, 0), 0x911b)
  assert.deepEqual(gl.calls, ['flush', 'flush', 'ask fence 1 0'])
})
