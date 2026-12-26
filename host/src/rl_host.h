/*
 * rl_host: the layer that is linked into a module with one libretro core and
 * answers it, for the program that runs the module.
 *
 * It answers the calls a libretro core makes of its frontend (video, audio,
 * input, environment requests) and offers the embedding program, which is the
 * frontend, a short list of plain C functions in their place: load a game,
 * run one frame, where the picture and the samples are, set the buttons, save
 * and load state. One module holds one core and one game; a second instance
 * is a second module. spec/core.md goes through them in the order a program
 * needs them.
 *
 * Every function is safe to call from the thread that owns the module and
 * from that thread only. None of them blocks.
 *
 * SPDX-License-Identifier: MIT
 */
#ifndef RL_HOST_H
#define RL_HOST_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* The version of this list of functions. It changes when a function is
 * removed or changes meaning; additions keep it. */
#define RL_HOST_ABI 1

#define RL_MAX_PORTS 8

/* How the host answered a request the core made of it. */
enum rl_env_result {
   RL_ENV_ANSWERED = 1, /* the host offers what was asked */
   RL_ENV_DECLINED = 2, /* the host knows the request and does not offer it */
   RL_ENV_UNKNOWN  = 3  /* the host does not know the request */
};

int rl_host_abi(void);

/* ---- lifetime ---------------------------------------------------------- */

/* Directories the core may ask for. Either may be NULL: the request is then
 * declined. Call before rl_init. The strings are copied. */
void rl_set_directories(const char *system_dir, const char *save_dir);

/* Installs the callbacks and initialises the core. Returns 1 on success. */
int rl_init(void);

/* 1 when the core reads a game with this file name from the file itself, so
 * the embedding program must put the file at `path` before loading; 0 when
 * the core takes the bytes from memory. Valid after rl_init. */
int rl_content_needs_file(const char *path);

/* Loads a game. `path` names it (the core reads the extension, and the file
 * itself when rl_content_needs_file says so). `data` must come from rl_alloc;
 * the host takes ownership and frees it when the game is unloaded; it may be
 * NULL for a game the core reads from its file. Returns 1 on success. */
int rl_load_game(void *data, size_t size, const char *path);

void rl_unload_game(void);
void rl_deinit(void);
void rl_reset(void);

void *rl_alloc(size_t size);
void rl_free(void *pointer);

/* ---- running ----------------------------------------------------------- */

/* Runs exactly one frame. The picture and the samples of this frame are then
 * readable through the functions below. */
void rl_run_frame(void);

/* Runs exactly one frame whose picture and sound nobody will look at: the
 * core is told so and the host converts and queues nothing. The machine is to
 * end as after rl_run_frame, which is the core's to keep: one whose picture
 * is part of its machine has to be run with rl_run_frame_as(1, 1), and the
 * determinism test tells. The core is also told the frame is one it ran
 * before, run again with corrected input, which is what rollback does. */
void rl_run_frame_headless(void);

/* Runs exactly one frame, saying both things apart: `present` is 1 when the
 * picture and the sound are wanted, and `phase` is what becomes of the
 * machine the frame leaves (enum retro_execution_phase): 0 a frame run for
 * the first time and kept, 1 a frame run again with corrected input, 2 a
 * frame whose result is thrown away. rl_run_frame is (1, 0) and
 * rl_run_frame_headless is (0, 1). */
void rl_run_frame_as(int present, int phase);

uint32_t rl_frame_count(void);

/* The buttons of one port for the frames that follow, one bit per RetroPad
 * button, in the order of RETRO_DEVICE_ID_JOYPAD_*. The value is latched at
 * the start of each frame: a change made while a frame runs applies to the
 * next one. */
void rl_set_input(unsigned port, uint32_t buttons);

/* The two analog sticks of one port for the frames that follow: `stick` 0 the
 * left, 1 the right; `x` and `y` from -32768 to 32767, right and down
 * positive, as a core reads RETRO_DEVICE_ANALOG. A button the port holds
 * reads as pressed all the way through the analog buttons
 * (RETRO_DEVICE_INDEX_ANALOG_BUTTON). Latched at the start of each frame. */
