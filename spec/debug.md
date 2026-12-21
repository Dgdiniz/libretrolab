# libretrolab: debugging a libretro core

Status: **draft**. A family is declared stable once it has an implementation
and two consumers; until then it may change without a new version number.
The C declarations are in [`host/include/libretrolab.h`](../host/include/libretrolab.h).

## What this is

libretro lets a frontend run a core one frame at a time and read four blocks
of memory. A debugger needs more: the processors' registers, memory as the
processor sees it, running less than a frame, and stopping at an address.
libretrolab adds that as optional extensions. A core that offers none is an
ordinary libretro core in every frontend; a frontend that asks for none sees
no difference.

Debugging comes in steps, each useful alone:

| Step | What the user gets | What the core offers |
|---|---|---|
| 0, memory | memory viewed, edited and searched; pause and frame advance | nothing: the frontend answers it from libretro's memory map |
| 1, processor | registers, single steps, breakpoints at an address | `retrolab.debug.cpu`, `retrolab.debug.exec`, `retrolab.debug.break` (execute) |
| 2, code | read and write breakpoints, disassembly, an instruction log, the call stack | read and write in `retrolab.debug.break`, `retrolab.debug.disasm`, `retrolab.debug.log`, `retrolab.debug.calls` |

This draft defines the three steps.

## The way in

A core gives its `get_proc_address` through
`RETRO_ENVIRONMENT_SET_PROC_ADDRESS_CALLBACK`, the door libretro keeps for
extensions. Asked for `"retrolab_get_interface"`, it returns a function

```c
const void *retrolab_get_interface(const char *name, uint32_t version);
```

cast to `retro_proc_address_t`; the frontend casts it back before calling it.
It returns the table of the interface `name` at `version`, or NULL.

- A frontend asks after a game is loaded: what a core offers may depend on
  the game (one core can run consoles with different processors). A table
  stays valid until the game is unloaded.
- Every table starts with two `uint32_t`: its size, as the core filled it in,
  and its version. A version only grows, by fields added at its end; a change
  to a field that exists is a new version. A frontend reads no field past the
  size, and refuses a table whose version is not the one it asked for or
  whose size is smaller than that version's fields.
- Strings are UTF-8, belong to the core, and stay valid while the game is
  loaded. Memory a frontend passes in stays the frontend's; a table copies
  what it keeps.
- No function waits. The core never calls the frontend to stop: it returns,
  and says why.

## `retrolab.debug.memory`: answered by the frontend

Step 0 needs nothing of the core. The frontend lists the regions of the
memory map the core declared (`RETRO_ENVIRONMENT_SET_MEMORY_MAPS`): each
descriptor with memory behind it, in the core's order, named by its address
space or, with none, by the kind its flags say (`VRAM`, `SRAM`, `RAM`, `ROM`,
else `MEM`). A region is the run of addresses its descriptor claims one after
another from its start (with `select`, up to the lowest bit `select` names,
and no more than `len`), so every byte of it is one the descriptor maps. It
is read and written by offset; a region the map marks constant is not
written. Memory is also read by the console's address, each byte from the
first descriptor that claims it, by the mapping the libretro header defines
(`select`, `disconnect`, `len`); a descriptor with no memory claims its
addresses too, as a hole, before the descriptors that follow it. A byte no
descriptor maps reads as 0, and the frontend says how many were mapped.

A core that declared no map gets the blocks of `retro_get_memory_data`
instead (system RAM, save RAM, video RAM, the clock), with no console
address.

What it is not: the processor's bus. The registers of the hardware are not
in a map, and neither is which bank a cartridge has switched in. A frontend
says so where it shows the memory. The bus comes with step 1.

## `retrolab.debug.cpu`, version 1

The processors describe themselves; a frontend builds its panels from the
description, with no table of its own for each processor.

- `cpu_count`, `cpu_info`: a name for people (`ARM7TDMI`), an architecture for
  programs, in lower case (`arm7tdmi`), the width of its addresses, and
  whether `retrolab.debug.exec` steps it.
