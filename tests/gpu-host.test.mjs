// What the host does for a core that draws with the graphics card: the context,
// the target the core draws into, the picture on the canvas, the picture read
// back, and what happens when the browser takes the context away. The probe
// core (tests/probe/probe_core.c) asks for the card; the WebGL 2 context is a
// stand-in that holds what the host binds and makes, so no card is needed.
//
// usage: tests/probe/build.sh <probe.mjs> gpu && RL_PROBE=<probe.mjs> node --test tests/gpu-host.test.mjs
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { HostedCore } from '../host/web/hosted-core.mjs'

const { default: createModule } = await import(pathToFileURL(resolve(process.env.RL_PROBE ?? '')).href)

// WebGL 2's own numbers.
const GL = {
  VIEWPORT: 0x0ba2, PACK_ROW_LENGTH: 0x0d02, PACK_SKIP_ROWS: 0x0d03, PACK_SKIP_PIXELS: 0x0d04, PACK_ALIGNMENT: 0x0d05,
  TEXTURE_BINDING_2D: 0x8069, RENDERBUFFER_BINDING: 0x8ca7, DRAW_FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER_BINDING: 0x8caa,
  PIXEL_PACK_BUFFER_BINDING: 0x88ed, PIXEL_UNPACK_BUFFER_BINDING: 0x88ef, MAX_VERTEX_ATTRIBS: 0x8869,
  READ_FRAMEBUFFER: 0x8ca8, DRAW_FRAMEBUFFER: 0x8ca9, FRAMEBUFFER: 0x8d40,
  FRAMEBUFFER_COMPLETE: 0x8cd5, FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
}

/**
 * A canvas and the WebGL 2 context on it, with no card behind them. A texture
 * is made holding a pattern that says where each of its pixels is: red the
 * column, green the row, blue 7, and no alpha, as a core may leave it. A copy
 * to the canvas and a reading come from what is bound, as on a card. A
 * texture wider than `largest` makes no usable target.
 */
