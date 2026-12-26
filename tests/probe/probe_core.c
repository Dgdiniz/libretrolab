/*
 * A libretro core with no console in it, for testing a frontend.
 *
 * It asks its frontend what a real core asks (whether the picture and the
 * sound are wanted, what becomes of the frame, what kind of state is being
 * taken, what time it is) and keeps the answers where a test reads them: the
 * block retro_get_memory_data(RETRO_MEMORY_SYSTEM_RAM) returns, a row of
 * little-endian 32-bit values in the order of enum answer below, followed by
 * the 64 bytes of the time zone's name.
 *
 * Its machine is a frame counter, a shift register the buttons of two ports
 * move, and a clock that starts at the time the frontend gives and advances
 * by emulated time. It holds three discs, which the frontend may swap and
 * name the first of. The picture and the samples are functions of the
 * machine, so two instances in the same state show and play the same. A
 * game whose fifth byte is 'R' asks the frontend to show the picture turned
 * by its sixth byte's quarter turns, counter-clockwise, as a vertical
 * arcade game does. It declares one option, which it reads as it starts, as
 * a core that seeds its machine from an option does. It reads the keyboard,
 * the mouse and the analog sticks each frame, and takes key events through a
 * keyboard callback, without letting them move its machine.
 *
 * For a debugger it declares a memory map (64 bytes of RAM at 0x2000 and
 * mirrored over 0x4000-0x7fff, 16 bytes of ROM at 0, a hole at 0x1000 that a
 * later descriptor also covers, and 32-byte windows into a table that
 * `select` makes repeat every 64 bytes from 0x8020), and offers
 * the retrolab.debug families of libretrolab.h for a processor of its own: a
 * frame is 16 instructions of two bytes, at 0x100, 0x102 ... 0x11e, which its
 * bus reads there, each adding its number plus one to an accumulator ("add
 * acc, #1" ...); the last one does the frame's work. retro_run
 * runs the 16 at once. A game whose fifth byte is 'C' runs a program that
 * calls: the instruction at 0x102 calls 0x110, which calls 0x118, and each
 * returns, the 16 still running once each in a frame. It logs up to 64 of
 * the instructions it runs, and follows its calls. A game whose fifth byte
 * is 'L' offers its breakpoint table with another version than the one asked
 * for, as a core that lies about it would.
 *
 * A game whose fifth byte is 'E' shows a message and asks to be ended: on
 * the frame its sixth byte numbers, or, with 0 there, as it loads, after the
 * core has everything ready to say yes to it. One whose fifth byte is 'S'
 * only shows the message.
 *
 * What else the fifth byte asks for: 'N' is refused without a word. 'F' names
 * no format for its pictures. 'Z' changes its size on its second frame, to
 * half, and names no largest one. 'Q' makes, with no pointer, the requests a
 * frontend must take so. 'D' is about discs, a bit each in the sixth byte: 1
 * the tray is open as the game starts, 2 the game starts on its first disc
 * whatever it was told, 4 the drive refuses the second disc. 'G' draws with
 * the graphics card: it asks for OpenGL ES 3.0 and presents what is in the
 * frontend's target; with a sixth byte, its largest picture is that many
 * times 1024 pixels wide.
 *
 * SPDX-License-Identifier: MIT
 */
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "libretro.h"
#include "libretrolab.h"

/* What libretro-common's retro_timers.h declares on Emscripten. */
void retro_sleep(unsigned msec);

#define WIDTH 64
#define HEIGHT 48
#define FRAMES_PER_SECOND 60
#define SAMPLE_RATE 48000
#define SAMPLES_PER_FRAME (SAMPLE_RATE / FRAMES_PER_SECOND)
#define STATE_SLACK 64

enum answer {
   ANSWER_MAGIC = 0,           /* 0x42504c52, "RLPB" in memory */
   ANSWER_AV_KNOWN,            /* the frontend answered GET_AUDIO_VIDEO_ENABLE */
   ANSWER_AV,                  /* its answer, for the last frame */
   ANSWER_PHASE_KNOWN,         /* the frontend answered GET_EXECUTION_PHASE */
   ANSWER_PHASE,               /* its answer, for the last frame */
   ANSWER_CONTEXT_KNOWN,       /* the frontend answered GET_SAVESTATE_CONTEXT */
   ANSWER_CONTEXT,             /* its answer, at the last state taken or loaded */
   ANSWER_CLOCK_OFFERED,       /* the frontend offered a calendar clock */
   ANSWER_START_OK,
   ANSWER_START_SEC_LOW,
   ANSWER_START_SEC_HIGH,
   ANSWER_START_NSEC,
   ANSWER_START_UTC_OFFSET,
   ANSWER_NOW_OK,              /* the current time was given, at the last frame */
   ANSWER_NOW_SEC_LOW,
   ANSWER_NOW_SEC_HIGH,
   ANSWER_ZONE_OK,
   ANSWER_ZONE_STANDARD_OFFSET,
   ANSWER_LIFETIME_ACCEPTED,   /* the frontend took the managed-state callbacks */
   ANSWER_PICTURES,            /* pictures handed to the frontend */
   ANSWER_SAMPLE_BATCHES,      /* batches of samples handed to the frontend */
   ANSWER_BITMASKS,            /* the frontend gives the buttons as one mask */
   ANSWER_DISC_INTERFACE,      /* the disc interface version offered, plus one; 0 for none */
   ANSWER_DISC_INITIAL,        /* the disc to start on, plus one, as told before the load */
   ANSWER_DISC_TRAY_MOVES,     /* times the tray was opened or closed */
   ANSWER_ROTATION,            /* the quarter turns asked for and taken, plus one; 0 for none */
   ANSWER_OPTION_AT_START,     /* rl_probe_start as read in retro_init: 1 off, 2 on, 0 unread */
   ANSWER_INPUT_DEVICES,       /* the devices the frontend said it has, as bits; 0 if it declined */
   ANSWER_KEYBOARD_CALLBACK,   /* the frontend took the keyboard callback */
   ANSWER_KEY_A,               /* RETROK_a held, at the last frame */
   ANSWER_KEY_EVENTS,          /* key events the callback was given */
   ANSWER_LAST_KEY,            /* the last event's keycode, plus 0x10000 when pressed */
   ANSWER_LAST_CHARACTER,      /* the last event's character */
   ANSWER_LAST_MODIFIERS,      /* the last event's modifiers */
   ANSWER_KEY_EVENT_FRAME,     /* frames run when the last event came */
   ANSWER_MOUSE_X,             /* port 0's mouse motion at the last frame, signed */
   ANSWER_MOUSE_Y,
   ANSWER_MOUSE_BUTTONS,       /* 1 left, 2 right, 4 middle, 8 fourth, 16 fifth */
   ANSWER_MOUSE_WHEEL,         /* 1 up, 2 down, 4 right, 8 left */
   ANSWER_MOUSE_PORT_1_X,      /* port 1's mouse motion, which no mouse is on */
   ANSWER_ANALOG_LEFT_X,       /* port 0's left stick, x, signed */
   ANSWER_ANALOG_RIGHT_Y,      /* port 1's right stick, y, signed */
   ANSWER_ANALOG_BUTTON_A,     /* port 0's A through the analog buttons */
   ANSWER_POINTER_X,           /* port 0's pointer at the last frame, signed */
   ANSWER_POINTER_Y,
   ANSWER_POINTER_PRESSED,     /* 1 pressed, 2 a second finger, 4 port 1's, which no pointer is on */
   ANSWER_POINTER_TOUCHES,     /* fingers on the picture */
   ANSWER_POINTER_OUTSIDE,     /* the pointer is off the picture */
   ANSWER_END_TAKEN,           /* the frontend took the request to end the game */
   ANSWER_NO_POINTER,          /* the requests made with none that were taken, a bit each */
   ANSWER_CARD_TAKEN,          /* the frontend gives a context of the graphics card */
   ANSWER_CONTEXT_RESETS,      /* times the core was told its context is there */
   ANSWER_CONTEXT_DESTROYS,    /* times it was told the context goes */
   ANSWER_PORT_DEVICES,        /* what is plugged into ports 0 to 2, plus one each; 0 for never told */
   ANSWER_PORT_DEVICE_1,
   ANSWER_PORT_DEVICE_2,
   ANSWER_COUNT
};