- `register_count`, `register_info`: a name, a group a panel can show it in
  (`general`, `status`, `saved`), a width in bits, and what it is for: the
  program counter as the processor holds it, the stack pointer, a register
  that holds flags, one that `register_write` refuses.
- `field_count`, `field_info`: the named parts of a register, one flag or a
  group of bits (`N` at bit 31; `mode`, bits 0 to 4).
- `register_read`, `register_write`: a value of up to 64 bits. A read returns
  false when the register holds no value now, as a saved status register
  outside the mode it belongs to. Reading a register changes nothing in the
  machine (an emulator whose own register read tests the interrupts when it
  reads the status register must not be read that way). The program counter
  is read and written as the address of the next instruction, so writing
  back the value read moves nothing.
- `next_instruction`: the address of the instruction the processor runs
  next. It need not be the program counter's value: a pipeline reads ahead.
- `bus_read`, `bus_write`: memory as the processor's bus maps it, with none of
  the effects a program's access has (no register of the hardware reacts).
  Each returns the bytes it did.

## `retrolab.debug.exec`, version 1

Running in pieces smaller than a frame.

`retro_run` keeps doing exactly one frame. The interface has a function of its
own:

```c
bool run(uint32_t mode, uint32_t cpu, uint64_t budget, struct retrolab_exec_result *result);
```

`mode` is one of

| Mode | Runs |
|---|---|
| `RETROLAB_EXEC_RUN` | until a breakpoint, the frame's end, or the budget |
| `RETROLAB_EXEC_STEP` | one instruction of the processor named |
| `RETROLAB_EXEC_FINISH_FRAME` | to the frame's end, with no breakpoint checked |

and `result.reason` says why it returned:

| Reason | Means |
|---|---|
| `RETROLAB_EXEC_FRAME_END` | the frame ended: its picture and sound were handed out as `retro_run` hands them |
| `RETROLAB_EXEC_BREAK` | a breakpoint fired: `breakpoint` is its place in the list, `access` its kind, `accessed` the address for a read or a write |
| `RETROLAB_EXEC_STEPPED` | the step is done, inside the frame |
| `RETROLAB_EXEC_BUDGET` | `budget` instructions ran, inside the frame |
| `RETROLAB_EXEC_ERROR` | the call could not do what was asked |

with the processor it stopped on, that processor's next instruction, and how
many instructions the call ran. `budget` 0 is no limit but the frame's end:
every call returns at the frame's end at the latest. `run` returns false for a
mode or a processor the core does not know, and changes nothing then.

The rules:

1. **A frame starts and ends as `retro_run` starts and ends it.** Called at a
   frame's boundary, `run` begins a frame as `retro_run` does: the input for
   the frame is read then (a frontend latches it before the call), and the
   frame keeps it until it ends, however many calls that takes. When the
   frame ends, `run` hands out its picture and sound as `retro_run` does.
2. **The frame ends where `retro_run` ends it.** Running a frame in pieces
   leaves the same machine, at its end, as `retro_run` leaves; a frame that
   was stopped and resumed leaves the same machine as one that was not. Where
   a core's frame call stops between groups of events, `run` stops there
   too, not at a count of instructions.
3. **`retro_run` is called only at a frame's boundary.** A frame stopped in
   the middle is finished by `run`, with `RETROLAB_EXEC_FINISH_FRAME`; the
   frontend guarantees it, so a core need not handle `retro_run` in the
   middle of a frame.
4. **A step is one instruction, or the frame's end.** A processor waiting for
   an interrupt runs no instruction: a step then passes the time until it
   wakes and runs the first instruction it runs, or reaches the frame's end,
   which is reported as `RETROLAB_EXEC_FRAME_END`, with 0 or 1 instructions
   run.