function standInCanvas({ largest = 4096 } = {}) {
  const bound = { texture: null, renderbuffer: null, draw: null, read: null }
  const live = { textures: new Set(), framebuffers: new Set(), renderbuffers: new Set() }
  const listeners = new Map()
  const canvas = {
    width: 300,
    height: 150,
    pixels: null, // the rows as WebGL orders them, the bottom one first
    contexts: 0,
    extensionsAsked: 0,
    largest,
    live,
    bound,
    lost: false,
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type) => listeners.delete(type),
    getContext(kind) {
      assert.equal(kind, 'webgl2')
      canvas.contexts++
      return context
    },
    /** As a browser takes the context away: whether the page asked to have it back. */
    lose() {
      canvas.lost = true
      let wanted = false
      listeners.get('webglcontextlost')({ preventDefault: () => { wanted = true } })
      return wanted
    },
    /** As it gives it back: nothing that was on the card is there. */
    giveBack() {
      canvas.lost = false
      for (const set of Object.values(live)) set.clear()
      Object.assign(bound, { texture: null, renderbuffer: null, draw: null, read: null })
      listeners.get('webglcontextrestored')({ preventDefault() {} })
    },
  }
  // Emscripten wraps getContext to work around a fault of an old Safari,
  // unless the canvas says it did.
  canvas.getContextSafariWebGL2Fixed = canvas.getContext

  const make = (set) => () => {
    const made = {}
    set.add(made)
    return made
  }
  const pixelAt = (texture, x, y) => [x & 0xff, y & 0xff, 7, 0]
  const known = {
    canvas,
    getSupportedExtensions: () => [],
    getExtension: () => {
      canvas.extensionsAsked++
      return null
    },
    isContextLost: () => canvas.lost,
    getError: () => 0,
    isEnabled: () => false,
    getParameter(name) {
      switch (name) {
        case GL.VIEWPORT: return new Int32Array(4)
        case GL.TEXTURE_BINDING_2D: return bound.texture
        case GL.RENDERBUFFER_BINDING: return bound.renderbuffer
        case GL.DRAW_FRAMEBUFFER_BINDING: return bound.draw
        case GL.READ_FRAMEBUFFER_BINDING: return bound.read
        case GL.PIXEL_PACK_BUFFER_BINDING:
        case GL.PIXEL_UNPACK_BUFFER_BINDING: return null
        case GL.PACK_ALIGNMENT: return 4
        case GL.PACK_ROW_LENGTH:
        case GL.PACK_SKIP_ROWS:
        case GL.PACK_SKIP_PIXELS: return 0
        case GL.MAX_VERTEX_ATTRIBS: return 16
        default: return 0
      }
    },
    createTexture: make(live.textures),
    createFramebuffer: make(live.framebuffers),
    createRenderbuffer: make(live.renderbuffers),
    deleteTexture: (it) => live.textures.delete(it),
    deleteFramebuffer: (it) => live.framebuffers.delete(it),
    deleteRenderbuffer: (it) => live.renderbuffers.delete(it),
    bindTexture: (_, it) => { bound.texture = it },
    bindRenderbuffer: (_, it) => { bound.renderbuffer = it },
    bindFramebuffer(target, it) {
      if (target !== GL.READ_FRAMEBUFFER) bound.draw = it
      if (target !== GL.DRAW_FRAMEBUFFER) bound.read = it
    },
    texImage2D(_target, _level, _format, width, height) {
      Object.assign(bound.texture, { width, height })
    },
    framebufferTexture2D(_target, _attachment, _kind, texture) {
      bound.draw.color = texture
    },
    checkFramebufferStatus: () =>
      canvas.lost || !bound.draw?.color || bound.draw.color.width > canvas.largest
        ? GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT
        : GL.FRAMEBUFFER_COMPLETE,
    blitFramebuffer(fromX0, fromY0, fromX1, fromY1, toX0, toY0, toX1, toY1) {
      assert.equal(bound.draw, null, 'copied to the canvas')
      assert.ok(fromX1 <= bound.read.color.width && fromY1 <= bound.read.color.height, 'from inside the target')
      const width = Math.abs(toX1 - toX0)
      const height = Math.abs(toY1 - toY0)
      assert.deepEqual([width, height], [canvas.width, canvas.height], 'over the whole canvas')
      canvas.pixels = Array.from({ length: height }, (_, row) =>
        Array.from({ length: width }, (_, column) =>
          pixelAt(bound.read.color, toX1 > toX0 ? fromX0 + column : fromX1 - 1 - column, toY1 > toY0 ? fromY0 + row : fromY1 - 1 - row)))
    },
    readPixels(x, y, width, height, _format, _type, heap, at) {
      for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
          heap.set(pixelAt(bound.read.color, x + column, y + row), at + (row * width + column) * 4)
        }
      }
    },
  }
  // Everything else a context has: it takes the call and makes an object where
  // one is asked for.
  const context = new Proxy(known, {
    get: (it, name) => (name in it ? it[name] : typeof name === 'string' && name.startsWith('create') ? () => ({}) : () => undefined),
  })
  return canvas
}

// The order of enum answer in probe_core.c.
const A = { cardTaken: 50, contextResets: 51, contextDestroys: 52 }
const SYSTEM_RAM = 2
const answer = (core, index) => {
  const bytes = core.memory(SYSTEM_RAM)
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(index * 4, true)
}
const times = (core) => ({ resets: answer(core, A.contextResets), destroys: answer(core, A.contextDestroys) })

/** A game drawn with the card, its largest picture `wide` times 1024 pixels wide, or of its own size. */
const cardGame = (wide = 0) => new Uint8Array([1, 2, 3, 4, 'G'.charCodeAt(0), wide])
const plainGame = new Uint8Array([1, 2, 3, 4, 0, 0])
const boot = (canvas, game = cardGame()) =>
  HostedCore.create(createModule, { game, name: 'a.probe', gpuCanvas: canvas, moduleOptions: { printErr() {} } })