static struct {
   uint32_t value[ANSWER_COUNT];
   char zone_name[64];
} answers;

/* Everything that decides what the next frame is. */
static struct {
   uint32_t frame;
   uint32_t shift;
   uint32_t clock_low;   /* seconds, local time */
   uint32_t clock_high;
   uint32_t clock_frames; /* frames since the clock last gained a second */
} machine;

static retro_environment_t environment;
static retro_video_refresh_t video;
static retro_audio_sample_batch_t audio_batch;
static retro_input_poll_t input_poll;
static retro_input_state_t input_state;

static struct retro_calendar_time_interface calendar;

#define DISCS 3
static struct {
   unsigned index;
   bool ejected;
   bool initial_told;
   unsigned initial;
   bool second_refused;
} disc;

static bool RETRO_CALLCONV disc_set_eject(bool ejected)
{
   if (ejected != disc.ejected)
      answers.value[ANSWER_DISC_TRAY_MOVES]++;
   disc.ejected = ejected;
   return true;
}
static bool RETRO_CALLCONV disc_get_eject(void) { return disc.ejected; }
static unsigned RETRO_CALLCONV disc_get_index(void) { return disc.index; }
static bool RETRO_CALLCONV disc_set_index(unsigned index)
{
   /* A real drive takes a disc only with its tray open. */
   if (!disc.ejected || index >= DISCS || (disc.second_refused && index == 1))
      return false;
   disc.index = index;
   return true;
}
static unsigned RETRO_CALLCONV disc_count(void) { return DISCS; }
static bool RETRO_CALLCONV disc_replace(unsigned index, const struct retro_game_info *info)
{
   (void)info;
   return index < DISCS;
}
static bool RETRO_CALLCONV disc_add(void) { return false; }
static bool RETRO_CALLCONV disc_set_initial(unsigned index, const char *path)
{
   if (index >= DISCS || !path)
      return false;
   disc.initial_told = true;
   disc.initial = index;
   answers.value[ANSWER_DISC_INITIAL] = index + 1;
   return true;
}
static bool RETRO_CALLCONV disc_path(unsigned index, char *path, size_t length) { return false; }
static bool RETRO_CALLCONV disc_label(unsigned index, char *label, size_t length) { return false; }

/* Drawing with the graphics card. */
static bool draws_with_card;
static unsigned card_width;
static void RETRO_CALLCONV on_context_reset(void) { answers.value[ANSWER_CONTEXT_RESETS]++; }
static void RETRO_CALLCONV on_context_destroy(void) { answers.value[ANSWER_CONTEXT_DESTROYS]++; }

/* A size that changes while the game runs. */
static bool changes_size;

/* The debugger's view. */
#define PROBE_STEPS 16
#define PROBE_CODE 0x100
#define PROBE_RAM 0x2000
#define PROBE_MAX_BREAKPOINTS 32

static uint8_t probe_ram[64];
static const uint8_t probe_rom[16] = { 'P', 'R', 'O', 'B', 'E', 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 };
static uint8_t probe_table[64];
static struct retro_memory_descriptor probe_map[] = {
   { RETRO_MEMDESC_SYSTEM_RAM, probe_ram, 0, PROBE_RAM, 0, 0, sizeof(probe_ram), "WRAM" },
   { RETRO_MEMDESC_CONST, (void *)probe_rom, 0, 0, 0, 0, sizeof(probe_rom), NULL },
   { 0, NULL, 0, 0x1000, 0, 0, 0x100, NULL },
   /* 0x4000-0x7fff: the bits 8 to 13 are not wired, and the rest folds
    * into the 64 bytes. */
   { RETRO_MEMDESC_SYSTEM_RAM, probe_ram, 0, 0x4000, 0xffffc000u, 0x3f00, sizeof(probe_ram), "MIR" },
   /* 0x1000-0x1fff, behind the hole: its first 0x100 bytes are the
    * hole's. */
   { RETRO_MEMDESC_SYSTEM_RAM, probe_ram, 0, 0x1000, 0xfffff000u, 0, sizeof(probe_ram), "LATE" },
   /* Bit 5 set, in 0x8000-0x8fff: 32 bytes at 0x8020, at 0x8060 ... The
    * table's second half, from an offset, with more length than one window:
    * the length folds the windows into each other. */
   { 0, probe_table, 32, 0x8020, 0xfffff020u, 0, 64, "TAB" },
};

static struct {
   unsigned step;       /* the next instruction's number within the frame */
   bool mid_frame;
   bool at_breakpoint;  /* the call before stopped before an instruction */
   uint32_t stopped_at; /* which one */
   uint32_t acc;
   uint8_t flags;       /* bit 0: acc is zero; bit 1: the last add carried */
   uint16_t sp;         /* a call moves it down two bytes, a return up */
   struct retrolab_breakpoint breakpoints[PROBE_MAX_BREAKPOINTS];
   uint32_t breakpoint_count;
   bool lies;
   bool calling;        /* the game runs the program that calls */
} cpu;

/* The code: two bytes at each of 0x100 ... 0x11e. "A0 n" adds n to the
 * accumulator; in the program that calls, "C0 t" calls 0x100 + t and
 * "C1 00" returns. */
#define PROBE_STACK_TOP (PROBE_RAM + 64)
static uint8_t probe_code[2 * PROBE_STEPS];

/* The order the program that calls runs its instructions in: main, from
 * 0x100, calls g at 0x110, which calls h at 0x118; h returns to g at 0x114,
 * g to main at 0x104, and main ends the frame at 0x10e. */
static const uint16_t probe_calling_path[PROBE_STEPS] = {
   0x100, 0x102, 0x110, 0x112, 0x118, 0x11a, 0x11c, 0x11e,
   0x114, 0x116, 0x104, 0x106, 0x108, 0x10a, 0x10c, 0x10e,
};

