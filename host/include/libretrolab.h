/*
 * libretrolab.h: optional extensions to the libretro API.
 *
 * A core offers them through the door libretro keeps for extensions,
 * RETRO_ENVIRONMENT_SET_PROC_ADDRESS_CALLBACK: asked for
 * RETROLAB_GET_INTERFACE_SYMBOL, the core's get_proc_address returns a
 * function that hands out an interface by name and version. A core that
 * offers none is an ordinary libretro core in every frontend, and a frontend
 * that asks for none sees no difference.
 *
 * Every interface is a table that starts with its own size and version. A
 * version only grows, by fields added at its end; a change to a field that
 * exists is a new version. A frontend reads no field past the size the core
 * gave. Strings are UTF-8 and belong to the core; they stay valid while the
 * game is loaded. Memory a frontend passes in stays the frontend's.
 *
 * No function waits. The core never calls the frontend to stop: it returns,
 * and says why.
 *
 * The families here are drafts. One is declared stable once it has an
 * implementation and two consumers; until then it may change without a new
 * version number. spec/debug.md says what each function promises.
 *
 * SPDX-License-Identifier: MIT
 */
#ifndef LIBRETROLAB_H
#define LIBRETROLAB_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#ifndef RETRO_CALLCONV
#  if defined(__GNUC__) && defined(__i386__) && !defined(__x86_64__)
#    define RETRO_CALLCONV __attribute__((cdecl))
#  elif defined(_MSC_VER) && defined(_M_X86) && !defined(_M_X64)
#    define RETRO_CALLCONV __cdecl
#  else
#    define RETRO_CALLCONV
#  endif
#endif

/* The name a frontend gives the core's get_proc_address. What comes back is
 * a retrolab_get_interface_t, cast to retro_proc_address_t: cast it back
 * before calling it. */
#define RETROLAB_GET_INTERFACE_SYMBOL "retrolab_get_interface"

/* The interface `name` at `version`, or NULL when the core has none. Ask
 * after a game is loaded: what a core offers may depend on the game (one
 * core can run consoles with different processors). The table stays valid
 * until the game is unloaded. */
typedef const void *(RETRO_CALLCONV *retrolab_get_interface_t)(const char *name, uint32_t version);

/* The first two fields of every table. */
struct retrolab_interface_header
{
   uint32_t size;    /* the size of the table the core filled in, in bytes */
   uint32_t version; /* the version asked for */
};

/* ---- retrolab.debug.cpu ------------------------------------------------
 *
 * The processors, their registers, and memory as each processor's bus maps
 * it. The core describes its processors; a frontend builds its panels from
 * the description, with no table of its own for each processor.
 */
#define RETROLAB_DEBUG_CPU         "retrolab.debug.cpu"
#define RETROLAB_DEBUG_CPU_VERSION 1

/* What a processor allows. */
#define RETROLAB_CPU_STEPPABLE (1u << 0) /* retrolab.debug.exec runs one of its instructions */

struct retrolab_cpu_info
{
   const char *name;         /* for people: "ARM7TDMI" */
   const char *architecture; /* for programs, lower case: "arm7tdmi", "sm83" */
   uint32_t address_bits;    /* the width of its addresses */
   uint32_t flags;           /* RETROLAB_CPU_ */
};

/* What a register is for. */
#define RETROLAB_REGISTER_PC        (1u << 0) /* the program counter, read and written as the
                                               * address of the next instruction */
#define RETROLAB_REGISTER_SP        (1u << 1) /* the stack pointer */
#define RETROLAB_REGISTER_FLAGS     (1u << 2) /* holds the processor's flags */
#define RETROLAB_REGISTER_READ_ONLY (1u << 3) /* register_write refuses it */

struct retrolab_register_info
{
   const char *name;  /* "r0", "cpsr" */
   const char *group; /* where a panel shows it: "general", "status", "saved" */
   uint32_t bits;     /* its width */
   uint32_t flags;    /* RETROLAB_REGISTER_ */
};

/* A named part of a register: one flag, or a group of bits. */
struct retrolab_register_field
{
   const char *name; /* "N", "mode" */
   uint32_t low_bit;
   uint32_t bits;
};

struct retrolab_debug_cpu_v1
{
   uint32_t size;
   uint32_t version;

   uint32_t (RETRO_CALLCONV *cpu_count)(void);
   bool (RETRO_CALLCONV *cpu_info)(uint32_t cpu, struct retrolab_cpu_info *info);

   uint32_t (RETRO_CALLCONV *register_count)(uint32_t cpu);
   bool (RETRO_CALLCONV *register_info)(uint32_t cpu, uint32_t reg,
         struct retrolab_register_info *info);
   uint32_t (RETRO_CALLCONV *field_count)(uint32_t cpu, uint32_t reg);
   bool (RETRO_CALLCONV *field_info)(uint32_t cpu, uint32_t reg, uint32_t field,
         struct retrolab_register_field *info);

   /* false when the register holds no value now: a register that exists
    * only in some modes of the processor. Reading a register changes
    * nothing in the machine. */
   bool (RETRO_CALLCONV *register_read)(uint32_t cpu, uint32_t reg, uint64_t *value);
   bool (RETRO_CALLCONV *register_write)(uint32_t cpu, uint32_t reg, uint64_t value);

   /* The address of the instruction the processor runs next. It need not be
    * the program counter's value: a pipeline reads ahead. */
   bool (RETRO_CALLCONV *next_instruction)(uint32_t cpu, uint64_t *address);

   /* Memory as the processor's bus maps it, read with none of the effects a
    * read by the program has (no register of the hardware reacts), and
    * written the same way. Each returns the bytes it did. */
   size_t (RETRO_CALLCONV *bus_read)(uint32_t cpu, uint64_t address, void *buffer, size_t length);
   size_t (RETRO_CALLCONV *bus_write)(uint32_t cpu, uint64_t address, const void *buffer,
         size_t length);
};

