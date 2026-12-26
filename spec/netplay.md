# libretrolab: online play with rollback

Status: **version 1** of the host's functions, as in [`core.md`](core.md),
which says what the host, the page and the wrapper are.

## What this is

Two people play one game, each at a computer that runs the whole machine.
Only what the players press travels between the two. The machines stay the
same as long as they start alike and run the same frames with the same input.

The other player's input takes time to arrive. *Rollback* does not wait for
it: each side runs every frame when it is due, with a guess in the place of
the input it does not have yet. When the true input arrives and the guess was
wrong, the side loads the state it kept from before the first wrong frame and
runs the frames since then again, with the input corrected.

That asks four things of a core: to start the same on both sides; to do the
same on both, given the same input; to put the whole of its machine in a
state; and to leave the same machine when a frame is run again with nobody
looking.

The host has the functions for that and no more. It connects nobody and sends
nothing. The match is the page's: the number of each frame, what each player
held, the guesses, the states it keeps. What libretro has for a core that
talks to another one over a network or a cable is declined.

## Starting alike

- **The same module, game, system files and options.** The options are set
  before `rl_init`, since a core may read one as it starts.
- **The same clock, held.** Both sides give `rl_set_start_time` one time,
  `rl_set_time_zone` one zone or none, and `rl_set_clock_held(1)`. The core is
  then given the start time and refused the current one, so it advances its
  clock by the frames it runs, and a frame run again finds the clock as it
  was. This binds only a core that takes its time from the frontend; one that
  reads the computer's clock starts differently on each side.
- **Random numbers.** The host has no function for them. A core that takes
  its seed from an option gets the same one on both sides when both set it.
- **One first state.** The sure way is for one side to save a state before
  its first frame and for the other to load it. A core may drop, on a load,
  something it holds right after it starts; then the side that gave the state
  loads it too. The determinism test (below) says which cores need either.

## The number of a frame

The host has none for the match. `rl_frame_count` counts the frames that ran
since the game loaded, those run again among them, and a loaded state does
not move it back. The page numbers the frames of the match itself, and keeps
each state under the number of the frame it was taken before.

## Input that comes late

Input is set by port (`rl_set_input`, `rl_set_analog`), and a frame takes what
is set as it starts. Nothing marks an input as late: the page loads a state
and sets the input of every port again for each frame it runs again, its own
player's too, since a port holds what it was last given. With the wrapper
(`host/web/hosted-core.mjs`):

```js
// The input of `first` was not the one guessed; `now` has not run yet.
core.loadState(states[first])
for (let frame = first; frame < now; frame++) {
  states[frame] = core.saveState()
  core.setInput(0, mine[frame])
  core.setInput(1, theirs[frame])
  core.runFrameHeadless()
}
```

The states after the first came from the wrong run, so each is taken again.
The motion of the mouse, the steps of its wheel and the key events are spent
by the frame that takes them: a frame run again has none unless they are
given again.

## States to go back to

Some cores leave out of a state that is kept what they can build again, the
sound's buffers for instance, and then the frames after a load are not the
frames that followed the save. Told that its states are *short-lived*, taken
and loaded back within the same run, such a core saves all of it.

libretro has two ways to tell a core, and each core asks through one, both or
neither. So a page says both for a match, before it asks for `rl_state_size`:

```js
module._rl_set_fast_savestates(1)
module._rl_set_savestate_context(3) // rollback
```

and puts both back to 0 for a state that is kept. Each holds until it is set
again. The wrapper's `setShortLivedStates` does the two.

The bytes of a state are the page's, to keep and to send: libretro's states
that stay inside the core are declined. What a core declares about the limits
of its states is accepted and not passed on; the determinism test is what
says whether they serve.

## Frames run again

| Function | What it does |
|---|---|
| `void rl_run_frame_as(int present, int phase)` | runs one frame. `present` is 1 when its picture and its sound are wanted, and `phase` what becomes of the machine it leaves |
| `void rl_run_frame_headless(void)` | the same as `rl_run_frame_as(0, 1)`: a frame run again, with no picture or sound |