/* The log a frontend armed, and the calls it follows. */
#define PROBE_LOG_CAPACITY 64
#define PROBE_DECODED_A_CALL 16
#define PROBE_MAX_FRAMES 8
static struct {
   struct retrolab_logged_instruction entries[PROBE_LOG_CAPACITY];
   uint32_t capacity; /* 0: no log */
   uint32_t first;
   uint32_t count;
   uint64_t lost;
} probe_log;
static struct {
   bool following;
   struct retrolab_call_frame frames[PROBE_MAX_FRAMES]; /* the outermost first */
   uint32_t depth;
} probe_calls;

static uint32_t picture[WIDTH * HEIGHT];
static int16_t samples[SAMPLES_PER_FRAME * 2];
static uint32_t seed;

/* The frame the game shows its message on, 0 being as it loads, and whether
 * it then asks to be ended. */
#define NEVER_SPEAKS UINT32_MAX
static uint32_t speaks_on = NEVER_SPEAKS;
static bool ends_there;

static void speak(void)
{
   struct retro_message message = { "this game cannot go on", 60 };
   environment(RETRO_ENVIRONMENT_SET_MESSAGE, &message);
   if (ends_there)
      answers.value[ANSWER_END_TAKEN] = environment(RETRO_ENVIRONMENT_SHUTDOWN, NULL) ? 1 : 0;
}

static void on_release(const void *data, size_t size)
{
   (void)data;
   (void)size;
}

static void start_machine(void)
{
   machine.frame = 0;
   machine.shift = seed ? seed : 0x2545f491u;
   machine.clock_frames = 0;
}

static void frame_begin(void);
static bool step_one(void);

/* -- retrolab.debug.cpu -- */

static const struct retrolab_register_info probe_registers[] = {
   { "pc", "general", 16, RETROLAB_REGISTER_PC },
   { "acc", "general", 32, 0 },
   { "flags", "status", 8, RETROLAB_REGISTER_FLAGS },
   /* Holds no value, as a register that exists only in some modes. */
   { "shadow", "saved", 32, RETROLAB_REGISTER_READ_ONLY },
   { "sp", "general", 16, RETROLAB_REGISTER_SP },
};

static const struct retrolab_register_field probe_flags[] = {
   { "Z", 0, 1 },
   { "C", 1, 1 },
};

/* The address of the frame's instruction number `step`. */
static uint32_t address_of(unsigned step)
{
   return cpu.calling ? probe_calling_path[step] : PROBE_CODE + 2u * step;
}

static uint32_t next_address(void)
{
   return address_of(cpu.step);
}

static uint32_t RETRO_CALLCONV dbg_cpu_count(void) { return 1; }

static bool RETRO_CALLCONV dbg_cpu_info(uint32_t n, struct retrolab_cpu_info *info)
{
   if (n != 0)
      return false;
   info->name = "Probe";
   info->architecture = "probe";
   info->address_bits = 16;
   info->flags = RETROLAB_CPU_STEPPABLE;
   return true;
}

static uint32_t RETRO_CALLCONV dbg_register_count(uint32_t n)
{
   return n == 0 ? (uint32_t)(sizeof(probe_registers) / sizeof(probe_registers[0])) : 0;
}

static bool RETRO_CALLCONV dbg_register_info(uint32_t n, uint32_t reg, struct retrolab_register_info *info)
{
   if (reg >= dbg_register_count(n))
      return false;
   *info = probe_registers[reg];
   return true;
}

static uint32_t RETRO_CALLCONV dbg_field_count(uint32_t n, uint32_t reg)
{
   return n == 0 && reg == 2 ? (uint32_t)(sizeof(probe_flags) / sizeof(probe_flags[0])) : 0;
}

static bool RETRO_CALLCONV dbg_field_info(uint32_t n, uint32_t reg, uint32_t field,
      struct retrolab_register_field *info)
{
   if (field >= dbg_field_count(n, reg))
      return false;
   *info = probe_flags[field];
   return true;
}

static bool RETRO_CALLCONV dbg_register_read(uint32_t n, uint32_t reg, uint64_t *value)
{
   if (n != 0)
      return false;
   switch (reg) {
      case 0: *value = next_address(); return true;
      case 1: *value = cpu.acc; return true;
      case 2: *value = cpu.flags; return true;
      case 4: *value = cpu.sp; return true;
      default: return false;
   }
}

static bool RETRO_CALLCONV dbg_register_write(uint32_t n, uint32_t reg, uint64_t value)
{
   if (n != 0)
      return false;
   switch (reg) {
      case 0: {
         /* The next instruction: any of the frame's. */
         unsigned step;
         for (step = 0; step < PROBE_STEPS; step++) {
            if (address_of(step) == value) {
               cpu.step = step;
               return true;
            }
         }
         return false;
      }
      case 1: cpu.acc = (uint32_t)value; return true;
      case 2: cpu.flags = (uint8_t)(value & 3); return true;
      case 4:
         if (value > 0xffff)
            return false;
         cpu.sp = (uint16_t)value;
         return true;
      default: return false;
   }
}

static bool RETRO_CALLCONV dbg_next_instruction(uint32_t n, uint64_t *address)
{
   if (n != 0)
      return false;
   *address = next_address();
   return true;
}

/* The bus: the ROM at 0, the code at 0x100, the RAM at 0x2000, nothing
 * else; 16 bits wide. */
static size_t RETRO_CALLCONV dbg_bus_read(uint32_t n, uint64_t address, void *buffer, size_t length)
{
   uint8_t *bytes = (uint8_t *)buffer;
   size_t i;
   if (n != 0)
      return 0;
   for (i = 0; i < length && address + i <= 0xffff; i++) {
      uint64_t at = address + i;
      bytes[i] = at < sizeof(probe_rom) ? probe_rom[at]
            : at >= PROBE_CODE && at < PROBE_CODE + sizeof(probe_code) ? probe_code[at - PROBE_CODE]
            : at >= PROBE_RAM && at < PROBE_RAM + sizeof(probe_ram) ? probe_ram[at - PROBE_RAM] : 0;
   }
   return i;
}

static size_t RETRO_CALLCONV dbg_bus_write(uint32_t n, uint64_t address, const void *buffer, size_t length)
{
   const uint8_t *bytes = (const uint8_t *)buffer;
   size_t i, done = 0;
   if (n != 0)
      return 0;
   for (i = 0; i < length; i++) {
      uint64_t at = address + i;
      if (at >= PROBE_RAM && at < PROBE_RAM + sizeof(probe_ram)) {
         probe_ram[at - PROBE_RAM] = bytes[i];
         done++;
      }
   }
   return done;
}

/* -- retrolab.debug.break -- */

static uint32_t RETRO_CALLCONV dbg_break_kinds(uint32_t n)
{
   return n == 0 ? RETROLAB_BREAK_EXECUTE : 0;
}