void rl_set_analog(unsigned port, unsigned stick, int x, int y);

/* What is plugged into a port: `device` is the number of one of the kinds the
 * core offers there (rl_port_kind_device), or one of libretro's own
 * (RETRO_DEVICE_*). Until it is called a port has what every game starts with
 * under this host: a RetroPad on ports 0 and 1, and on the others whatever the
 * core puts there by itself. It holds for the games that load after; a game
 * that is running is told at once, as when a player changes the controller of
 * a console that is on. Returns 1, or 0 for a port the host does not have. */
int rl_set_port_device(unsigned port, unsigned device);

/* The kinds of controller the core offers for a port, in its own order: how
 * many, the number of one for rl_set_port_device, and its name. A core gives
 * them as it starts or as it loads a game, or not at all: 0 then. The name is
 * valid until the core gives them again or ends. */
unsigned rl_port_kind_count(unsigned port);
unsigned rl_port_kind_device(unsigned port, unsigned index);
const char *rl_port_kind_name(unsigned port, unsigned index);

/* A key of the keyboard pressed (`down` 1) or let go (`down` 0): `keycode` a
 * RETROK_ code, `character` the character it types as UTF-32 (0 for none),
 * `modifiers` the RETROKMOD_ bits held. The keys' state is latched at the
 * start of the next frame, as a core reads RETRO_DEVICE_KEYBOARD; a core that
 * gave a keyboard callback is called with the events then, before the frame
 * runs, in the order they came. */
void rl_set_key(unsigned keycode, int down, uint32_t character, unsigned modifiers);

/* The mouse, on port 0. `rl_move_mouse` adds a motion in pixels, right and
 * down positive; the motions added until a frame starts are that frame's,
 * and the next frame starts from none. `rl_set_mouse_buttons` sets the
 * buttons held, one bit each: 1 the left, 2 the right, 4 the middle, 8 the
 * fourth, 16 the fifth; latched at the start of each frame.
 * `rl_scroll_mouse` adds wheel steps, up and right positive, which a frame
 * takes as `rl_move_mouse`'s motion is taken. */
void rl_move_mouse(int dx, int dy);
void rl_set_mouse_buttons(uint32_t buttons);
void rl_scroll_mouse(int vertical, int horizontal);

/* The pointer, on port 0: a finger on the picture, or the mouse for a core
 * that wants a place on it and not a motion (RETRO_DEVICE_POINTER). `x` and
 * `y` from -32767, the picture's left and top edge, to 32767, its right and
 * bottom; `down` 1 while the finger or the mouse button is held. Give a
 * larger number for a place outside the picture: the core reads the edge,
 * and no press. Latched at the start of each frame. */
void rl_set_pointer(int x, int y, int down);

/* ---- picture ----------------------------------------------------------- */

/* The last frame the core presented, as 8-bit RGBA in memory order, rows of
 * rl_video_width() pixels with no padding. Valid until the next frame runs.
 * NULL before the game's first, and for a picture drawn with the graphics
 * card, which is left on the canvas instead (see rl_gpu_set_readback). */
const uint8_t *rl_video_data(void);
unsigned rl_video_width(void);
unsigned rl_video_height(void);
/* 1 when the last rl_run_frame brought a new picture, 0 when the core
 * repeated the previous one. */
int rl_video_fresh(void);
/* The format the core hands frames in (enum retro_pixel_format). */
int rl_pixel_format(void);

/* ---- drawing with the graphics card ------------------------------------ */

/* A core that draws with OpenGL ES 3.0 is offered a WebGL 2 context on the
 * canvas the embedding program registered in the module's
 * specialHTMLTargets under `target` ("!rl-gpu", for instance). Call before
 * rl_load_game; the string is copied. Without this call, and in a module
 * linked without the graphics support (RL_HOST_GPU), a core asking for a
 * context is refused: it then draws in software, or not at all. Returns 1
 * when the module can offer one, and 0 for another canvas once a core has
 * drawn on one: a context stays on its canvas. */
int rl_gpu_offer(const char *target);

/* 1 when the core draws with the context it was offered. Valid after
 * rl_load_game. */
int rl_gpu_active(void);