function loadAnother(core, game) {
  const m = core.module
  m._rl_unload_game()
  const at = m._rl_alloc(game.length)
  m.HEAPU8.set(game, at)
  return m._rl_load_game(at, game.length, m.stringToNewUTF8('/rl/game/b.probe')) === 1
}
const alive = (canvas) => Object.fromEntries(Object.entries(canvas.live).map(([name, set]) => [name, set.size]))

test('a core that draws with the card has its context once its game is loaded, and its picture is on the canvas alone', async () => {
  const canvas = standInCanvas()
  const core = await boot(canvas)
  assert.equal(answer(core, A.cardTaken), 1)
  assert.equal(core.gpuActive, true)
  assert.deepEqual(times(core), { resets: 1, destroys: 0 })
  assert.equal(canvas.contexts, 1)

  core.runFrame()
  assert.deepEqual([canvas.width, canvas.height], [64, 48], 'the canvas takes the size of the picture')
  // The core draws from the bottom row up, as the canvas does: row for row.
  assert.deepEqual(canvas.pixels[0][5], [5, 0, 7, 0])
  assert.deepEqual(canvas.pixels[47][63], [63, 47, 7, 0])
  assert.deepEqual(core.picture, { pointer: 0, length: 0, width: 64, height: 48, fresh: true })
  assert.equal(core.pictureBytes().length, 0)
  // What the host bound to copy it is as the core left it.
  assert.deepEqual(canvas.bound, { texture: null, renderbuffer: null, draw: null, read: null })

  // A frame run again draws nothing.
  canvas.pixels = null
  core.runFrameHeadless()
  assert.equal(canvas.pixels, null)
  assert.equal(core.picture.fresh, false)
})

test('read back, a picture is in memory with its top row first and nothing seen through it, for the frames that asked', async () => {
  const canvas = standInCanvas()
  const core = await boot(canvas)
  core.setGpuReadback(true)
  core.runFrame()
  const { pointer, length } = core.picture
  assert.notEqual(pointer, 0)
  assert.equal(length, 64 * 48 * 4)
  const bytes = core.pictureBytes()
  const at = (x, y) => [...bytes.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)]
  assert.deepEqual(at(5, 0), [5, 47, 7, 255])
  assert.deepEqual(at(63, 47), [63, 0, 7, 255])

  core.setGpuReadback(false)
  core.runFrame()
  assert.deepEqual(core.picture, { pointer: 0, length: 0, width: 64, height: 48, fresh: true }, 'the old one is not passed for the new')
})

test('a game whose pictures are larger than the card draws is refused, and the core is told of no context', async () => {
  const canvas = standInCanvas({ largest: 4096 })
  await assert.rejects(boot(canvas, cardGame(8)), /the core refused the game a\.probe/)
  assert.deepEqual(alive(canvas), { textures: 0, framebuffers: 0, renderbuffers: 0 }, 'nothing is left on the card')

  // The module still takes a game that fits.
  const other = standInCanvas({ largest: 4096 })
  const core = await boot(other, plainGame)
  assert.equal(loadAnother(core, cardGame(8)), false)
  assert.equal(core.gpuActive, false)
  assert.equal(loadAnother(core, cardGame(4)), true)
  assert.deepEqual(times(core), { resets: 1, destroys: 0 }, 'those of the game that fits')
  core.runFrame()
  assert.deepEqual([other.width, other.height], [64, 48])
})