static bool RETRO_CALLCONV dbg_break_set(const struct retrolab_breakpoint *list, uint32_t count)
{
   uint32_t i;
   if (count > PROBE_MAX_BREAKPOINTS || (count && !list))
      return false;
   for (i = 0; i < count; i++)
      if (list[i].cpu != 0 || list[i].kinds != RETROLAB_BREAK_EXECUTE || list[i].last < list[i].first)
         return false;
   if (count)
      memcpy(cpu.breakpoints, list, count * sizeof(*list));
   cpu.breakpoint_count = count;
   return true;
}

static bool breakpoint_at(uint64_t address, uint32_t *index)
{
   uint32_t i;
   for (i = 0; i < cpu.breakpoint_count; i++) {
      if (address >= cpu.breakpoints[i].first && address <= cpu.breakpoints[i].last) {
         *index = i;
         return true;
      }
   }
   return false;
}

/* -- retrolab.debug.exec -- */

static bool RETRO_CALLCONV dbg_run(uint32_t mode, uint32_t n, uint64_t budget,
      struct retrolab_exec_result *result)
{
   uint64_t executed = 0;
   bool first = true;
   memset(result, 0, sizeof(*result));
   if (n != 0 || mode < RETROLAB_EXEC_RUN || mode > RETROLAB_EXEC_FINISH_FRAME)
      return false;
   if (!cpu.mid_frame) {
      frame_begin();
      cpu.mid_frame = true;
   }
   for (;;) {
      uint32_t index;
      bool leaving = first && cpu.at_breakpoint && next_address() == cpu.stopped_at;
      if (mode == RETROLAB_EXEC_RUN && !leaving && breakpoint_at(next_address(), &index)) {
         result->reason = RETROLAB_EXEC_BREAK;
         result->breakpoint = index;
         result->access = RETROLAB_BREAK_EXECUTE;
         result->accessed = next_address();
         cpu.at_breakpoint = true;
         cpu.stopped_at = next_address();
         break;
      }
      if (budget && executed == budget) {
         result->reason = RETROLAB_EXEC_BUDGET;
         break;
      }
      first = false;
      cpu.at_breakpoint = false;
      executed++;
      if (step_one()) {
         cpu.mid_frame = false;
         result->reason = RETROLAB_EXEC_FRAME_END;
         break;
      }
      if (mode == RETROLAB_EXEC_STEP) {
         result->reason = RETROLAB_EXEC_STEPPED;
         break;
      }
   }
   result->cpu = 0;
   result->address = next_address();
   result->executed = executed;
   return true;
}

/* -- retrolab.debug.disasm -- */

/* The text of the instruction of these two bytes; false for bytes that are
 * none. */
static bool text_of(const uint8_t *op, char *text, size_t size)
{
   switch (op[0]) {
      case 0xa0: snprintf(text, size, "add acc, #%u", op[1]); return true;
      case 0xc0: snprintf(text, size, "call 0x%x", PROBE_CODE | op[1]); return true;
      case 0xc1: if (op[1]) return false; snprintf(text, size, "ret"); return true;
      default: return false;
   }
}

static char probe_texts[PROBE_STEPS][16];

static uint32_t RETRO_CALLCONV dbg_disassemble(uint32_t n, uint64_t address, uint32_t count,
      struct retrolab_instruction *out)
{
   uint32_t done = 0;
   if (n != 0)
      return 0;
   while (done < count && address >= PROBE_CODE && address < PROBE_CODE + 2u * PROBE_STEPS
         && !((address - PROBE_CODE) & 1)) {
      unsigned i = (unsigned)((address - PROBE_CODE) / 2);
      if (!text_of(&probe_code[2 * i], probe_texts[i], sizeof(probe_texts[i])))
         break;
      out[done].address = address;
      out[done].size = 2;
      out[done].text = probe_texts[i];
      done++;
      address += 2;
   }
   return done;
}

static const struct retrolab_debug_disasm_v1 disasm_table = {
   sizeof(struct retrolab_debug_disasm_v1), 1, dbg_disassemble,
};

/* -- retrolab.debug.log -- */

static uint32_t RETRO_CALLCONV dbg_log_capacity(uint32_t n)
{
   return n == 0 ? PROBE_LOG_CAPACITY : 0;
}

static bool RETRO_CALLCONV dbg_log_arm(uint32_t n, uint32_t entries)
{
   if (n != 0 || entries > PROBE_LOG_CAPACITY)
      return false;
   memset(&probe_log, 0, sizeof(probe_log));
   probe_log.capacity = entries;
   return true;
}

/* Puts the instruction about to run at the end of the log; a full log lets
 * its oldest go. */
static void log_instruction(uint32_t address, const uint8_t *op)
{
   struct retrolab_logged_instruction *entry;
   if (!probe_log.capacity)
      return;
   if (probe_log.count == probe_log.capacity) {
      entry = &probe_log.entries[probe_log.first];
      probe_log.first = (probe_log.first + 1) % probe_log.capacity;
      probe_log.lost++;
   } else {
      entry = &probe_log.entries[(probe_log.first + probe_log.count) % probe_log.capacity];
      probe_log.count++;
   }
   memset(entry, 0, sizeof(*entry));
   entry->address = address;
   entry->size = 2;
   entry->mode = 0;
   entry->bytes[0] = op[0];
   entry->bytes[1] = op[1];
}

static uint32_t RETRO_CALLCONV dbg_log_read(uint32_t n, struct retrolab_logged_instruction *out,
      uint32_t count, uint64_t *lost)
{
   uint32_t done = 0;
   if (lost)
      *lost = 0;
   if (n != 0)
      return 0;
   if (lost)
      *lost = probe_log.lost;
   probe_log.lost = 0;
   while (out && done < count && probe_log.count) {
      out[done++] = probe_log.entries[probe_log.first];
      probe_log.first = (probe_log.first + 1) % probe_log.capacity;
      probe_log.count--;
   }
   return done;
}

/* A few lines a call, so that a frontend calls again for the rest. */
static char probe_decoded[PROBE_DECODED_A_CALL][16];

static uint32_t RETRO_CALLCONV dbg_log_decode(uint32_t n, const struct retrolab_logged_instruction *in,
      uint32_t count, struct retrolab_instruction *out)
{
   uint32_t done = 0;
   if (n != 0)
      return 0;
   while (done < count && done < PROBE_DECODED_A_CALL) {
      if (in[done].size != 2 || in[done].mode != 0
            || !text_of(in[done].bytes, probe_decoded[done], sizeof(probe_decoded[done])))
         break;
      out[done].address = in[done].address;
      out[done].size = 2;
      out[done].text = probe_decoded[done];
      done++;
   }
   return done;
}

static const struct retrolab_debug_log_v1 log_table = {
   sizeof(struct retrolab_debug_log_v1), 1, dbg_log_capacity, dbg_log_arm, dbg_log_read, dbg_log_decode,
};

/* -- retrolab.debug.calls -- */

static bool RETRO_CALLCONV dbg_calls_follow(uint32_t n, bool on)
{
   if (n != 0)
      return false;
   if (!on || !probe_calls.following)
      probe_calls.depth = 0;
   probe_calls.following = on;
   return true;
}

