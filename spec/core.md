# libretrolab: running a libretro core in a page

Status: **version 1**, the number `rl_host_abi` returns. It changes when a
function is removed or changes meaning; an addition keeps it. The C
declarations are in [`host/src/rl_host.h`](../host/src/rl_host.h).

## What this is

A libretro *core* is an emulator built as a library. It runs a game one frame
at a time and leaves the rest to the program that uses it, its *frontend*: it
hands over each picture and its sound, reads the buttons, and asks for its
options and for folders to keep files in. Here the core is compiled with
Emscripten into a WebAssembly *module*, and the frontend is a page.

A core calls its frontend in C, so what takes those calls has to be in the
same module. That is the *host* (`host/src/rl_host.c`), a layer linked into
the module with the core. It answers the core in libretro's terms, and gives
the page plain functions named `rl_*`. The page stays the frontend: it says
when a frame runs, draws the picture, plays the sound, reads the controls and
keeps the saves. "The page" is here any program that runs the module: a
worker or Node does as well.

This document is the part every page uses. [`netplay.md`](netplay.md) says
what online play adds, and [`debug.md`](debug.md) is about debugging, whose
functions are named `rl_debug_*`.

These rules hold for every function:

- **One module holds one core and one game.** A second instance is a second
  module.
- A function is called from the thread that owns the module, and from no
  other. It has done its work when it returns.
- In JavaScript its name has an underscore in front:
  `module._rl_run_frame()`. A pointer is a number, a place in the module's
  memory (`module.HEAPU8`), and NULL is 0. A string is UTF-8 and ends with a
  zero byte.
- **What the page passes in stays the page's to free**: the host copies what
  it keeps. The bytes of a game are the one exception (`rl_load_game`).
- **What a function returns a pointer to is the host's or the core's**, and
  the page never frees it. Only what `rl_alloc` gives is the page's.
- A module that may grow its memory has a new `module.HEAPU8` once it grew:
  read `module.HEAPU8` again after a call, and keep no view of the memory
  across one.

## Making a module

The module is linked from the core and `host/src/rl_host.c`, with
`host/include` and `host/src` on the include path. `tests/probe/build.sh` is
the smallest whole example.

| Core | What its link is given |
|---|---|
| every core | the runtime methods `HEAPU8`, `HEAP16`, `UTF8ToString`, `stringToNewUTF8` and `FS`, and the functions `_malloc` and `_free`, exported |
| one that draws with the graphics card | `-DRL_HOST_GPU --js-library host/src/rl_gl.js -sUSE_WEBGL2=1 -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2 -sFULL_ES3=1`, and `specialHTMLTargets` and `GL` exported too |
| one built with threads (`-pthread`) | `--js-library host/src/rl_threads.js`, and `PThread` exported too |

The `rl_*` functions need no export: they keep themselves in the module. With
`-sMODULARIZE=1 -sEXPORT_ES6=1` the script Emscripten writes exports a
*factory*, a function that makes a module each time it is called. It turns
the options object it is given into the module itself, so each call gets an
object of its own.

A core finds three things different from what it has elsewhere:

- **A sleep returns at once.** libretro's common library leaves `retro_sleep`
  to the frontend here, and the host's does not wait: a frame is one call,
  and nothing else runs meanwhile. A core that brings its own keeps it.
- **A mapped buffer is a copy** (`rl_gl.js`), since WebGL has no mapped
  buffers. A range mapped for reading holds what the buffer holds; one mapped
  for writing alone starts with undefined bytes. What was mapped for writing
  is copied whole into the buffer when it is unmapped, unless the core flushes
  its changes itself: a core has to draw only what it wrote there.
- **Nothing waits for the card** (`rl_gl.js`). A core that waits on a fence
  is told at once that the card is done; one that only asks, with a wait of
  no time, gets the true answer.

## Starting a core