5. **An execute breakpoint fires before its instruction runs.** When the
   call before stopped before an instruction, that instruction, if it is
   still the next, is not checked again, so calling again goes past it; an
   instruction the program counter was moved to is checked as any other.
   **A read or a write breakpoint fires after the access**: the call returns
   once the instruction that made it is done, or the event in which
   something other than the processor made it (a DMA), and `accessed` is the
   first address of the access. When that event also ended the frame, the
   next call only ends it. Breakpoints are checked in `RETROLAB_EXEC_RUN`
   only.
6. **States in the middle of a frame are the core's to allow.** A core that
   can save and load a state while a frame is stopped sets
   `RETROLAB_EXEC_STATE_MID_FRAME`; for one that cannot, the frontend
   refuses states until the frame is finished. A state loaded puts the
   machine where the state was taken and ends the stop: the next frame starts
   there, as a frame does after any load, so a core that allows such states
   accepts `retro_run`, and `run`, from one.
7. **Nothing armed costs nothing.** With no breakpoint and no step, a
   frontend calls `retro_run`, and the core runs as it always does. An
   instruction log or a call stack (below) costs only while it is armed.

## `retrolab.debug.break`, version 1

Breakpoints are one list the frontend gives whole:

```c
struct retrolab_breakpoint { uint32_t cpu; uint32_t kinds; uint64_t first; uint64_t last; };
```

`kinds` is any of `RETROLAB_BREAK_EXECUTE`, `_READ` and `_WRITE`; `first` to
`last`, both included, the addresses. `kinds(cpu)` says which kinds the core
checks on a processor; a frontend offers no other. `set(list, count)`
replaces the list, which the core copies; it refuses, keeping the list it
had, an entry naming a processor or a kind it does not check. An empty list
disarms.

## `retrolab.debug.disasm`, version 1

The disassembly, as the core's own disassembler writes it: adding debugging
to a core touches one repository, and the frontend needs no disassembler of
its own for each processor.

```c
struct retrolab_instruction { uint64_t address; uint32_t size; const char *text; };

uint32_t disassemble(uint32_t cpu, uint64_t address, uint32_t count, struct retrolab_instruction *out);
```

Up to `count` instructions of a processor, from `address` on, decoded as the
processor would decode them now (in the mode it is in: ARM or Thumb, for
instance), with their bytes read with no effect on the machine. It returns
how many it wrote, fewer where the memory ends or holds no instruction. A
text belongs to the core until the next call. Reading the disassembly
changes nothing in the machine.

## `retrolab.debug.log`, version 1

The instruction log: the instructions a processor ran, in the order it ran
them, which the core keeps while a frontend asks. A trace is the log read
out as the game runs, and the last instructions before a stop are the log
read there.

```c
struct retrolab_logged_instruction { uint64_t address; uint32_t size; uint32_t mode; uint8_t bytes[16]; };

uint32_t capacity(uint32_t cpu);
bool arm(uint32_t cpu, uint32_t entries);
uint32_t read(uint32_t cpu, struct retrolab_logged_instruction *out, uint32_t count, uint64_t *lost);
uint32_t decode(uint32_t cpu, const struct retrolab_logged_instruction *in, uint32_t count, struct retrolab_instruction *out);
```

An instruction of the log holds what a line of the disassembly needs, as it
was when the processor ran it:

- `address`: where it was: the processor's next instruction before it ran,
  as `next_instruction` gives it and an execute breakpoint names it;
- `size` and `bytes`: its length, and its bytes as the processor read them,
  in memory order (a longer instruction keeps its first 16; the rest of the
  field is 0). They are the bytes that ran even where the memory holds
  others now: code a game copies to its RAM, or writes over;
- `mode`: how the processor decoded them, in numbers the core gives its
  processor's states (the ARM7TDMI: 0 in ARM state, 1 in Thumb state). A
  frontend keeps it and hands it back to `decode`.

The registers are not in it. With them an entry is several times the size,
for every instruction a processor runs (an ARM7TDMI runs millions a
second); a debugger reads the registers where it stops, and steps there.