/* While the core draws with the context, each picture it presents is copied
 * to the canvas, which then holds rl_video_width() by rl_video_height()
 * pixels, right side up, until the next frame runs; rl_video_data gives
 * NULL. With 1, the picture is also read back into memory, where
 * rl_video_data finds it as it would for a core that draws in software: it
 * costs a read from the graphics card every frame, and is what a test that
 * compares pictures uses. 0 by default. */
void rl_gpu_set_readback(int enabled);

/* 1 while the browser has taken the context away. Frames still run, and
 * nothing is drawn. When the browser gives it back, the next frame first
 * asks the core to rebuild what it had on the card; where the card gives no
 * room to draw in any more, the game ends (rl_ended). */
int rl_gpu_lost(void);

/* How many times the context came back after being lost. */
unsigned rl_gpu_restores(void);

/* Names of the functions the core asked for that this browser does not
 * offer, separated by spaces; "" when none was missing. A core usually asks
 * for many it can do without. */
const char *rl_gpu_missing_functions(void);

/* Bytes the core has copied into buffers on the card by mapping them, since
 * the module started. WebGL has no mapped buffers: each map is memory of the
 * module's, copied whole when it is unmapped, and a core that maps more than
 * it writes pays for the rest. */
double rl_gpu_mapped_bytes(void);

/* ---- sound ------------------------------------------------------------- */

/* The samples of the last rl_run_frame: interleaved stereo, signed 16-bit,
 * at rl_sample_rate(). Valid until the next frame runs. */
const int16_t *rl_audio_data(void);
size_t rl_audio_frames(void);
/* Sample frames the queue could not hold since the game was loaded. */
size_t rl_audio_overflowed(void);

/* ---- what the core says about itself and the game ---------------------- */

const char *rl_library_name(void);
const char *rl_library_version(void);
const char *rl_valid_extensions(void);
int rl_need_fullpath(void);
double rl_fps(void);
double rl_sample_rate(void);
/* The usual size of the picture, and of the largest one the core presents, as
 * they are shown: a picture the host turns has its width and height turned. */
unsigned rl_base_width(void);
unsigned rl_base_height(void);
unsigned rl_max_width(void);
unsigned rl_max_height(void);
float rl_aspect_ratio(void);
/* RETRO_REGION_NTSC or RETRO_REGION_PAL. */
unsigned rl_region(void);

/* ---- state and memory -------------------------------------------------- */

size_t rl_state_size(void);
/* Each returns 1 on success. A core may report more room than a state fills:
 * rl_state_save clears the buffer first, so the bytes the core leaves
 * untouched are zero and two machines in the same state give the same
 * bytes. */
int rl_state_save(void *buffer, size_t size);
int rl_state_load(const void *buffer, size_t size);
/* A summary of the machine's state: FNV-1a, 64 bits, over the bytes the core
 * serializes, written as two 32-bit halves, the low one first. Two machines
 * in the same state give the same summary only if the core's state is
 * complete and its bytes are stable; the determinism test says whether they
 * are. Returns 0 when the core cannot serialize. */
int rl_state_hash(uint32_t *halves);

/* A memory region the core exposes (RETRO_MEMORY_SAVE_RAM and the others).
 * NULL and 0 when the core has none. */
void *rl_memory_data(unsigned id);
size_t rl_memory_size(unsigned id);

/* What the core should assume about the states it is asked for
 * (enum retro_savestate_context). The default is the normal context. */
void rl_set_savestate_context(int context);

/* 1 while the states asked for are taken and loaded back within the same
 * run, as rollback and run-ahead do; 0 (the default) for states that are
 * kept. Some cores leave out of a kept state what they can rebuild, sound
 * buffers for instance, and then the frames after a load are not the frames
 * that followed the save: a core told the states are short-lived saves all
 * of it. */
void rl_set_fast_savestates(int enabled);

/* ---- the calendar clock ------------------------------------------------ */

/* The time the game is loaded at, for a core that emulates a clock: seconds
 * since 1970-01-01 UTC (a double holds whole seconds exactly), nanoseconds
 * past them, and how many seconds east of UTC the emulated local clock is.
 * Call before rl_init: a core may ask for the clock as it starts. Two
 * instances given the same start time start with the same clock. Without this
 * call the core is refused a calendar clock and does what it did before
 * frontends offered one, which for most cores is to read the computer's. */
