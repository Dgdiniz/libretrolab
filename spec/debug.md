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
| 2, code | read and write breakpoints, disassembly, an instruction log, the call stack | read and write in `retrolab.debug.break`, `retrolab.debug.disasm`; for the log and the call stack, families still to be written |

This draft defines steps 0 and 1, and the read and write breakpoints and
the disassembly of step 2.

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
   frontend calls `retro_run`, and the core runs as it always does.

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

## The tests

- `tests/debug-host.test.mjs` checks the host against the probe core
  (`tests/probe/`), which declares a memory map with a mirror and a hole and
  offers the three families for a processor of 16 instructions a frame: the
  map's mapping, the families found and refused, the frame boundary, the
  breakpoint rules, the budget, states in the middle of a frame.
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
  taken in the middle of a frame. It is meant to run with games that use
  interrupts, wait for them and use DMA, where an emulator's own loop is
  easiest to get wrong: `tests/roms/make_gba_debug_testrom.py` writes two
  such programs for the Game Boy Advance. It is the families' second
  consumer, after a frontend's debugger.

## Who implements it

- The host in this repository answers `retrolab.debug.memory` for every core
  that declares a memory map, and passes the other families to a frontend
  as plain functions (`host/src/rl_host.h`).
- mGBA, in the `retrolab` branch of our fork, offers `retrolab.debug.cpu`,
  `.exec`, `.break` (execute, read and write) and `.disasm` for Game Boy
  Advance games, and names the areas of its memory map.

## Not in this draft

The instruction log and the call stack (the rest of step 2);
and `retrolab.debug.console`, `.video`, `.audio` and `retrolab.capture`,
which are names kept for interfaces with no consumer yet.