`decode` gives each logged instruction its line: its address, its size,
and its text as `retrolab.debug.disasm` writes an instruction of those
bytes in that mode, decoded from the entry and not from memory, so a
frontend can keep the entries of a trace and write their text only when it
writes the file. A text belongs to the core until the next call. It returns
how many lines it wrote, from the first: fewer when the core decodes no
more in one call (a frontend calls again from where it stopped), and it
stops before an entry that holds no instruction of the core's. Where the
disassembly reads one instruction from two the processor runs one after
the other (a Thumb long branch, `bl`), the log has the two, each as it ran;
a core may write each half as the whole instruction when the other half is
beside it in the same call, and so a frontend that decodes a log in pieces
lets the pieces overlap by an instruction.

The rules:

1. **One log per processor, started empty.** `capacity(cpu)` is the most
   instructions the core keeps of a processor: 0 for one it does not log.
   `arm(cpu, entries)` starts a log of the last `entries`, empty, in the
   place of any the processor had; 0 stops it and drops what it held. It
   refuses, changing nothing, a processor the core does not log or more
   entries than it keeps.
2. **Every instruction, whichever call runs it.** While a log runs, each
   instruction the processor runs goes in it once, in order: a frame
   `retro_run` runs is logged as a frame `run` runs, and a call of `run`
   adds the instructions it says it ran (`executed`). An instruction an
   execute breakpoint stopped before has not run, and is not in the log; one
   that made the read or the write a breakpoint stopped after has, and is.
3. **Read, and so emptied.** A log that holds `entries` instructions lets
   the oldest go for each new one. `read` copies the oldest it holds into
   the frontend's array, in order, at most `count`, and lets them go: reading
   is how a log is emptied. `lost` says how many instructions the log let go
   unread since the call before: they ran before the first one copied. A
   frontend that reads between frames, or between calls of `run` with a
   budget, loses none while the log holds that many.
4. **No part of the machine.** A log changes nothing in the machine: frames
   run with one armed leave the machine frames run without it leave. A
   state holds none of it, and a state loaded, or a reset, leaves the log
   as it was, with what ran before still to be read.
5. **Nothing armed costs nothing.** A core pays for a log while it runs, and
   not otherwise.

## `retrolab.debug.calls`, version 1

The call stack: the calls a processor is in now, innermost first, which the
core follows as the processor makes them and returns from them, while a
frontend asks.

```c
struct retrolab_call_frame { uint64_t call; uint64_t target; uint64_t return_address; uint64_t stack; uint32_t kind; };

bool follow(uint32_t cpu, bool on);
uint32_t frames(uint32_t cpu, struct retrolab_call_frame *out, uint32_t count);
```

A frame is one call:

- `call`: where it was made: the instruction that made it, and of a call
  made by two instructions the processor runs one after the other (a Thumb
  long branch), the first;
- `target`: where it went: the first instruction of the code called;
- `return_address`: where the processor goes on when it returns;
- `stack`: the stack pointer the code called starts with (the one the
  call left, after an instruction that pushes or pops as it calls);
- `kind`: `RETROLAB_FRAME_CALL` for a call an instruction made, or
  `RETROLAB_FRAME_INTERRUPT` for an interrupt or another exception the
  processor took, whose handler runs as if called: `call` is then the
  instruction it came before (an interrupt of the hardware's) or the one
  that raised it (a software interrupt), `return_address` where the handler
  returns to, `target` the vector, and `stack` the stack pointer of the code
  it interrupted, in that code's mode.

`frames(cpu, out, count)` writes them, innermost first, up to `count`, and
returns how many there are.

How the core knows: it follows the processor's instructions while
`follow(cpu, true)` holds, and not before. A frame begins when the
processor calls code, moving elsewhere with the address to come back to
left where it keeps it (an ARM's `bl`, or a jump after the link register
was set to the instruction past it), or takes an exception. It ends when
the processor comes back to the frame's return address, by whatever
instruction (`bx lr`, `pop {pc}`, a load of the program counter), with the
stack pointer of the frame's mode back where the code called started or
above (a stack that grows down): a branch that lands on the return address
of its own call, inside a recursion, leaves the stack lower, and is no
return. The frames inside it end with it. A core may end a frame sooner
where the program can no longer return through it, the stack pointer of
the frame's mode being where the code called started or above: the
ARM7TDMI's ends one whose stack the program released (the stack pointer
passed above), and the innermost when an instruction sets the program
counter from the link register (`bx lr`, `mov pc, lr`, `add pc, lr, #8`)
with the stack pointer where the code called started, wherever it lands (a
function that changed its return address, to return past the call). A
frame nothing ends (a task switch to another stack) stays until one
outside it ends.