static uint32_t RETRO_CALLCONV dbg_calls_frames(uint32_t n, struct retrolab_call_frame *out, uint32_t count)
{
   uint32_t i;
   if (n != 0 || !probe_calls.following)
      return 0;
   for (i = 0; out && i < count && i < probe_calls.depth; i++)
      out[i] = probe_calls.frames[probe_calls.depth - 1 - i];
   return probe_calls.depth;
}

/* What an instruction did to the calls, once it ran: one that calls begins
 * a frame, whose code starts with the stack the call left; arriving at a
 * frame's return address with the stack back there ends it and every frame
 * inside it. A call past the frames kept drops the outermost. */
static void follow_instruction(uint32_t address, const uint8_t *op)
{
   uint32_t next = next_address();
   if (!probe_calls.following || next == address + 2)
      return;
   if (op[0] == 0xc0) {
      struct retrolab_call_frame *frame;
      if (probe_calls.depth == PROBE_MAX_FRAMES) {
         memmove(&probe_calls.frames[0], &probe_calls.frames[1],
               (PROBE_MAX_FRAMES - 1) * sizeof(probe_calls.frames[0]));
         probe_calls.depth--;
      }
      frame = &probe_calls.frames[probe_calls.depth++];
      frame->call = address;
      frame->target = next;
      frame->return_address = address + 2;
      frame->stack = cpu.sp;
      frame->kind = RETROLAB_FRAME_CALL;
      return;
   }
   {
      uint32_t i = probe_calls.depth;
      while (i--) {
         if (probe_calls.frames[i].return_address == next && cpu.sp >= probe_calls.frames[i].stack) {
            probe_calls.depth = i;
            return;
         }
      }
   }
}

static const struct retrolab_debug_calls_v1 calls_table = {
   sizeof(struct retrolab_debug_calls_v1), 1, dbg_calls_follow, dbg_calls_frames,
};

static const struct retrolab_debug_cpu_v1 cpu_table = {
   sizeof(struct retrolab_debug_cpu_v1), 1,
   dbg_cpu_count, dbg_cpu_info, dbg_register_count, dbg_register_info,
   dbg_field_count, dbg_field_info, dbg_register_read, dbg_register_write,
   dbg_next_instruction, dbg_bus_read, dbg_bus_write,
};

/* No state while a frame is stopped in the middle: the processor's place in
 * the frame is not in the state. */
static const struct retrolab_debug_exec_v1 exec_table = {
   sizeof(struct retrolab_debug_exec_v1), 1, 0, dbg_run,
};

static const struct retrolab_debug_break_v1 break_table = {
   sizeof(struct retrolab_debug_break_v1), 1, dbg_break_kinds, dbg_break_set,
};

static const struct retrolab_debug_break_v1 lying_break_table = {
   sizeof(struct retrolab_debug_break_v1), 2, dbg_break_kinds, dbg_break_set,
};

static const void *RETRO_CALLCONV probe_get_interface(const char *name, uint32_t version)
{
   if (version != 1 || !name)
      return NULL;
   if (!strcmp(name, RETROLAB_DEBUG_CPU))
      return &cpu_table;
   if (!strcmp(name, RETROLAB_DEBUG_EXEC))
      return &exec_table;
   if (!strcmp(name, RETROLAB_DEBUG_BREAK))
      return cpu.lies ? (const void *)&lying_break_table : (const void *)&break_table;
   if (!strcmp(name, RETROLAB_DEBUG_DISASM))
      return &disasm_table;
   if (!strcmp(name, RETROLAB_DEBUG_LOG))
      return &log_table;
   if (!strcmp(name, RETROLAB_DEBUG_CALLS))
      return &calls_table;
   return NULL;
}

static retro_proc_address_t RETRO_CALLCONV probe_get_proc_address(const char *symbol)
{
   if (symbol && !strcmp(symbol, RETROLAB_GET_INTERFACE_SYMBOL))
      return (retro_proc_address_t)probe_get_interface;
   return NULL;
}

void retro_set_environment(retro_environment_t callback)
{
   static const struct retro_variable variables[] = {
      { "rl_probe_start", "Read as the core starts; off|on" },
      { NULL, NULL },
   };
   static const struct retro_get_proc_address_interface door = { probe_get_proc_address };
   /* A pad and one with sticks on the first port, an end mark counted among
    * them as some cores do; a pad alone on the second; and no third. */
   static const struct retro_controller_description first[] = {
      { "Pad", RETRO_DEVICE_JOYPAD },
      { "Pad with sticks", RETRO_DEVICE_SUBCLASS(RETRO_DEVICE_ANALOG, 1) },
      { NULL, 0 },
   };
   static const struct retro_controller_description second[] = {
      { "Pad", RETRO_DEVICE_JOYPAD },
   };
   static const struct retro_controller_info controllers[] = {
      { first, 3 },
      { second, 1 },
      { NULL, 0 },
   };
   environment = callback;
   environment(RETRO_ENVIRONMENT_SET_CONTROLLER_INFO, (void *)controllers);
   environment(RETRO_ENVIRONMENT_SET_VARIABLES, (void *)variables);
   environment(RETRO_ENVIRONMENT_SET_PROC_ADDRESS_CALLBACK, (void *)&door);
}

void retro_set_video_refresh(retro_video_refresh_t callback) { video = callback; }
void retro_set_audio_sample(retro_audio_sample_t callback) { (void)callback; }
void retro_set_audio_sample_batch(retro_audio_sample_batch_t callback) { audio_batch = callback; }
void retro_set_input_poll(retro_input_poll_t callback) { input_poll = callback; }
void retro_set_input_state(retro_input_state_t callback) { input_state = callback; }

void retro_init(void)
{
   struct retro_savestate_lifetime lifetime;
   memset(&answers, 0, sizeof(answers));
   answers.value[ANSWER_MAGIC] = 0x42504c52u;
   lifetime.version = RETRO_SAVESTATE_LIFETIME_VERSION;
   lifetime.release = on_release;
   answers.value[ANSWER_LIFETIME_ACCEPTED] =
      environment(RETRO_ENVIRONMENT_SET_SAVESTATE_LIFETIME, &lifetime) ? 1 : 0;

   /* A core built on libretro-common may sleep through the frontend's
    * retro_sleep; the probe does, so its module links only with the host's. */
   retro_sleep(0);

   /* An option read here is one the frontend gave before the core started. */
   {
      struct retro_variable variable = { "rl_probe_start", NULL };
      if (environment(RETRO_ENVIRONMENT_GET_VARIABLE, &variable) && variable.value)
         answers.value[ANSWER_OPTION_AT_START] = strcmp(variable.value, "on") == 0 ? 2 : 1;
   }

   /* The discs, through the extended interface where the frontend has it. */
   {
      unsigned version = 0;
      struct retro_disk_control_ext_callback ext = {
         disc_set_eject, disc_get_eject, disc_get_index, disc_set_index, disc_count,
         disc_replace, disc_add, disc_set_initial, disc_path, disc_label
      };
      memset(&disc, 0, sizeof(disc));
      if (environment(RETRO_ENVIRONMENT_GET_DISK_CONTROL_INTERFACE_VERSION, &version) && version >= 1) {
         if (environment(RETRO_ENVIRONMENT_SET_DISK_CONTROL_EXT_INTERFACE, &ext))
            answers.value[ANSWER_DISC_INTERFACE] = version + 1;
      } else {
         struct retro_disk_control_callback basic = {
            disc_set_eject, disc_get_eject, disc_get_index, disc_set_index, disc_count,
            disc_replace, disc_add
         };
         if (environment(RETRO_ENVIRONMENT_SET_DISK_CONTROL_INTERFACE, &basic))
            answers.value[ANSWER_DISC_INTERFACE] = 1;
      }
   }
}