1. Put the files the core looks for (a console's BIOS, for instance) in a
   folder of the module's file system, through `module.FS`.
2. Name the folders, set the options and the clock, and offer a canvas to a
   core that draws with the graphics card.
3. Start the core, with `rl_init`.
4. Load the game, with `rl_load_game`.

What the page gives is given before `rl_init`: a core may ask for it as it
starts.

| Function | What it does |
|---|---|
| `int rl_host_abi(void)` | returns the version of this list of functions, 1 |
| `void rl_set_directories(const char *system_dir, const char *save_dir)` | names the folder the core reads its system files from, given also to a core that asks for its assets, and the folder it writes files of its own to. The page makes the folders, not the host. With NULL for one, the core's request for it is declined |
| `int rl_init(void)` | starts the core. Returns 1, also when it was started already, and 0 for a core of another version of libretro's API |
| `void *rl_alloc(size_t size)`, `void rl_free(void *pointer)` | the module's `malloc` and `free`, for what the page passes in. `rl_alloc` returns NULL when there is no room. A string made by `stringToNewUTF8` is freed with `rl_free` |

## Loading a game

```c
int rl_content_needs_file(const char *path);
int rl_load_game(void *data, size_t size, const char *path);
```

A core takes a game's bytes, or reads its file, and may say which for each
kind of file. `rl_content_needs_file` tells, from the extension of `path`
alone: it returns 1 when the game has to be at `path` in the module's file
system before it loads, and 0 when the core takes the bytes. It is asked once
the core is started; before that it returns 0.

`rl_load_game` returns 1 when the game loaded and 0 when it did not.

- `path` names the game, and is copied. The core reads its extension, also
  when it takes the bytes and no file is at `path`.
- **`data` belongs to the host from this call on, whatever it returns.** It
  comes from `rl_alloc`. The host keeps it while the game is loaded, since
  the core may go on reading it, and frees it when the game is taken out, or
  at once when it did not load. For a game the core reads from its file,
  `data` is NULL and `size` 0.
- The files a game's own file names (the tracks of a cue sheet, the discs of
  a playlist) are put beside it before the call.
- It returns 0 when the core is not started, when a game is loaded already,
  with no `path`, and when the core refused the game. `rl_last_message` then
  has what the core said of it, if it said anything, and the page may load
  another game.
- A core that asks for the end (`rl_ended`) while its game loads refused it:
  the host takes the game out again and returns 0.

```js
const module = await createModule({})
// The folders, the options, the clock and the canvas are given here.
if (!module._rl_init()) throw new Error('the core did not start')

const path = module.stringToNewUTF8('/game/a.nes')
let loaded
if (module._rl_content_needs_file(path)) {
  module.FS.mkdirTree('/game')
  module.FS.writeFile('/game/a.nes', bytes)
  loaded = module._rl_load_game(0, 0, path)
} else {
  const data = module._rl_alloc(bytes.length)
  if (!data) throw new Error('no room for the game')
  module.HEAPU8.set(bytes, data)
  loaded = module._rl_load_game(data, bytes.length, path)
}
module._rl_free(path)
```

## Running frames

| Function | What it does |
|---|---|
| `void rl_run_frame(void)` | runs one frame, its picture and its sound wanted |
| `uint32_t rl_frame_count(void)` | returns how many frames ran since the game loaded. A reset does not change it, nor does a state loaded |
| `void rl_reset(void)` | has the core reset its machine; with no game loaded it does nothing. What the machine keeps is the core's business |

`rl_run_frame_headless` and `rl_run_frame_as` run a frame whose output nobody
wants, or one that ran before: see [`netplay.md`](netplay.md).

As a frame starts:

1. the message of the frame before is dropped;
2. a core whose graphics context was lost and came back builds again what it
   had there;
3. the input is *latched*: the core reads one value for the whole frame, and
   a change the page makes meanwhile counts for the next;
4. the key events that came are handed to a core that takes them;
5. the sound of the frame before is let go.

Then the core runs. The call does nothing with no game loaded, or once the
core asked for the end (`rl_ended`). While a debugger holds a frame stopped
in the middle, the call finishes that frame instead (`debug.md`).

The host keeps no time: the page calls `rl_run_frame` as many times a second
as `rl_fps` says.

## The picture