What it gives:

- **Before following starts, nothing**: `frames` returns 0, and following
  costs nothing until then.
- **Started, no frame.** The calls the processor is in at that moment are
  not known, and their returns end no frame: the list holds the calls made
  since. A frontend that wants every frame starts following before the game
  does. Starting a following that runs leaves it as it is; stopping drops
  the frames.
- **After a state is loaded, or a reset, no frame**: the frames were of the
  machine there before. Following goes on.
- **At most so many.** A core keeps a bounded number of frames; a call past
  them drops the outermost, and the list again starts inside the stack.
  The host keeps the 256 innermost, and says how many there are.

Following changes nothing in the machine, and a state holds none of it.

## The tests

- `tests/debug-host.test.mjs` checks the host against the probe core
  (`tests/probe/`), which declares a memory map with a mirror and a hole and
  offers the families for a processor of 16 instructions a frame, with a
  program that calls: the map's mapping, the families found and refused,
  the frame boundary, the breakpoint rules, the budget, states in the
  middle of a frame, the log read in pieces, full and armed again, its
  lines, and the frames of the calls and returns step by step.
- `tests/debug-core.test.mjs` is what a core that offers the families has to
  pass, with any game: the processors' description, registers, the bus and
  the disassembly read with no effect anywhere, the program counter as the
  next instruction, a byte written through the bus read back through the
  map, frames run one instruction at a time and through the run with nothing
  armed against frames run whole, compared at every frame, a
  frame stopped and finished against one run whole, a breakpoint that stops
  before its instruction after the instructions single steps run, a write
  breakpoint on a byte the game changes and a read breakpoint over its RAM,
  read and write breakpoints that never fire leaving the machine as whole
  frames do, a write made outside the processor (named by `RL_WATCH`), the
  disassembly following the instructions in memory, the budget, a state
  taken in the middle of a frame; the log against execute breakpoints
  everywhere and against single steps, with the bytes the bus reads and the
  lines the disassembly writes, a full log and what it let go, a state
  loaded and the same frames logged again; frames run with a log armed or
  the calls followed against frames run whole, at every frame; the call
  stack step by step, each frame begun where the processor went and ended
  where it returns or where its stack was left, after a load and a reset,
  and at functions the game calls (named by `RL_CALL`). It is meant to run
  with games that use interrupts, wait for them, use DMA and make calls,
  where an emulator's own loop is easiest to get wrong:
  `tests/roms/make_gba_debug_testrom.py` writes two such programs for the
  Game Boy Advance. It is the families' second consumer, after a frontend's
  debugger.

## Who implements it

- The host in this repository answers `retrolab.debug.memory` for every core
  that declares a memory map, and passes the other families to a frontend
  as plain functions (`host/src/rl_host.h`).
- mGBA, in the `retrolab` branch of our fork, offers `retrolab.debug.cpu`,
  `.exec`, `.break` (execute, read and write), `.disasm`, `.log` and `.calls`
  for Game Boy Advance games, and names the areas of its memory map.

## Not in this draft

`retrolab.debug.console`, `.video`, `.audio` and `retrolab.capture`, which
are names kept for interfaces with no consumer yet.
