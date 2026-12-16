// The OpenGL ES 3.0 a core draws with, where WebGL 2 differs from it and
// Emscripten's emulation is stricter than a driver.
//
// Linked into a module that draws with the graphics card (--js-library, beside
// RL_HOST_GPU). It replaces Emscripten's glMapBufferRange and glUnmapBuffer.
//
// WebGL has no mapped buffers: Emscripten hands out memory of the module's
// own and copies the whole range into the buffer when it is unmapped. Its
// glMapBufferRange refuses GL_MAP_UNSYNCHRONIZED_BIT, and a map that does not
// invalidate the range. Neither refusal is needed for writing: unsynchronized
// only tells a driver it need not wait for draws still reading the buffer,
// and every map here is already one that waits for nothing. A map without
// invalidation asks that the bytes the core does not write keep their old
// contents; this emulation cannot read them, so a core that maps more than
// it writes gets whatever the memory held in the rest, as Emscripten would
// give it. The cores this was written for (Beetle PSX streams its vertices
// that way) draw only what they wrote.
//
// glUnmapBuffer is Emscripten's, and it also counts the bytes copied into
// buffers this way, which a test reads as a cost per frame.
//
// SPDX-License-Identifier: MIT

addToLibrary({
  $rlMappedBytes: 0,

  glMapBufferRange__deps: ['$emscriptenWebGLGetBufferBinding', '$emscriptenWebGLValidateMapBufferTarget', 'malloc'],
  glMapBufferRange: (target, offset, length, access) => {
    if (access & 0x1 /* GL_MAP_READ_BIT */) {
      err('glMapBufferRange cannot read a buffer back in WebGL');
      return 0;
    }
    if (!(access & 0x2 /* GL_MAP_WRITE_BIT */)) {
      err('glMapBufferRange access must include MAP_WRITE');
      return 0;
    }
    if (!emscriptenWebGLValidateMapBufferTarget(target)) {
      GL.recordError(0x500 /* GL_INVALID_ENUM */);
      err('GL_INVALID_ENUM in glMapBufferRange');
      return 0;
    }
    var mem = _malloc(length), binding = emscriptenWebGLGetBufferBinding(target);
    if (!mem) return 0;
    binding = GL.mappedBuffers[binding] ??= {};
    binding.offset = offset;
    binding.length = length;
    binding.mem = mem;
    binding.access = access;
    return mem;
  },

  glUnmapBuffer__deps: ['$emscriptenWebGLGetBufferBinding', '$emscriptenWebGLValidateMapBufferTarget', 'free', '$rlMappedBytes'],
  glUnmapBuffer: (target) => {
    if (!emscriptenWebGLValidateMapBufferTarget(target)) {
      GL.recordError(0x500 /* GL_INVALID_ENUM */);
      err('GL_INVALID_ENUM in glUnmapBuffer');
      return 0;
    }
    var buffer = emscriptenWebGLGetBufferBinding(target);
    var mapping = GL.mappedBuffers[buffer];
    if (!mapping || !mapping.mem) {
      GL.recordError(0x502 /* GL_INVALID_OPERATION */);
      err('buffer was never mapped in glUnmapBuffer');
      return 0;
    }
    if (!(mapping.access & 0x10 /* GL_MAP_FLUSH_EXPLICIT_BIT */)) {
      GLctx.bufferSubData(target, mapping.offset, HEAPU8, mapping.mem, mapping.length);
      rlMappedBytes += mapping.length;
    }
    _free(mapping.mem);
    mapping.mem = 0;
    return 1;
  },

  // Bytes copied into buffers by unmapping them, since the module started.
  rl_gl_mapped_bytes__deps: ['$rlMappedBytes'],
  rl_gl_mapped_bytes: () => rlMappedBytes,
});