void retro_deinit(void) {}

unsigned retro_api_version(void)
{
   return RETRO_API_VERSION;
}

void retro_get_system_info(struct retro_system_info *info)
{
   memset(info, 0, sizeof(*info));
   info->library_name = "rl-probe";
   info->library_version = "1";
   info->valid_extensions = "probe";
   info->need_fullpath = false;
   info->block_extract = false;
}

void retro_get_system_av_info(struct retro_system_av_info *info)
{
   memset(info, 0, sizeof(*info));
   info->geometry.base_width = WIDTH;
   info->geometry.base_height = HEIGHT;
   info->geometry.max_width = card_width ? card_width : WIDTH;
   info->geometry.max_height = HEIGHT;
   info->geometry.aspect_ratio = (float)WIDTH / (float)HEIGHT;
   info->timing.fps = FRAMES_PER_SECOND;
   info->timing.sample_rate = SAMPLE_RATE;
}

void retro_set_controller_port_device(unsigned port, unsigned device)
{
   if (port < 3)
      answers.value[ANSWER_PORT_DEVICES + port] = device + 1;
}

static void reset_processor(void)
{
   cpu.step = 0;
   cpu.mid_frame = false;
   cpu.at_breakpoint = false;
   cpu.acc = 0;
   cpu.flags = 0;
   cpu.sp = PROBE_STACK_TOP;
   /* The calls followed were of the machine there before. */
   probe_calls.depth = 0;
}

void retro_reset(void)
{
   /* The clock keeps running across a reset, as one with a battery does. */
   start_machine();
   reset_processor();
}

static void RETRO_CALLCONV on_key(bool down, unsigned keycode, uint32_t character, uint16_t modifiers)
{
   answers.value[ANSWER_KEY_EVENTS]++;
   answers.value[ANSWER_LAST_KEY] = keycode | (down ? 0x10000u : 0);
   answers.value[ANSWER_LAST_CHARACTER] = character;
   answers.value[ANSWER_LAST_MODIFIERS] = modifiers;
   answers.value[ANSWER_KEY_EVENT_FRAME] = machine.frame;
}

bool retro_load_game(const struct retro_game_info *game)
{
   struct retro_keyboard_callback keyboard = { on_key };
   uint64_t devices = 0;
   enum retro_pixel_format format = RETRO_PIXEL_FORMAT_XRGB8888;
   struct retro_calendar_time start;
   struct retro_calendar_zone zone;
   int64_t local = 0;
   const uint8_t *asks = game && game->data && game->size >= 6 ? (const uint8_t *)game->data + 4 : NULL;
   const uint8_t letter = asks ? asks[0] : 0;

   if (letter == 'N')
      return false;
   if (letter != 'F' && !environment(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &format))
      return false;
   changes_size = letter == 'Z';
   if (letter == 'Q')
      answers.value[ANSWER_NO_POINTER] =
         (environment(RETRO_ENVIRONMENT_GET_AUDIO_VIDEO_ENABLE, NULL) ? 1u : 0u)
         | (environment(RETRO_ENVIRONMENT_GET_VARIABLE, NULL) ? 2u : 0u)
         | (environment(RETRO_ENVIRONMENT_GET_SAVESTATE_CONTEXT, NULL) ? 4u : 0u)
         | (environment(RETRO_ENVIRONMENT_GET_EXECUTION_PHASE, NULL) ? 8u : 0u)
         | (environment(RETRO_ENVIRONMENT_SET_DISK_CONTROL_EXT_INTERFACE, NULL) ? 16u : 0u)
         | (environment(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, NULL) ? 32u : 0u)
         | (environment(RETRO_ENVIRONMENT_SET_HW_RENDER, NULL) ? 64u : 0u);
   draws_with_card = false;
   card_width = 0;
   answers.value[ANSWER_CARD_TAKEN] = 0;
   if (letter == 'G') {
      struct retro_hw_render_callback card;
      memset(&card, 0, sizeof(card));
      card.context_type = RETRO_HW_CONTEXT_OPENGLES3;
      card.context_reset = on_context_reset;
      card.context_destroy = on_context_destroy;
      card.depth = true;
      card.bottom_left_origin = true;
      draws_with_card = environment(RETRO_ENVIRONMENT_SET_HW_RENDER, &card);
      answers.value[ANSWER_CARD_TAKEN] = draws_with_card ? 1 : 0;
      card_width = asks[1] * 1024u;
   }
   answers.value[ANSWER_BITMASKS] = environment(RETRO_ENVIRONMENT_GET_INPUT_BITMASKS, NULL) ? 1 : 0;
   answers.value[ANSWER_INPUT_DEVICES] =
      environment(RETRO_ENVIRONMENT_GET_INPUT_DEVICE_CAPABILITIES, &devices) ? (uint32_t)devices : 0;
   answers.value[ANSWER_KEYBOARD_CALLBACK] = environment(RETRO_ENVIRONMENT_SET_KEYBOARD_CALLBACK, &keyboard) ? 1 : 0;

   /* The first bytes of the game seed the machine, so two games differ. */
   seed = 0;
   if (game && game->data && game->size >= 4)
      memcpy(&seed, game->data, 4);

   answers.value[ANSWER_ROTATION] = 0;
   if (game && game->data && game->size >= 6 && ((const uint8_t *)game->data)[4] == 'R') {
      unsigned rotation = ((const uint8_t *)game->data)[5] & 3;
      if (environment(RETRO_ENVIRONMENT_SET_ROTATION, &rotation))
         answers.value[ANSWER_ROTATION] = rotation + 1;
   }

   memset(&calendar, 0, sizeof(calendar));
   calendar.interface_version = RETRO_CALENDAR_TIME_INTERFACE_VERSION;
   if (environment(RETRO_ENVIRONMENT_GET_CALENDAR_TIME_INTERFACE, &calendar) &&
       calendar.interface_version >= 1 && calendar.get_start_time) {
      answers.value[ANSWER_CLOCK_OFFERED] = 1;
      if (calendar.get_start_time(&start)) {
         answers.value[ANSWER_START_OK] = 1;
         answers.value[ANSWER_START_SEC_LOW] = (uint32_t)((uint64_t)start.sec & 0xffffffffu);
         answers.value[ANSWER_START_SEC_HIGH] = (uint32_t)((uint64_t)start.sec >> 32);
         answers.value[ANSWER_START_NSEC] = (uint32_t)start.nsec;
         answers.value[ANSWER_START_UTC_OFFSET] = (uint32_t)start.utc_offset;
         local = start.sec + start.utc_offset;
      }
      if (calendar.get_zone && calendar.get_zone(&zone)) {
         answers.value[ANSWER_ZONE_OK] = 1;
         answers.value[ANSWER_ZONE_STANDARD_OFFSET] = (uint32_t)zone.standard_offset;
         memcpy(answers.zone_name, zone.name, sizeof(answers.zone_name));
      }
   } else {
      memset(&calendar, 0, sizeof(calendar));
   }

   machine.clock_low = (uint32_t)((uint64_t)local & 0xffffffffu);
   machine.clock_high = (uint32_t)((uint64_t)local >> 32);
   start_machine();

   /* What a debugger sees. */
   {
      struct retro_memory_map map = { probe_map, sizeof(probe_map) / sizeof(probe_map[0]) };
      unsigned t;
      memset(probe_ram, 0, sizeof(probe_ram));
      for (t = 0; t < sizeof(probe_table); t++)
         probe_table[t] = (uint8_t)t;
      cpu.calling = game && game->data && game->size >= 5 && ((const uint8_t *)game->data)[4] == 'C';
      for (t = 0; t < PROBE_STEPS; t++) {
         probe_code[2 * t] = 0xa0;
         probe_code[2 * t + 1] = (uint8_t)(t + 1);
      }
      if (cpu.calling) {
         static const uint8_t call_g[2] = { 0xc0, 0x10 }, call_h[2] = { 0xc0, 0x18 }, ret[2] = { 0xc1, 0 };
         memcpy(&probe_code[0x102 - PROBE_CODE], call_g, 2);
         memcpy(&probe_code[0x112 - PROBE_CODE], call_h, 2);
         memcpy(&probe_code[0x116 - PROBE_CODE], ret, 2);
         memcpy(&probe_code[0x11e - PROBE_CODE], ret, 2);
      }
      memset(&probe_log, 0, sizeof(probe_log));
      probe_calls.following = false;
      reset_processor();
      cpu.breakpoint_count = 0;
      cpu.lies = game && game->data && game->size >= 5 && ((const uint8_t *)game->data)[4] == 'L';
      environment(RETRO_ENVIRONMENT_SET_MEMORY_MAPS, &map);
   }
   /* The game starts on the disc the frontend named, as a disc core does. */
   disc.index = disc.initial_told ? disc.initial : 0;
   disc.ejected = letter == 'D' && (asks[1] & 1);
   disc.second_refused = letter == 'D' && (asks[1] & 4);
   if (letter == 'D' && (asks[1] & 2))
      disc.index = 0;

   speaks_on = NEVER_SPEAKS;
   if (game && game->data && game->size >= 6) {
      const uint8_t *bytes = (const uint8_t *)game->data;
      ends_there = bytes[4] == 'E';
      if (ends_there || bytes[4] == 'S')
         speaks_on = bytes[5];
   }
   if (speaks_on == 0)
      speak();
   return true;
}