/* ---- retrolab.debug.exec -----------------------------------------------
 *
 * Running in pieces smaller than a frame. retro_run keeps doing exactly one
 * frame; run does what a debugger asks and returns why it stopped. A frame
 * stopped in the middle is finished by run, never by retro_run: a frontend
 * calls retro_run only at a frame's boundary.
 */
#define RETROLAB_DEBUG_EXEC         "retrolab.debug.exec"
#define RETROLAB_DEBUG_EXEC_VERSION 1

/* What run is asked to do. */
#define RETROLAB_EXEC_RUN          1 /* until a breakpoint, the frame's end, or the budget */
#define RETROLAB_EXEC_STEP         2 /* one instruction of the processor named */
#define RETROLAB_EXEC_FINISH_FRAME 3 /* to the frame's end, with no breakpoint checked */

/* Why run returned. */
#define RETROLAB_EXEC_FRAME_END 1 /* the frame ended */
#define RETROLAB_EXEC_BREAK     2 /* a breakpoint fired */
#define RETROLAB_EXEC_STEPPED   3 /* the step is done, inside the frame */
#define RETROLAB_EXEC_BUDGET    4 /* the budget ran out, inside the frame */
#define RETROLAB_EXEC_ERROR     5 /* run could not do what was asked */

struct retrolab_exec_result
{
   uint32_t reason;     /* RETROLAB_EXEC_FRAME_END ... */
   uint32_t cpu;        /* the processor it stopped on */
   uint64_t address;    /* that processor's next instruction */
   uint64_t executed;   /* the instructions the call ran, on every processor */
   uint32_t breakpoint; /* for a breakpoint: its place in the list last set */
   uint32_t access;     /* for a breakpoint: RETROLAB_BREAK_EXECUTE, _READ or _WRITE */
   uint64_t accessed;   /* for a read or a write: the first address of the access */
};

/* What the core allows while a frame is stopped in the middle. */
#define RETROLAB_EXEC_STATE_MID_FRAME (1u << 0) /* a state can be saved and loaded */

struct retrolab_debug_exec_v1
{
   uint32_t size;
   uint32_t version;
   uint32_t flags; /* RETROLAB_EXEC_STATE_MID_FRAME */

   /* Runs as `mode` asks, `budget` instructions at most (0: no limit but the
    * frame's end), and says why it stopped. From a frame's boundary it begins
    * a frame as retro_run does, reading the input for it; when the frame ends
    * it hands out the picture and the sound as retro_run does and returns
    * RETROLAB_EXEC_FRAME_END, also for a step: a processor waiting for an
    * interrupt runs no instruction, and one step then passes the time until
    * it wakes, which can be the frame's end. An execute breakpoint fires
    * before its instruction runs; when the call before stopped before an
    * instruction, that instruction, if it is still the next, is not checked
    * again, so calling again goes past it. A read or a write breakpoint fires
    * after the access: the call returns once the instruction that made it is
    * done, or the event in which something else made it (a DMA); if that
    * event also ended the frame, the next call only ends it. Breakpoints are
    * checked in RETROLAB_EXEC_RUN only. Returns false when the mode or the
    * processor is not one the core knows. */
   bool (RETRO_CALLCONV *run)(uint32_t mode, uint32_t cpu, uint64_t budget,
         struct retrolab_exec_result *result);
};

/* ---- retrolab.debug.break ----------------------------------------------
 *
 * Breakpoints, as one list the frontend gives whole.
 */
#define RETROLAB_DEBUG_BREAK         "retrolab.debug.break"
#define RETROLAB_DEBUG_BREAK_VERSION 1

#define RETROLAB_BREAK_EXECUTE (1u << 0)
#define RETROLAB_BREAK_READ    (1u << 1)
#define RETROLAB_BREAK_WRITE   (1u << 2)

struct retrolab_breakpoint
{
   uint32_t cpu;
   uint32_t kinds; /* RETROLAB_BREAK_ */
   uint64_t first; /* the first address */
   uint64_t last;  /* the last address, itself included */
};

struct retrolab_debug_break_v1
{
   uint32_t size;
   uint32_t version;

   /* The kinds the core checks on a processor. A frontend offers no other. */
   uint32_t (RETRO_CALLCONV *kinds)(uint32_t cpu);

   /* Replaces the list. The core copies it. An empty list disarms: run then
    * checks nothing, and may run as fast as retro_run. Returns false, and
    * keeps the list it had, when an entry names a processor or a kind the
    * core does not check. */
   bool (RETRO_CALLCONV *set)(const struct retrolab_breakpoint *list, uint32_t count);
};

/* ---- retrolab.debug.disasm ---------------------------------------------
 *
 * The disassembly, as the core's own disassembler writes it.
 */
#define RETROLAB_DEBUG_DISASM         "retrolab.debug.disasm"
#define RETROLAB_DEBUG_DISASM_VERSION 1

struct retrolab_instruction
{
   uint64_t address;
   uint32_t size;    /* in bytes */
   const char *text; /* "mov r0, #0x4000000"; the core's, until the next call */
};

struct retrolab_debug_disasm_v1
{
   uint32_t size;
   uint32_t version;

   /* Up to `count` instructions of `cpu`, from `address` on, decoded as the
    * processor would decode them now (in the mode it is in), with the bytes
    * read with no effect on the machine. Returns how many it wrote to `out`:
    * fewer where the memory ends or holds no instruction. */
   uint32_t (RETRO_CALLCONV *disassemble)(uint32_t cpu, uint64_t address, uint32_t count,
         struct retrolab_instruction *out);
};

#ifdef __cplusplus
}
#endif

#endif