void rl_set_start_time(double seconds, int32_t nanoseconds, int32_t utc_offset);

/* 1 to hold the clock: the core is refused the current time and advances the
 * start time by emulated time alone, as a netplay session and an input
 * replay need. 0 (the default) lets it read the current time, which is the
 * start time plus the real time gone by since rl_set_start_time. */
void rl_set_clock_held(int held);

/* The time zone of the clock: seconds east of UTC in standard time, and the
 * IANA name ("Europe/London"), or NULL or "" when it is not known. Without
 * this call the core is told the zone is unknown. */
void rl_set_time_zone(int32_t standard_offset, const char *name);

/* ---- options ----------------------------------------------------------- */

unsigned rl_option_count(void);
const char *rl_option_key(unsigned index);
/* The definition as the core gave it: "Description; first|second|third". */
const char *rl_option_spec(unsigned index);
const char *rl_option_value(unsigned index);
/* Sets an option, before rl_init too: the value of a key the core has not
 * declared is kept, and is the option's once it does. A core that runs sees
 * the change when it next asks. Returns 1, and 0 with no key or no value, or
 * when the host has no room for another key. */
int rl_set_option(const char *key, const char *value);

/* ---- discs ------------------------------------------------------------- */

/* A core that holds several discs (a playlist names them) gives the host its
 * disc interface; with none, each of these says so and does nothing. */

/* How many discs the core holds; 0 for a core with no disc interface. */
unsigned rl_disc_count(void);
/* The disc in the drive, from 0; -1 for a core with no disc interface. */
int rl_disc_index(void);
/* 1 while the drive's tray is open. */
int rl_disc_ejected(void);
/* Puts disc `index` (from 0) in the drive as a player does: the tray opens,
 * the disc changes, the tray closes. A loaded game only. Returns 1 when the
 * core took the disc; with 0 the drive is as it was. */
int rl_disc_swap(unsigned index);
/* 1 when the core can be told, before its game loads, the disc to start on. */
int rl_disc_can_start_on(void);
/* Names the disc the next rl_load_game starts on: its index (from 0) and its
 * path, which the core checks against the playlist. Returns 1 when the core
 * can take it; with 0, the embedding program swaps once the game is loaded.
 * A core may start on its first disc all the same, when the path is not the
 * playlist's: rl_disc_index says which one is in. The path is copied. */
int rl_disc_set_initial(unsigned index, const char *path);

/* ---- the debugger ------------------------------------------------------
 *
 * Memory is answered here, from the memory map the core declared or, with
 * none, from the blocks retro_get_memory_data gives. The processors, running
 * in pieces of a frame, breakpoints, the disassembly, the instruction log
 * and the call stack come from the core, through the retrolab.debug
 * families of libretrolab.h, when it offers them for the loaded game.
 * spec/debug.md says what each promises.
 *
 * Addresses and lengths that may pass 32 bits are doubles: exact to 2^53. */

/* The families a loaded game has (rl_debug_families). */
#define RL_DEBUG_MEMORY (1u << 0) /* memory regions, from the map or the blocks */
#define RL_DEBUG_CPU    (1u << 1) /* retrolab.debug.cpu */
#define RL_DEBUG_EXEC   (1u << 2) /* retrolab.debug.exec */
#define RL_DEBUG_BREAK  (1u << 3) /* retrolab.debug.break */
#define RL_DEBUG_DISASM (1u << 4) /* retrolab.debug.disasm */
#define RL_DEBUG_LOG    (1u << 5) /* retrolab.debug.log */
#define RL_DEBUG_CALLS  (1u << 6) /* retrolab.debug.calls */

unsigned rl_debug_families(void);
/* The families the core offered with a table of another size or version
 * than it was asked for: not used, and a conformance failure. */
unsigned rl_debug_refused(void);