bool retro_load_game_special(unsigned type, const struct retro_game_info *info, size_t count)
{
   (void)type;
   (void)info;
   (void)count;
   return false;
}

void retro_unload_game(void) {}

unsigned retro_get_region(void)
{
   return RETRO_REGION_NTSC;
}

static uint32_t buttons_of(unsigned port)
{
   uint32_t held = 0;
   unsigned id;
   if (answers.value[ANSWER_BITMASKS])
      return (uint32_t)(uint16_t)input_state(port, RETRO_DEVICE_JOYPAD, 0, RETRO_DEVICE_ID_JOYPAD_MASK);
   for (id = 0; id < 16; id++)
      if (input_state(port, RETRO_DEVICE_JOYPAD, 0, id))
         held |= 1u << id;
   return held;
}

/* The keyboard, the mouse and the sticks, kept as answers only. */
static void read_other_devices(void)
{
   static const unsigned mouse_buttons[] = {
      RETRO_DEVICE_ID_MOUSE_LEFT, RETRO_DEVICE_ID_MOUSE_RIGHT, RETRO_DEVICE_ID_MOUSE_MIDDLE,
      RETRO_DEVICE_ID_MOUSE_BUTTON_4, RETRO_DEVICE_ID_MOUSE_BUTTON_5,
   };
   static const unsigned wheel[] = {
      RETRO_DEVICE_ID_MOUSE_WHEELUP, RETRO_DEVICE_ID_MOUSE_WHEELDOWN,
      RETRO_DEVICE_ID_MOUSE_HORIZ_WHEELUP, RETRO_DEVICE_ID_MOUSE_HORIZ_WHEELDOWN,
   };
   uint32_t bits = 0;
   unsigned i;
   answers.value[ANSWER_KEY_A] = input_state(0, RETRO_DEVICE_KEYBOARD, 0, RETROK_a) ? 1 : 0;
   answers.value[ANSWER_MOUSE_X] = (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_MOUSE, 0, RETRO_DEVICE_ID_MOUSE_X);
   answers.value[ANSWER_MOUSE_Y] = (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_MOUSE, 0, RETRO_DEVICE_ID_MOUSE_Y);
   for (i = 0; i < sizeof(mouse_buttons) / sizeof(mouse_buttons[0]); i++)
      if (input_state(0, RETRO_DEVICE_MOUSE, 0, mouse_buttons[i]))
         bits |= 1u << i;
   answers.value[ANSWER_MOUSE_BUTTONS] = bits;
   bits = 0;
   for (i = 0; i < sizeof(wheel) / sizeof(wheel[0]); i++)
      if (input_state(0, RETRO_DEVICE_MOUSE, 0, wheel[i]))
         bits |= 1u << i;
   answers.value[ANSWER_MOUSE_WHEEL] = bits;
   answers.value[ANSWER_MOUSE_PORT_1_X] =
      (uint32_t)(int32_t)input_state(1, RETRO_DEVICE_MOUSE, 0, RETRO_DEVICE_ID_MOUSE_X);
   answers.value[ANSWER_ANALOG_LEFT_X] = (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_ANALOG,
      RETRO_DEVICE_INDEX_ANALOG_LEFT, RETRO_DEVICE_ID_ANALOG_X);
   answers.value[ANSWER_ANALOG_RIGHT_Y] = (uint32_t)(int32_t)input_state(1, RETRO_DEVICE_ANALOG,
      RETRO_DEVICE_INDEX_ANALOG_RIGHT, RETRO_DEVICE_ID_ANALOG_Y);
   answers.value[ANSWER_ANALOG_BUTTON_A] = (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_ANALOG,
      RETRO_DEVICE_INDEX_ANALOG_BUTTON, RETRO_DEVICE_ID_JOYPAD_A);
   answers.value[ANSWER_POINTER_X] =
      (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_POINTER, 0, RETRO_DEVICE_ID_POINTER_X);
   answers.value[ANSWER_POINTER_Y] =
      (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_POINTER, 0, RETRO_DEVICE_ID_POINTER_Y);
   answers.value[ANSWER_POINTER_PRESSED] =
      (input_state(0, RETRO_DEVICE_POINTER, 0, RETRO_DEVICE_ID_POINTER_PRESSED) ? 1u : 0u)
      | (input_state(0, RETRO_DEVICE_POINTER, 1, RETRO_DEVICE_ID_POINTER_PRESSED) ? 2u : 0u)
      | (input_state(1, RETRO_DEVICE_POINTER, 0, RETRO_DEVICE_ID_POINTER_PRESSED) ? 4u : 0u);
   answers.value[ANSWER_POINTER_TOUCHES] =
      (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_POINTER, 0, RETRO_DEVICE_ID_POINTER_COUNT);
   answers.value[ANSWER_POINTER_OUTSIDE] =
      (uint32_t)(int32_t)input_state(0, RETRO_DEVICE_POINTER, 0, RETRO_DEVICE_ID_POINTER_IS_OFFSCREEN);
}