| Function | Returns |
|---|---|
| `const uint8_t *rl_video_data(void)` | the last picture: red, green, blue and alpha (always 255), a byte each, the top row first, with nothing between the rows. NULL when it is not in memory: before the game's first, and for one drawn with the graphics card, which is on the canvas |
| `unsigned rl_video_width(void)`, `unsigned rl_video_height(void)` | its size in pixels |
| `int rl_video_fresh(void)` | 1 when the last frame brought a new picture, 0 when the core repeated the one before, which is still there |
| `float rl_aspect_ratio(void)` | the shape to show the picture in, its width over its height, as the core names it. 0 or less: take it from the size |
| `unsigned rl_base_width(void)`, `unsigned rl_base_height(void)` | the usual size of the picture, as it is shown |
| `unsigned rl_max_width(void)`, `unsigned rl_max_height(void)` | the size of the largest picture the core says it presents, as it is shown |
| `int rl_pixel_format(void)` | the format the core hands its pictures in: 0 for 0RGB1555, 1 for XRGB8888, 2 for RGB565. The host converts all three |

- **A picture is valid until the next frame runs.** Each has a size of its
  own: a game may change it from one frame to the next.
- **A turned picture is handed upright.** A core may ask for its picture to
  be shown turned by quarter turns: a vertical arcade game is drawn on its
  side. The host turns it, so its size, the usual one and the largest are as
  shown, and the shape a core names is already that of the turned picture. A
  picture drawn with the graphics card is handed as the core drew it.
- **The last picture goes with its game**: once the game is taken out there is
  none, and the size is 0 by 0.

```js
module._rl_run_frame()
const at = module._rl_video_data()
const size = module._rl_video_width() * module._rl_video_height() * 4
const first = module._rl_audio_data() >> 1
const count = module._rl_audio_frames() * 2
const picture = module.HEAPU8.subarray(at, at + size)
const samples = module.HEAP16.subarray(first, first + count)
```

## Drawing with the graphics card

A core that draws with OpenGL ES 3.0 is given a WebGL 2 context, on a canvas
(or an `OffscreenCanvas`) the page offers before the game loads:

```js
module.specialHTMLTargets['!rl-gpu'] = canvas
const name = module.stringToNewUTF8('!rl-gpu')
module._rl_gpu_offer(name)
module._rl_free(name)
```

| Function | What it does |
|---|---|
| `int rl_gpu_offer(const char *target)` | offers the canvas registered under that name. Returns 1; 0 in a module linked without the support, with no name, while a game is loaded, or for another canvas once a core has drawn on one |
| `int rl_gpu_active(void)` | returns 1 when the loaded game draws with the card |
| `void rl_gpu_set_readback(int enabled)` | with 1, each picture is also read back into memory, where `rl_video_data` finds it. It costs a read from the card every frame, and is for tests that compare pictures. 0 at first |
| `int rl_gpu_lost(void)` | returns 1 while the browser has taken the context away |
| `unsigned rl_gpu_restores(void)` | returns how many times the context came back, each counted as the next frame starts |
| `const char *rl_gpu_missing_functions(void)` | returns the names of the functions the core asked for that the browser does not have, separated by spaces, or "". A core usually asks for many it can do without |
| `double rl_gpu_mapped_bytes(void)` | returns the bytes copied into buffers by unmapping them since the module started, which a test reads as a cost |

- **With no canvas offered, a core that asks for a context is refused.** It
  then draws by the processor, or not at all. A module linked without the
  support has these functions too, and they return 0 or "".
- **Each picture is left on the canvas**, at the picture's size and the right
  way up, until the next. `rl_video_width` and `rl_video_height` give the
  size; without the readback, `rl_video_data` gives NULL.
- The core draws into a target of the host's, as large as the largest picture
  it says it presents, and each picture is copied to the canvas from there.
  The target grows when that size does; a picture larger than it is cut. A
  game whose target is more than the card holds does not load.
- **A context stays on its canvas**, so the canvas is the module's for good,
  and each module gets one of its own.
- **The browser may take the context away.** Frames still run, and nothing is
  drawn. When the browser gives it back, the next frame first has the core
  build again what it had on the card. The game ends there (`rl_ended`) when
  the core says it cannot go on, or when the card has no room for the target
  any more.

## Sound

| Function | Returns |
|---|---|
| `const int16_t *rl_audio_data(void)` | the samples of the last frame: signed, 16 bits, left and right in turn |
| `size_t rl_audio_frames(void)` | how many pairs of them there are |
| `double rl_sample_rate(void)` | how many pairs make a second |
| `size_t rl_audio_overflowed(void)` | the pairs dropped since the game loaded: a frame holds 16,384 at most |