/* A region's facts (rl_debug_region_flags). */
#define RL_REGION_WRITABLE   (1u << 0)
#define RL_REGION_SYSTEM_RAM (1u << 1)
#define RL_REGION_SAVE_RAM   (1u << 2)
#define RL_REGION_VIDEO_RAM  (1u << 3)
#define RL_REGION_ADDRESSED  (1u << 4) /* its start is an address of the console */
#define RL_REGION_BIG_ENDIAN (1u << 5)

/* The regions: each descriptor of the map that has memory behind it, in the
 * core's order, or the blocks of retro_get_memory_data (RAM, SRAM, VRAM,
 * RTC) of a core that declared no map. Their names are the map's address
 * spaces, or the kind of memory when it names none. */
unsigned rl_debug_region_count(void);
const char *rl_debug_region_name(unsigned index);
double rl_debug_region_start(unsigned index);
double rl_debug_region_length(unsigned index);
unsigned rl_debug_region_flags(unsigned index);
/* A region's bytes from `offset`, read or written; neither passes its end.
 * Return the bytes done. A write to a region that is not writable does
 * nothing. */
size_t rl_debug_region_read(unsigned index, double offset, void *buffer, size_t length);
size_t rl_debug_region_write(unsigned index, double offset, const void *buffer, size_t length);
/* Memory by the console's addresses, through the map: each byte from the
 * first descriptor that maps it; a byte none maps reads as 0. Returns the
 * bytes that were mapped. Not the processor's bus: no register of the
 * hardware is there, and a bank the map does not describe is not either. */
size_t rl_debug_memory_read(double address, void *buffer, size_t length);

/* retrolab.debug.cpu. Strings are the core's, valid while the game is
 * loaded; flags are the RETROLAB_CPU_ and RETROLAB_REGISTER_ ones. */
unsigned rl_debug_cpu_count(void);
const char *rl_debug_cpu_name(unsigned cpu);
const char *rl_debug_cpu_architecture(unsigned cpu);
unsigned rl_debug_cpu_address_bits(unsigned cpu);
unsigned rl_debug_cpu_flags(unsigned cpu);
unsigned rl_debug_register_count(unsigned cpu);
const char *rl_debug_register_name(unsigned cpu, unsigned reg);
const char *rl_debug_register_group(unsigned cpu, unsigned reg);
unsigned rl_debug_register_bits(unsigned cpu, unsigned reg);
unsigned rl_debug_register_flags(unsigned cpu, unsigned reg);
unsigned rl_debug_field_count(unsigned cpu, unsigned reg);
const char *rl_debug_field_name(unsigned cpu, unsigned reg, unsigned field);
unsigned rl_debug_field_low_bit(unsigned cpu, unsigned reg, unsigned field);
unsigned rl_debug_field_bits(unsigned cpu, unsigned reg, unsigned field);
/* A register's value in two 32-bit halves, low first. Returns 1 when the
 * register holds a value now. */
int rl_debug_register_read(unsigned cpu, unsigned reg, uint32_t *halves);
int rl_debug_register_write(unsigned cpu, unsigned reg, uint32_t low, uint32_t high);
/* The address of the processor's next instruction, or -1. */
double rl_debug_next_instruction(unsigned cpu);
/* Memory as the processor's bus maps it, with no effect a program's access
 * has. Return the bytes done. */
size_t rl_debug_bus_read(unsigned cpu, double address, void *buffer, size_t length);
size_t rl_debug_bus_write(unsigned cpu, double address, const void *buffer, size_t length);

/* retrolab.debug.exec. rl_debug_run runs as `mode` asks (RETROLAB_EXEC_RUN,
 * _STEP, _FINISH_FRAME), at most `budget` instructions (0: no limit but the
 * frame's end), and returns why it stopped (RETROLAB_EXEC_FRAME_END ...), or
 * 0 when the core offers no such running. From a frame's boundary it starts
 * a frame as rl_run_frame does. While a frame is stopped in the middle,
 * rl_run_frame and its kin finish it through the core's run before anything
 * else, and a state is taken or loaded only when rl_debug_exec_flags says
 * RETROLAB_EXEC_STATE_MID_FRAME; a state loaded ends the stop. */