/* What a frame reads as it starts. */
static int frame_av;
static uint32_t frame_held;

static void frame_begin(void)
{
   int av = 3;
   enum retro_execution_phase phase = RETRO_EXECUTION_PHASE_RETAINED;
   struct retro_calendar_time now;

   answers.value[ANSWER_AV_KNOWN] = environment(RETRO_ENVIRONMENT_GET_AUDIO_VIDEO_ENABLE, &av) ? 1 : 0;
   if (!answers.value[ANSWER_AV_KNOWN])
      av = 3;
   answers.value[ANSWER_AV] = (uint32_t)av;
   answers.value[ANSWER_PHASE_KNOWN] = environment(RETRO_ENVIRONMENT_GET_EXECUTION_PHASE, &phase) ? 1 : 0;
   answers.value[ANSWER_PHASE] = (uint32_t)phase;
   answers.value[ANSWER_NOW_OK] = 0;
   if (calendar.get_current_time && calendar.get_current_time(&now)) {
      answers.value[ANSWER_NOW_OK] = 1;
      answers.value[ANSWER_NOW_SEC_LOW] = (uint32_t)((uint64_t)now.sec & 0xffffffffu);
      answers.value[ANSWER_NOW_SEC_HIGH] = (uint32_t)((uint64_t)now.sec >> 32);
   }

   input_poll();
   frame_held = buttons_of(0) | (buttons_of(1) << 16);
   read_other_devices();
   frame_av = av;
}

/* The frame's work, which its last instruction does. */
static void frame_end(void)
{
   int av = frame_av;
   unsigned i;

   /* The machine. */
   machine.frame++;
   machine.shift ^= frame_held;
   machine.shift ^= machine.shift << 13;
   machine.shift ^= machine.shift >> 17;
   machine.shift ^= machine.shift << 5;
   if (++machine.clock_frames == FRAMES_PER_SECOND) {
      machine.clock_frames = 0;
      if (++machine.clock_low == 0)
         machine.clock_high++;
   }

   if (changes_size && machine.frame == 2) {
      struct retro_game_geometry geometry = { WIDTH / 2, HEIGHT / 2, 0, 0, 1.0f };
      environment(RETRO_ENVIRONMENT_SET_GEOMETRY, &geometry);
   }
   if ((av & 1) && draws_with_card) {
      video(RETRO_HW_FRAME_BUFFER_VALID, WIDTH, HEIGHT, 0);
      answers.value[ANSWER_PICTURES]++;
   } else if (av & 1) {
      for (i = 0; i < WIDTH * HEIGHT; i++)
         picture[i] = (machine.shift + i * 2654435761u + machine.clock_low) & 0x00ffffffu;
      video(picture, WIDTH, HEIGHT, WIDTH * sizeof(uint32_t));
      answers.value[ANSWER_PICTURES]++;
   }
   if (av & 2) {
      int16_t level = (int16_t)((machine.shift & 0x3fff) - 0x2000);
      for (i = 0; i < SAMPLES_PER_FRAME; i++) {
         int16_t sample = (i / 24) & 1 ? level : (int16_t)-level;
         samples[i * 2] = sample;
         samples[i * 2 + 1] = sample;
      }
      audio_batch(samples, SAMPLES_PER_FRAME);
      answers.value[ANSWER_SAMPLE_BATCHES]++;
   }
   if (machine.frame == speaks_on)
      speak();
}

/* Runs the next instruction; true when it was the frame's last. */
static bool step_one(void)
{
   uint32_t address = next_address();
   const uint8_t *op = &probe_code[address - PROBE_CODE];
   bool last;
   log_instruction(address, op);
   if (op[0] == 0xa0) {
      uint32_t before = cpu.acc;
      cpu.acc += op[1];
      cpu.flags = (uint8_t)((cpu.acc == 0 ? 1 : 0) | (cpu.acc < before ? 2 : 0));
   } else if (op[0] == 0xc0) {
      cpu.sp -= 2;
   } else {
      cpu.sp += 2;
   }
   last = ++cpu.step == PROBE_STEPS;
   if (last)
      cpu.step = 0;
   follow_instruction(address, op);
   if (!last)
      return false;
   frame_end();
   return true;
}

void retro_run(void)
{
   frame_begin();
   while (!step_one())
      ;
}

static void note_context(void)
{
   int context = RETRO_SAVESTATE_CONTEXT_NORMAL;
   answers.value[ANSWER_CONTEXT_KNOWN] = environment(RETRO_ENVIRONMENT_GET_SAVESTATE_CONTEXT, &context) ? 1 : 0;
   answers.value[ANSWER_CONTEXT] = (uint32_t)context;
}

/* More room than a state fills, as some cores report: what is past the
 * machine is left untouched. */
size_t retro_serialize_size(void)
{
   return sizeof(machine) + STATE_SLACK;
}

bool retro_serialize(void *data, size_t size)
{
   if (size < sizeof(machine))
      return false;
   note_context();
   memcpy(data, &machine, sizeof(machine));
   return true;
}

bool retro_unserialize(const void *data, size_t size)
{
   if (size < sizeof(machine))
      return false;
   note_context();
   memcpy(&machine, data, sizeof(machine));
   /* A state is taken at a frame's boundary, where no call is made. */
   cpu.step = 0;
   cpu.mid_frame = false;
   cpu.at_breakpoint = false;
   cpu.sp = PROBE_STACK_TOP;
   probe_calls.depth = 0;
   return true;
}

void retro_cheat_reset(void) {}

void retro_cheat_set(unsigned index, bool enabled, const char *code)
{
   (void)index;
   (void)enabled;
   (void)code;
}

void *retro_get_memory_data(unsigned id)
{
   return id == RETRO_MEMORY_SYSTEM_RAM ? &answers : NULL;
}

size_t retro_get_memory_size(unsigned id)
{
   return id == RETRO_MEMORY_SYSTEM_RAM ? sizeof(answers) : 0;
}
