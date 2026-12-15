# libretrolab

A small libretro frontend that is linked into one core, and the tests a core
hosted by it has to pass.

## The host

`host/src/rl_host.c` answers what a libretro core asks of its frontend
(video, audio, input, environment requests) and offers the embedding
program a short list of plain C functions in their place: load a game, run
one frame, where the picture and the samples are, set the buttons, save and
load state. One module holds one core and one game; a second instance is a
second module. `host/web/hosted-core.mjs` wraps a linked module so a page
deals in bytes, numbers and typed arrays.

What the host tells a core, beyond the basics:

- whether a frame's picture and sound are wanted, and what becomes of the
  machine the frame leaves: kept, a frame run again with corrected input, or
  thrown away;
- what kind of state is being taken: one that is kept, or one taken and
  loaded back within the same run, as rollback does;
- the calendar clock the game starts from, which the page gives and may
  hold, so the two sides of a netplay session start with the same clock.

`host/include/libretro.h` is the libretro header, unchanged; its README says
which commit.

## The tests

- `tests/probe/` is a libretro core with no console in it: it asks the
  frontend what a real core asks and keeps the answers where a test reads
  them. `tests/probe.test.mjs` checks the host against it.
- `tests/hosted-core.test.mjs` exercises the wrapper on any linked core.
- `tests/headless.mjs` runs a game without a browser and checks that two
  runs agree, that a state loads and saves back, and that frames run
  without output leave the same machine.
- `tests/determinism.mjs` is the test a core passes before it is offered
  for netplay: one instance plays a match straight through, another plays
  it the way rollback does, and the two must reach the same state and give
  the same pictures and samples.

With the Emscripten tools on the path:

    tests/probe/build.sh /tmp/probe.mjs
    RL_PROBE=/tmp/probe.mjs node --test tests/probe.test.mjs
    RL_MODULE=/tmp/probe.mjs RL_GAME=README.md node --test tests/hosted-core.test.mjs

The probe needs no game of anyone's: any file serves as one.

## Licence

MIT (`LICENSE`). `host/include/libretro.h` is the libretro API header, under
the MIT licence statement it carries at its top.