`rl_run_frame` is `rl_run_frame_as(1, 0)`, and what `core.md` says of a frame
holds for the three. The phases are libretro's (`enum retro_execution_phase`):

| Phase | The frame |
|---|---|
| 0 | runs for the first time, and is kept. Any other number counts as this one |
| 1 | ran before, and is run again with corrected input |
| 2 | runs ahead, and is thrown away |

The core is told both, and may skip the work of drawing and of mixing sound.
With `present` 0 the host drops what the core hands over all the same: there
are no samples, `rl_video_fresh` is 0, and the last picture stays.

**The machine a frame leaves has to be the same either way.** That is the
core's to keep, and in some the picture is part of the machine: the renderer
sets something the game can read. Such a core has its frames run again drawn,
with `rl_run_frame_as(1, 1)`, and the page throws the picture and the sound
away. The wrapper draws them when it is given `drawFramesRunAgain`.

## Comparing two machines

| Function | What it does |
|---|---|
| `int rl_state_hash(uint32_t *halves)` | writes a summary of the machine's state into 8 bytes of the page's: 64 bits, as two halves of 32, the low one first. Returns 1, and 0 with NULL or where no state can be saved |

The summary is FNV-1a, a simple hash, over the bytes `rl_state_save` would
give. It is worked out inside the module, so a state need not be copied out to
be compared.

Two sides compare the summaries of the same frame. A summary is worth what the
state is worth: two machines may differ in something the state leaves out, and
a core whose state gives other bytes for the same machine gives other
summaries too. Both sides tell the core the same about its states.

## What a core must do

| A core has to | Where it shows when it does not |
|---|---|
| take nothing from outside but the input, its options and the clock it is given: not the computer's time, not a seed of its own | two instances that begin or go on differently |
| put the whole machine in a short-lived state, what it holds of the sound too | pictures or samples that part some frames after states that agree |
| give the same bytes for the same machine | a state saved, loaded and saved again that differs |
| leave the same machine whether a frame's output is wanted or not, and whatever becomes of the frame | states that differ while the pictures agree |
| give a state, and take one, before its first frame | the determinism test stops with an error |
| do the same on every computer and in every browser | fingerprints that differ |

Room a core reports and does not fill is no difference: the host clears it.

Two of the requests a core makes for this came to libretro after the release
`host/include/README.md` names: `RETRO_ENVIRONMENT_GET_EXECUTION_PHASE`, which
gives the phase, and `RETRO_ENVIRONMENT_GET_CALENDAR_TIME_INTERFACE`, the
clock. The `libretro.h` beside it has both.

## The determinism test

    node tests/determinism.mjs <module.mjs> <game file>

is what a core passes before it is offered for online play. It plays matches
made from a seed: two players who each hold up to two buttons (the d-pad, A,
B, X, Y, Start), changing after 1 to 24 frames. Every instance is given one
clock, held, and starts from the state the first one had before its first
frame. One instance runs straight through. Another plays the same match as
rollback does: one player's input reaches it up to 6 frames late, it guesses
that this player still holds the last buttons known, it saves a state before
every frame, and when a guess was wrong it goes back and runs again without
picture or sound.

The two are compared every 300 frames, with all input known:

- the state, byte for byte;
- the state saved, loaded and saved again, which has to give the same bytes;
- then, for 60 frames, every picture and every sample. What a state leaves
  out shows up here.

The state after the last frame is compared too. The test exits with 1 when
anything differs.

