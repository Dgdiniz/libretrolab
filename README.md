# libretrolab

Extensions to the libretro API for what RetroLab needs and libretro does not
have, the small host that lets a program run a libretro core built into a
WebAssembly module, and the tests a core has to pass.

The frontend is the program that runs the core: in RetroLab, the app, which
runs each frame, draws the picture, plays the sound, reads the controls and
keeps the saves. The host is only the layer inside the core's module that
answers the core in libretro's terms.

## The extensions

`host/include/libretrolab.h` declares optional extensions a core offers
through libretro's door for them (`RETRO_ENVIRONMENT_SET_PROC_ADDRESS_CALLBACK`):
for now the debugging families `retrolab.debug.cpu` (processors, registers,
memory as each processor's bus maps it), `retrolab.debug.exec` (running in
pieces smaller than a frame, and why it stopped), `retrolab.debug.break`
(breakpoints, as one list), `retrolab.debug.disasm` (the disassembly, by
the core's own disassembler), `retrolab.debug.log` (the instructions a
processor ran, kept while a frontend asks) and `retrolab.debug.calls` (the
call stack, followed while a frontend asks). A core that offers none still
runs in every libretro frontend, and one that offers them runs unchanged
where nobody asks for them. `spec/debug.md` says what each family promises;
the families are drafts until each has an implementation and two consumers.

## The host

A libretro core calls its frontend's functions in C to hand over a picture
and sound, to read the controls and to ask for what it needs. In a browser
the core is a WebAssembly module, and those functions have to be in the same
module: `host/src/rl_host.c` is linked into it and answers them (video,
audio, input, environment requests), and it offers the program that embeds
the module a short list of plain C functions in their place: load a game,
run one frame, where the picture and the samples are, set the buttons, save
and load state. One module holds one core and one game; a second instance is
a second module. `host/web/hosted-core.mjs` wraps a linked module so a page
or a test deals in bytes, numbers and typed arrays. `spec/core.md` goes
through the functions in the order a page needs them, and `spec/netplay.md`
says what online play with rollback adds.

What the host tells a core, beyond the basics:

- whether a frame's picture and sound are wanted, and what becomes of the
  machine the frame leaves: kept, a frame run again with corrected input, or
  thrown away;
- what kind of state is being taken: one that is kept, or one taken and
  loaded back within the same run, as rollback does;
- the calendar clock the game starts from, which the page gives and may
  hold, so the two sides of a netplay session start with the same clock;
- what a computer's or a modern console's game reads besides the buttons:
  the keyboard (each key's state, and the key events for a core that takes
  them through a callback, given as the frame starts), the mouse on port 0
  (the motion and wheel steps added up for the frame, and its five
  buttons), the two analog sticks of each port, and the pointer on port 0,
  a place on the picture for a console with a touch screen, all latched at
  the start of a frame as the buttons are;
- for a core that draws with the graphics card, a WebGL 2 context (OpenGL
  ES 3.0) on a canvas the page gives: the core draws into a target of the
  host's, and each picture it presents is copied to the canvas at the
  picture's size, right side up, where the page takes it as an image; the
  host can also read it back into memory. A context the browser takes away
  is noticed, and when it comes back the core is asked to rebuild what it
  had on the card.

What a core tells the program through the host: the messages it asks to be
shown, and that its game is over or cannot go on, after which no frame runs.
A core that says so while its game loads refused the game.

A module for such a core is linked with `-DRL_HOST_GPU --js-library
host/src/rl_gl.js -sUSE_WEBGL2=1 -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2
-sFULL_ES3=1`, and exports `specialHTMLTargets` and `GL` with the other
runtime methods. `host/src/rl_gl.js` replaces Emscripten's buffer mapping,
which refuses to map for reading and refuses a write-only map that a driver
accepts, and its wait on a fence, since a page may not wait for the card.

A module built with threads (`-pthread`) is linked with `--js-library
host/src/rl_threads.js`: Emscripten has the page wait for its threads'
messages with a wait nothing ends, and a browser keeps the module's whole
memory for as long as the page lives with it. With the library the page is
told by messages instead, and ending the module's workers (`PThread`, exported
with the other runtime methods) is all it takes to let the module go.

`host/include/libretro.h` is the libretro header, unchanged; its README says
which commit.

The host answers the memory a debugger shows from the memory map the core
declared, and hands the extensions a core offers to the embedding program as
plain functions (`rl_debug_*` in `host/src/rl_host.h`).

## The tests

- `tests/probe/` is a libretro core with no console in it: it asks the host
  what a real core asks of its frontend, and keeps the answers where a test
  reads them. `tests/probe.test.mjs` checks the host against it.
- `tests/gpu-host.test.mjs` checks what the host does for a core that draws
  with the graphics card, on the probe linked with that support and a
  stand-in for the WebGL 2 context, so it needs no card.
- `tests/hosted-core.test.mjs` exercises the wrapper on any linked core.
- `tests/gl-library.test.mjs` checks `host/src/rl_gl.js` with stand-ins for
  what Emscripten links beside it, so it needs no build and no card.
- `tests/threads-library.test.mjs` checks `host/src/rl_threads.js` the same
  way.
- `tests/headless.mjs` runs a game without a browser and checks that two
  runs agree, that a state loads and saves back, and that frames run
  without output leave the same machine.
- `tests/determinism.mjs` is the test a core passes before it is offered
  for netplay: one instance plays a match straight through, another plays
  it the way rollback does, and the two must reach the same state and give
  the same pictures and samples.
- `tests/debug-host.test.mjs` checks the host's debugger against the probe,
  which declares a memory map and offers the debugging families for a
  processor of its own.
- `tests/debug-core.test.mjs` is what a core that offers the debugging
  families has to pass, with any game; `tests/roms/make_gba_debug_testrom.py`
  writes two Game Boy Advance programs that use interrupts, wait for them,
  use DMA and make calls, the cases a debugger finds hardest.
- `tests/fingerprint.mjs` takes a core's fingerprint with a game: the
  machine state and the picture at fixed frames of a scripted match, from a
  fixed clock. `tests/fingerprint-core.mjs` holds the script and uses
  nothing of Node, so a page runs the same code: two places whose
  fingerprints agree run the build the same way, which is what a netplay
  session between them needs. `--compare` says where two first part.
- `tests/command-line.mjs` reads the arguments of `headless.mjs`,
  `determinism.mjs` and `fingerprint.mjs`; `tests/command-line.test.mjs`
  checks it.

With the Emscripten tools on the path:

    tests/probe/build.sh /tmp/probe.mjs
    RL_PROBE=/tmp/probe.mjs node --test tests/probe.test.mjs tests/debug-host.test.mjs
    RL_MODULE=/tmp/probe.mjs RL_GAME=README.md node --test tests/hosted-core.test.mjs
    tests/probe/build.sh /tmp/probe-gpu.mjs gpu
    RL_PROBE=/tmp/probe-gpu.mjs node --test tests/gpu-host.test.mjs
    node --test tests/gl-library.test.mjs tests/threads-library.test.mjs tests/fingerprint-core.test.mjs tests/command-line.test.mjs

The probe needs no game of anyone's: any file serves as one.

## Licence

MIT (`LICENSE`). `host/include/libretro.h` is the libretro API header, under
the MIT licence statement it carries at its top; `host/include/libretrolab.h`
is this repository's.