test('a context taken away and given back: frames run meanwhile, and the core builds its objects again', async () => {
  const canvas = standInCanvas()
  const core = await boot(canvas)
  core.runFrame()
  assert.equal(canvas.lose(), true, 'the browser is asked to give it back')
  assert.equal(core.gpuLost, true)
  canvas.pixels = null
  core.runFrame()
  core.runFrame()
  assert.equal(core.frameCount, 3)
  assert.equal(canvas.pixels, null)
  assert.equal(core.picture.fresh, false)
  assert.deepEqual(times(core), { resets: 1, destroys: 0 })

  const asked = canvas.extensionsAsked
  canvas.giveBack()
  assert.equal(core.gpuLost, false)
  core.runFrame()
  assert.deepEqual(times(core), { resets: 2, destroys: 1 })
  assert.equal(core.gpuRestores, 1)
  assert.ok(canvas.extensionsAsked > asked, 'the extensions are turned on again')
  assert.deepEqual(canvas.pixels[47][63], [63, 47, 7, 0])
  assert.equal(core.ended, false)
  core.runFrame()
  assert.deepEqual(times(core), { resets: 2, destroys: 1 }, 'once')
})

test('a context given back with no room for the target ends the game, and the page is told', async () => {
  const canvas = standInCanvas()
  const core = await boot(canvas)
  core.runFrame()
  canvas.lose()
  canvas.largest = 16
  canvas.giveBack()
  core.runFrame()
  assert.equal(core.ended, true)
  assert.equal(core.frameCount, 1)
  assert.deepEqual(times(core), { resets: 1, destroys: 1 }, 'the core is told of no context it has no target in')
})

test('a context lost between two games is not handed to the next until it is back, and then as new', async () => {
  const canvas = standInCanvas()
  const core = await boot(canvas)
  core.runFrame()
  core.module._rl_unload_game()
  assert.deepEqual(alive(canvas), { textures: 0, framebuffers: 0, renderbuffers: 0 })
  canvas.lose()
  assert.equal(loadAnother(core, cardGame()), true)
  assert.equal(answer(core, A.cardTaken), 0, 'the core draws without it')
  core.runFrame()
  assert.equal(core.pictureBytes().length, 64 * 48 * 4)

  canvas.giveBack()
  core.runFrame()
  assert.equal(core.ended, false, 'a game that does not draw with the card is left alone')
  const asked = canvas.extensionsAsked
  assert.equal(loadAnother(core, cardGame()), true)
  assert.equal(answer(core, A.cardTaken), 1)
  assert.equal(core.gpuRestores, 1)
  assert.ok(canvas.extensionsAsked > asked)
  canvas.pixels = null
  core.runFrame()
  assert.deepEqual(canvas.pixels[47][63], [63, 47, 7, 0])
  assert.deepEqual(times(core), { resets: 2, destroys: 1 }, 'the first game\'s and this one\'s')
})

test('one canvas for the life of the module: a second game draws on it, and another canvas is refused', async () => {
  const canvas = standInCanvas()
  const core = await boot(canvas)
  core.runFrame()
  assert.equal(loadAnother(core, cardGame()), true)
  assert.deepEqual(times(core), { resets: 2, destroys: 1 })
  assert.equal(canvas.contexts, 1)
  core.runFrame()
  assert.deepEqual([canvas.width, canvas.height], [64, 48])

  const m = core.module
  m._rl_unload_game()
  m.specialHTMLTargets['!other'] = standInCanvas()
  assert.equal(m._rl_gpu_offer(m.stringToNewUTF8('!other')), 0)
  assert.equal(m._rl_gpu_offer(m.stringToNewUTF8('!rl-gpu')), 1)
  assert.equal(loadAnother(core, cardGame()), true)
  assert.equal(answer(core, A.cardTaken), 1)
})

test('a game that asks with no pointer is given no context', async () => {
  const canvas = standInCanvas()
  const core = await boot(canvas, new Uint8Array([1, 2, 3, 4, 'Q'.charCodeAt(0), 0]))
  assert.equal(core.gpuActive, false)
  assert.equal(canvas.contexts, 0)
})