unsigned rl_debug_exec_flags(void);
int rl_debug_run(int mode, unsigned cpu, double budget);
int rl_debug_mid_frame(void);
unsigned rl_debug_result_cpu(void);
double rl_debug_result_address(void);
double rl_debug_result_executed(void);
unsigned rl_debug_result_breakpoint(void);
unsigned rl_debug_result_access(void);
double rl_debug_result_accessed(void);

/* retrolab.debug.break. The list is six 32-bit words a breakpoint: the
 * processor, the kinds (RETROLAB_BREAK_), the first address in two halves,
 * low first, and the last address the same way. Returns 1 when the core
 * took the list; with 0 it keeps the one it had. */
unsigned rl_debug_break_kinds(unsigned cpu);
int rl_debug_set_breakpoints(const uint32_t *words, unsigned count);

/* retrolab.debug.disasm. rl_debug_disassemble decodes up to `count`
 * instructions (at most 256) from `address` and returns how many; each is
 * read with the rl_debug_instruction_* functions until the next call. */
unsigned rl_debug_disassemble(unsigned cpu, double address, unsigned count);
double rl_debug_instruction_address(unsigned index);
unsigned rl_debug_instruction_size(unsigned index);
const char *rl_debug_instruction_text(unsigned index);

/* retrolab.debug.log. A logged instruction is 32 bytes, eight 32-bit words:
 * its address in two halves, low first; its size; its mode (the core's
 * number for how the processor decoded it); and its first 16 bytes, in
 * memory order. rl_debug_log_arm starts a log of the last `entries`
 * instructions of a processor, empty (0 stops it); rl_debug_log_read copies
 * the oldest the log holds, at most `count`, into `buffer` (room for `count`
 * of them, from rl_alloc), lets them go and returns how many, and
 * rl_debug_log_lost says how many that read found the log had let go unread,
 * because it was full. rl_debug_log_decode writes the lines of `count`
 * logged instructions (at most 256) and returns how many, each read with the
 * rl_debug_instruction_* functions until the next call of it or of
 * rl_debug_disassemble. */
unsigned rl_debug_log_capacity(unsigned cpu);
int rl_debug_log_arm(unsigned cpu, unsigned entries);
unsigned rl_debug_log_read(unsigned cpu, void *buffer, unsigned count);
double rl_debug_log_lost(void);
unsigned rl_debug_log_decode(unsigned cpu, const void *entries, unsigned count);

/* retrolab.debug.calls. rl_debug_calls_follow starts following the calls of
 * a processor (`on` 1), or stops (0); rl_debug_call_stack returns how many
 * frames it is in, and keeps the 256 innermost, read with the
 * rl_debug_frame_* functions, innermost first, until the next call. A
 * frame's kind is RETROLAB_FRAME_CALL or _INTERRUPT. */
int rl_debug_calls_follow(unsigned cpu, int on);
unsigned rl_debug_call_stack(unsigned cpu);
double rl_debug_frame_call(unsigned index);
double rl_debug_frame_target(unsigned index);
double rl_debug_frame_return(unsigned index);
double rl_debug_frame_stack(unsigned index);
unsigned rl_debug_frame_kind(unsigned index);

/* ---- what the core asked of the host ----------------------------------- */

/* Each request the core made, once: its number (RETRO_ENVIRONMENT_), how many
 * times it came, and how the host answered it the first time. */
unsigned rl_env_count(void);
unsigned rl_env_command(unsigned index);
unsigned rl_env_calls(unsigned index);
int rl_env_result(unsigned index);

/* The last message the core asked the frontend to show since the last frame
 * started, or as its game loaded; NULL when it asked for none. What it said of
 * a game it refused, or as one went, is there until the next one loads. */
const char *rl_last_message(void);

/* 1 once the core asked for its game to be ended
 * (RETRO_ENVIRONMENT_SHUTDOWN): the game is over, or it cannot go on, and
 * rl_last_message has what the core said of it, if anything. No frame runs
 * after that; what is left to do is to read the save memory and unload the
 * game. A core that asks while its game loads refused it: rl_load_game then
 * returns 0. */
int rl_ended(void);

/* Log lines at or above this level are written to stderr (enum
 * retro_log_level; the default is RETRO_LOG_WARN). */
void rl_set_log_level(int level);

#ifdef __cplusplus
}
#endif

#endif