The samples are valid until the next frame runs, which lets them go.

## Speed, and what changes while a game runs

`double rl_fps(void)` returns the frames a second of the loaded game, and
`unsigned rl_region(void)` its television standard: 0 for NTSC, 1 for PAL.

A core may change its frame rate, its sample rate, its shape and its sizes
while a game runs. The functions then return the new values, and nothing else
says so: a page that follows them reads them again after each frame.

## Controls

| Function | What it sets |
|---|---|
| `void rl_set_input(unsigned port, uint32_t buttons)` | the buttons held on a port, one bit each, from bit 0 up: B, Y, Select, Start, up, down, left, right, A, X, L, R, L2, R2, L3, R3 (libretro's order, `RETRO_DEVICE_ID_JOYPAD_*`) |
| `void rl_set_analog(unsigned port, unsigned stick, int x, int y)` | where a stick of a port is: `stick` 0 the left, 1 the right; `x` and `y` from -32768 to 32767, right and down positive. A number past those is cut to them |
| `int rl_set_port_device(unsigned port, unsigned device)` | what is plugged into a port: the number of one of the kinds the core offers there, or one of libretro's own (`RETRO_DEVICE_*`). It returns 0 for a port the host does not have |
| `void rl_set_key(unsigned keycode, int down, uint32_t character, unsigned modifiers)` | a key pressed (`down` 1) or let go (0): its `RETROK_` code, the character it types as UTF-32 (0 for none), and the `RETROKMOD_` bits held |
| `void rl_move_mouse(int dx, int dy)` | adds a motion of the mouse, in pixels, right and down positive |
| `void rl_set_mouse_buttons(uint32_t buttons)` | the mouse buttons held: 1 the left, 2 the right, 4 the middle, 8 the fourth, 16 the fifth |
| `void rl_scroll_mouse(int vertical, int horizontal)` | adds steps of the wheel, up and right positive |
| `void rl_set_pointer(int x, int y, int down)` | a finger on the picture, or the mouse for a core that wants a place on it: `x` and `y` from -32767, the left and top edges, to 32767, the right and bottom ones; `down` 1 while it presses |

- There are 8 ports, from 0. What is set on a port past them is ignored.
- **What is held stays** until it is set again: buttons, sticks, keys, mouse
  buttons, the pointer. **What is added up is spent**: the next frame,
  however it is run, takes the motion, the wheel steps and the key events,
  and the one after starts from none.
- A core that asks how far a button is pressed reads a held one as pressed
  all the way.
- A key reaches a core as a state and, when the core gave a keyboard
  callback, as an event, handed over in order before the frame runs. 64
  events are kept between two frames; one more is dropped, and its key's
  state kept. Code 0, and one past libretro's last, are ignored.
- The mouse and the pointer are on port 0. Motion is cut to 16 bits, and any
  number of wheel steps reads as one press for the frame.
- The pointer is one finger. For a place outside the picture give a number
  past those of its edges: the core reads the edge it went past, and no
  press.
- As a game loads, a RetroPad, libretro's standard pad, is plugged into ports
  0 and 1, and the other ports are left as the core has them. What
  `rl_set_port_device` named for a port takes the place of that, for every
  game that loads after; a game that is running is told at once.

A core may offer more than one kind of controller for a port: the pad with two
sticks a console gained later, a mouse, a wheel. It names them as it starts or
as it loads a game.

| Function | Returns |
|---|---|
| `unsigned rl_port_kind_count(unsigned port)` | how many kinds the core offers for a port; 0 when it named none |
| `unsigned rl_port_kind_device(unsigned port, unsigned index)` | the number of one, for `rl_set_port_device` |
| `const char *rl_port_kind_name(unsigned port, unsigned index)` | its name, valid until the core names them again or ends |

## Options

| Function | What it does |
|---|---|
| `int rl_set_option(const char *key, const char *value)` | sets an option. Returns 1, and 0 with no key or no value, or when the host has no room for another key: it holds 256 |
| `unsigned rl_option_count(void)` | returns how many options the host holds, those the core declared and those the page set |
| `const char *rl_option_key(unsigned index)` | returns an option's key |
| `const char *rl_option_spec(unsigned index)` | returns its definition as the core gave it, `Description; first\|second\|third`. NULL for a key the core has not declared |
| `const char *rl_option_value(unsigned index)` | returns the value in force |

An index counts from 0, and past the last the three return NULL. A string is
valid until its option is set or declared again.

- **Set them before `rl_init`**: a core may read one as it starts. A value set
  before the core declares its option stays, in the place of the default.
- An option nobody set has the core's default, the first value of its
  definition.
- Neither the key nor the value is checked. A key the core does not know is
  kept, and stops nothing.
- One set later reaches the core when it next asks whether an option changed.
  What it does then is its own business.
- Options stay for the module's life, from one game to the next.

## Memory and saves

| Function | Returns |
|---|---|
| `void *rl_memory_data(unsigned id)` | where one of the core's memories is: `id` 0 the save memory, 1 the clock, 2 the console's memory, 3 the video memory, 4 the game's ROM (`RETRO_MEMORY_*`). NULL when the core has none of that kind, or no game is loaded |
| `size_t rl_memory_size(unsigned id)` | its size in bytes, 0 when there is none |

- **It is the core's own memory, not a copy**: what the page writes there the
  game reads. Each call asks the core.
- The host keeps no save. The page copies the save memory out before the game
  goes, and writes it back once the game has loaded, before its first frame.
- **A core may keep a save as a file instead**, in the folder
  `rl_set_directories` named. The host neither reads nor writes there: the
  page takes the file with `module.FS`, and puts it back before the game
  loads. libretro asks such a core to write it from time to time and as its
  game goes, so it is taken after `rl_unload_game`, and before the module is
  let go.
- Memory by region, or by the console's own addresses, comes from the map a
  core declares: see `debug.md`.

## States

A *state* is the whole machine as bytes, to go back to it later.

| Function | What it does |
|---|---|
| `size_t rl_state_size(void)` | returns the bytes a state takes, 0 with no game loaded |
| `int rl_state_save(void *buffer, size_t size)` | writes the machine's state into the page's buffer. Returns 1 when the core wrote it |
| `int rl_state_load(const void *buffer, size_t size)` | puts the machine where a state was taken. Returns 1 when the core took it |
| `void rl_set_savestate_context(int context)` | tells the core what its states are for, in libretro's numbers (`enum retro_savestate_context`): 0, as at first, a state that is kept; 3 rollback |
| `void rl_set_fast_savestates(int enabled)` | with 1, tells the core that its states are *short-lived*: taken and loaded back within the same run. 0 at first |

- The bytes are the core's own, with nothing of the host's added. The buffer
  is cleared first, because a core may ask for more room than it fills: what
  it leaves is zero, and not what the buffer held before.
- Saving and loading both return 0 with no game loaded, with no buffer, when
  the core refuses, and while a debugger holds a frame stopped in the middle,
  unless the core takes states there (`debug.md`).
- **A state loaded changes the machine and nothing of the host's**: the frame
  count, the options and the input set stay, and so does the last picture,
  until a frame runs. The one thing that goes is a frame a debugger had
  stopped in the middle (`debug.md`).
- A core may write more into a short-lived state than into one that is kept.
  [`netplay.md`](netplay.md) says why, and has `rl_state_hash`, which gives a
  state's summary.

## The calendar clock

Some consoles have a clock. A core that takes its time from the frontend gets
it from these; another reads the computer's.

| Function | What it does |
|---|---|
| `void rl_set_start_time(double seconds, int32_t nanoseconds, int32_t utc_offset)` | the time the game starts at: whole seconds since 1 January 1970 UTC, the nanoseconds past them, and the seconds east of UTC of the emulated local time |
| `void rl_set_time_zone(int32_t standard_offset, const char *name)` | the zone: its seconds east of UTC in standard time, and its IANA name (`Europe/London`), or NULL or "" when it is not known. 63 bytes of the name are kept |
| `void rl_set_clock_held(int held)` | with 1, the core is refused the current time, and advances the start time by the frames it runs (`netplay.md`). 0 at first |

- **Without a start time a core is refused a clock** and does what it did
  before frontends offered one, which for most is to read the computer's.
  Without a zone it is told that the zone is not known.
- A clock that is not held gives the start time plus the real time gone by
  since `rl_set_start_time`.
- They stay for the games that follow: set the time again before another game.

## Discs

A core that holds several discs, named by a playlist, gives the host
libretro's disc interface.

| Function | What it does |
|---|---|
| `unsigned rl_disc_count(void)` | returns how many discs the core holds, 0 for a core with no disc interface |
| `int rl_disc_index(void)` | returns the disc in the drive, from 0, and -1 for a core with no disc interface |
| `int rl_disc_ejected(void)` | returns 1 while the drive's tray is open |
| `int rl_disc_swap(unsigned index)` | puts a disc in the drive of a loaded game as a player does: the tray opens, the disc changes, the tray closes, all within the call. Returns 1 when the core took it, and 0 for a disc it does not hold or refuses, which leaves the drive as it was |
| `int rl_disc_can_start_on(void)` | returns 1 when the core can be told the disc to start on before its game loads. It is asked once the core is started |
| `int rl_disc_set_initial(unsigned index, const char *path)` | names the disc the next game starts on: its place in the playlist, from 0, and its path, which is copied. Returns 1 when the core can be told; with 0, swap the disc once the game is loaded |

The host tells the core the disc just before the next game loads, for that
game alone. A core may start on its first disc all the same, when the path is
not the playlist's for instance: `rl_disc_index` says, once the game has
loaded, which one is in, and `rl_disc_swap` changes it.

## What the core says

| Function | What it does |
|---|---|
| `const char *rl_library_name(void)`, `const char *rl_library_version(void)` | return the core's name and version, "" before `rl_init` |
| `const char *rl_valid_extensions(void)` | returns the extensions of the games it takes, `nes\|fds` |
| `int rl_need_fullpath(void)` | returns 1 when the core reads its games from their files. It may say otherwise for some kinds of file: `rl_content_needs_file` is the one to ask |
| `const char *rl_last_message(void)` | returns the last text the core asked to be shown since the last frame started, or as its game loaded, NULL for none. It is dropped as the next frame starts; what was said of a game that did not load, or that was taken out, stays until the next one loads |
| `int rl_ended(void)` | returns 1 once the core asked for its game to be ended, until the game is taken out |
| `void rl_set_log_level(int level)` | the least serious log line that is written: 0 debug, 1 information, 2 warnings (at first), 3 errors |
| `unsigned rl_env_count(void)` | returns how many different requests of the core the host noted, 128 at most |
| `unsigned rl_env_command(unsigned index)` | returns a request's number (`RETRO_ENVIRONMENT_*`) |
| `unsigned rl_env_calls(unsigned index)` | returns how many times the core made it |
| `int rl_env_result(unsigned index)` | returns how the host answered it the first time: 1 it offers what was asked, 2 it knows the request and does not offer it, 3 it does not know it |

- **A core may end its game**: the game is over, or it cannot go on.
  `rl_last_message` has what it said of that, if anything. No frame runs from
  then on; what is left is to read the save memory and take the game out.
- The log goes to the standard error, `[core warn] ...`, which Emscripten
  hands to the `printErr` of the factory's options.
- The noted requests say what a core wants that the host does not give. Past
  the last index the three return 0.

## Taking the game out

| Function | What it does |
|---|---|
| `void rl_unload_game(void)` | takes the game out: the core lets go of what it has on the card and of the game, and the host frees the game's bytes |
| `void rl_deinit(void)` | takes the game out, if one is loaded, and stops the core |

- Read the save memory first: with no game loaded there is none.
- The key events, the motion and the wheel steps nobody took are forgotten,
  and the pointer is let go of. Buttons, sticks and keys stay as they were
  set, and so do the folders, the options and the clock.
- Another game may be loaded in the same module. Some cores keep something of
  the one before, which the determinism test reports (`netplay.md`); a new
  module is a new machine.
- A module goes when the page keeps nothing of it. One with threads first
  needs its workers ended (through `module.PThread`); linked without
  `rl_threads.js`, its memory stays for as long as the page does.

## What the host answers a core

| A core asks for, or gives | The host |
|---|---|
| a picture format | takes 0RGB1555, XRGB8888 and RGB565, and declines any other. A core may repeat a picture |
| a context of the graphics card | OpenGL ES 3.0, on a canvas that was offered, asked for no later than as the game loads. No Vulkan, no Direct3D, no context shared with another thread |
| a turn, a size, a shape, a rate | takes them, as the game loads or while it runs. A size changed alone (`SET_GEOMETRY`) leaves the largest one as it was, unless it names a larger one |
| options | takes the original list (`SET_VARIABLES`), tells a core that asks that it knows no newer form, and declines the newer ones |
| input | gives a port's buttons as one mask, 8 ports, the devices above, takes a keyboard callback, and keeps the kinds of controller the core offers |
| whether output is wanted, what becomes of a frame, what a state is for | what the page said (`netplay.md`). Fast-forwarding: always no |
| the calendar clock | gives it once the page set a start time |
| the system, assets and save folders | gives those the page named. libretro's own file interface is declined |
| the game's facts, and bytes or file for each kind of file | answers both (`GET_GAME_INFO_EXT`, `SET_CONTENT_INFO_OVERRIDE`) |
| discs | takes the basic and the extended interface |
| messages, log lines, the end of the game | takes them |
| a memory map, extensions of its own | takes them (`debug.md`) |
| descriptions of its input and subsystems, starting with no game, a performance level, achievements, the quirks of its states, which options to show, a least audio latency | accepts them and does nothing with them |
| rumble, a camera, sensors, a microphone, a location, lights, performance counters, the user's name and language, a frame buffer of the frontend's, sound by callback or as floats, a network or a cable, states that stay inside the core, memory to run generated code from, and a few more | declines: the core runs without |
| anything else | declines, and notes it as unknown |

## The wrapper

`host/web/hosted-core.mjs` puts all this behind one object, so that a page
deals in bytes, numbers and typed arrays:

```js
const core = await HostedCore.create(createModule, {
  game: bytes,
  name: 'a.nes',
})
core.setInput(0, 1 << 8) // A
core.runFrame()
const { width, height, fresh } = core.picture
const rgba = core.pictureBytes() // valid until the next frame
const samples = core.takeAudio(2048)
core.unload()
```

`create` does the steps above in their order, with the folders `/rl/system`,
`/rl/save` and `/rl/game`. It also takes the system's `files`, the game's
`siblings`, `options`, a `clock`, a `gpuCanvas`, a `startDisc` and the
factory's `moduleOptions`, and it throws when the core refuses the game, with
the core's words, or does not take the disc to start on. What to know of it:

- a call that needs room in the module's memory throws when there is none:
  nothing is written over what is there;
- the sound goes through a queue of 65,536 samples, as floats, which drops
  the oldest when nobody takes them and counts them (`audioDropped`);
- with no `clock` given the core gets this computer's, running; `false`
  offers none;
- `loadState` also takes a state inside the container RetroArch writes around
  one;
- a game read from its file, and every sibling, is handed to the module
  without a copy, so the page does not use those arrays again.

## The tests

- `tests/probe.test.mjs` checks the host against the probe core
  (`tests/probe/`), a core with no console in it that keeps the answers it
  gets: output and phases, states, the clock, discs, options, turned
  pictures and their sizes, every kind of input, messages and the end of a
  game.
- `tests/gpu-host.test.mjs` does the same for drawing with the graphics card,
  on the probe linked with that support and a stand-in for the WebGL 2
  context: the picture on the canvas and read back, a target the card does not
  hold, the context lost and given back, a second game.
- `tests/hosted-core.test.mjs` exercises the wrapper on any linked core.
- `tests/headless.mjs` runs a game with no browser: two runs give the same
  pictures and samples, a loaded state saves back the same bytes and what
  follows it repeats, frames without output leave the same machine, the
  picture changes over the run, and no sample is dropped. It prints the
  core's requests and how each was answered.
- `tests/gl-library.test.mjs` and `tests/threads-library.test.mjs` check
  `rl_gl.js` and `rl_threads.js` with stand-ins for what Emscripten links
  beside them.

The README has the commands for the probe, and each test says at its top how
it is run.

## Not offered

There is no function for libretro's cheats or its subsystems, for another
device in a port, or for starting a core with no game: `rl_load_game` needs a
path.