| Option | Means | If not given |
|---|---|---|
| `--frames N` | the frames of a match | 6000 |
| `--seeds 1,2,3` | the matches, one a seed | 1,2,3 |
| `--max-lag F` | the most frames an input is late | 6 |
| `--checkpoint F` | the frames between two comparisons | 300 |
| `--window F` | the frames whose output is compared after each | 60 |
| `--late-port P` | the late player's port. 0 for a game that reads only the first controller, or wrong guesses would change nothing | 1 |
| `--hold <button>` | one more button for the players: `select`, `l`, `r`, `l2`, `r2`, `l3`, `r3`. May be repeated | none |
| `--system <file>`, `--option key=value` | a file for the system folder, an option set before the core starts. Each may be repeated | none |
| `--kept-states` | the core is not told that its states are short-lived | it is told |
| `--draw-again` | frames run again are drawn, and their output thrown away | they are not |
| `--sabotage` | in the 41st rollback of a match, one frame is run again with a wrong input and left so. The test has to fail: it shows that the game reacts to the late player. It says when a match had fewer rollbacks, and exits with 2 | no |
| `--json <file>` | writes the report to a file | no |

It also says, without failing for it:

- whether an instance started two seconds later begins in the same state,
  given the session's clock, and offered no clock. When it does not, one side
  has to send its state;
- whether the instance that gave a state and the one that loaded it stay the
  same machine. When they do not, the giver has to load it too;
- whether the core's reset, and the game taken out and put back, give the
  machine a new instance has;
- what a frame, a frame run again, a state and a rollback of seven frames
  cost.

## The fingerprint

The determinism test compares a core with itself in one place, and two players
are in two. A *fingerprint* is the machine and the picture at fixed frames of
a scripted match, as 64-bit summaries. Two places that run the same build with
the same game, system files and options have to give the same one. One taken
in each place a session may run, and found equal, says that the build behaves
the same there.

`tests/fingerprint-core.mjs` takes it, and uses nothing of Node or of a
browser, so it runs anywhere the module does:

```js
const result = await fingerprint(HostedCore, createModule, {
  game, // its bytes
  name, // its file name
  files, // for the system folder, by name
  options, // pairs of a key and a value
})
```

`tests/fingerprint.mjs` runs it in Node. A program that follows the same
script gets fingerprints that compare with these:

- **The start**: a new instance, its clock held at 1 January 2026, 12:00 UTC,
  with no zone, and its states kept ones.
- **The script**: 3600 frames. Every 4 frames each of two players gets a new
  choice of up to three of twelve buttons (B, Y, Select, Start, the d-pad, A,
  X, L, R), Start kept one time in eight. The numbers come from
  `scriptRandom(seed)`, a small generator (mulberry32) that gives the same
  sequence everywhere; `scriptedButtons` is the script's definition.
- **The points**: before the first frame, every 300 frames, and after the
  last: `{ frame, state, picture }`, `state` being what `rl_state_hash` gives
  and `picture` the same kind of summary over the picture's bytes, each as 16
  hexadecimal digits.
- **The result**: `{ library, version, frames, every, seed, hold, points }`.
  `firstDifference(a, b)` says where two of them first part, or null.

The tool takes `--frames`, `--every`, `--seed`, `--system` and `--option`.
`--json <file>` writes the result, with where it was taken, and
`--compare <file>` reads another one, says where the two first part, and exits
with 1 when they do.

Neither test offers a canvas, so a core that asks for the graphics card is
refused it in both.

## The other tests

- `tests/probe.test.mjs` checks what the host tells a core of all this,
  against the probe core: output and phase said apart, a frame that leaves
  the same machine whatever is said of it, short-lived states, the clock
  given and held, two instances with one start time that stay one machine,
  the room a state leaves cleared, and a frame run again and drawn.
- `tests/hosted-core.test.mjs` checks that `rl_state_hash` is the summary of
  the bytes a save gives, and that it differs for another machine.
- `tests/headless.mjs --short-lived-states` runs a game with one player: a
  state loaded and what follows it, and frames run without output.
- `tests/fingerprint-core.test.mjs` checks the parts of the fingerprint that
  use no core: the script's numbers, the picture's summary, the comparison.
