/*
 * rl_host: the layer that is linked into a module with one libretro core and
 * answers it, for the program that runs the module. See rl_host.h for what it
 * offers.
 *
 * SPDX-License-Identifier: MIT
 */
#include "rl_host.h"

#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "libretro.h"
#include "libretrolab.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define RL_API EMSCRIPTEN_KEEPALIVE
#else
#define RL_API
#endif

/* Drawing with the graphics card is compiled in only where the link asks for
 * it (RL_HOST_GPU): it brings the WebGL library into the module, which a core
 * that draws in software has no use for. */
#if defined(__EMSCRIPTEN__) && defined(RL_HOST_GPU)
#define RL_GPU 1
#include <emscripten/html5.h>
#include <GLES3/gl3.h>
#endif

/* Room for the samples of one frame. A core at 48 kHz and 50 frames a second
 * produces 960; the rest is margin for cores that deliver in uneven bursts. */
#define RL_AUDIO_CAPACITY 16384
#define RL_ENV_LOG_CAPACITY 128
#define RL_MAX_OPTIONS 256
#define RL_MAX_CONTENT_OVERRIDES 16
#define RL_GPU_MISSING_CAPACITY 4096
/* One bit for each RETROK_ code. */
#define RL_KEY_WORDS ((RETROK_LAST + 31) / 32)
/* Key events held for the next frame: a hand types far fewer in a frame; one
 * past them is dropped, its key's state still latched. */
#define RL_KEY_EVENT_CAPACITY 64
/* The instructions one call of the disassembler hands out at most. */
#define RL_MAX_INSTRUCTIONS 256
/* The frames of a call stack the host keeps, the innermost. */
#define RL_MAX_FRAMES 256

/* rl_host.h gives the embedding program a logged instruction as eight
 * 32-bit words, which is the structure's own layout: the buffer it passes is
 * handed to the core as it is. */
_Static_assert(sizeof(struct retrolab_logged_instruction) == 32,
      "a logged instruction is 32 bytes, with no padding");

struct rl_option {
   char *key;
   char *spec;  /* "Description; first|second|third", as the core gave it */
   char *value; /* the value in force */
};

struct rl_env_entry {
   unsigned command;
   unsigned calls;
   int result;
};

/* What a core says about the games of some extensions, when it differs from
 * what it says for all of them. */
struct rl_content_override {
   char *extensions; /* "nes|fds|unf" */
   bool need_fullpath;
   bool persistent_data;
};

static struct {
   bool initialized;
   bool game_loaded;

   struct retro_system_info system;
   struct retro_system_av_info av;
   enum retro_pixel_format pixel_format;
   void *game_data;
   struct rl_content_override content[RL_MAX_CONTENT_OVERRIDES];
   unsigned content_count;
   struct retro_game_info_ext game_ext;
   char *game_path;
   char *game_dir;
   char *game_name;
   char *game_extension;

   /* picture */
   uint32_t *frame;
   size_t frame_capacity; /* in pixels */
   bool frame_held; /* the last picture is in `frame`: one drawn with the
                     * card is only on the canvas, unless it is read back */
   unsigned frame_width;
   unsigned frame_height;
   bool frame_fresh;
   /* The quarter turns, counter-clockwise, a core asked its picture to be
    * shown with (RETRO_ENVIRONMENT_SET_ROTATION): a vertical arcade game is
    * drawn on its side. The host hands the picture turned upright. */
   unsigned rotation;
   /* Where a picture to be turned is converted first. */
   uint32_t *unturned;
   size_t unturned_capacity; /* in pixels */

   /* drawing with the graphics card */
   struct {
      char *target;      /* the canvas, as the embedding program registered it */
      bool active;       /* the core draws with the context it was given */
      bool readback;     /* each picture is also read into memory */
      bool lost;         /* the browser has taken the context away */
      bool restored;     /* and given it back: the next frame rebuilds first */
      unsigned restores;
      struct retro_hw_render_callback core; /* what the core asked for */
      char missing[RL_GPU_MISSING_CAPACITY];
#ifdef RL_GPU
      EMSCRIPTEN_WEBGL_CONTEXT_HANDLE context;
      /* Where the core draws: the target its get_current_framebuffer names. */
      GLuint target_framebuffer, target_color, target_depth;
      unsigned target_width, target_height;
      unsigned canvas_width, canvas_height;
#endif
   } gpu;

   /* sound */
   int16_t audio[RL_AUDIO_CAPACITY * 2];
   size_t audio_frames;
   size_t audio_overflowed;

   /* input */
   uint32_t input_next[RL_MAX_PORTS];
   uint32_t input_latched[RL_MAX_PORTS];
   /* each port's two sticks, x then y */
   int16_t analog_next[RL_MAX_PORTS][2][2];
   int16_t analog_latched[RL_MAX_PORTS][2][2];
   /* the keyboard: one bit a RETROK_ code, and the events a core that gave a
    * keyboard callback is called with as the next frame starts */
   uint32_t keys_next[RL_KEY_WORDS];
   uint32_t keys_latched[RL_KEY_WORDS];
   retro_keyboard_event_t keyboard_event;
   struct rl_key_event {
      bool down;
      unsigned keycode;
      uint32_t character;
      uint16_t modifiers;
   } key_events[RL_KEY_EVENT_CAPACITY];
   unsigned key_event_count;
   /* the mouse, on port 0: the motion and wheel steps added up for the next
    * frame, and the frame's own */
   struct rl_mouse {
      int32_t dx, dy, vertical, horizontal;
      uint32_t buttons;
   } mouse_next, mouse_latched;
   /* the pointer, on port 0: where a finger or the mouse is on the picture */
   struct rl_pointer {
      int32_t x, y;
      bool down;
   } pointer_next, pointer_latched;
   /* what is plugged into each port, where the embedding program said; and
    * the kinds of controller the core offers for one */
   struct rl_port {
      bool chosen;
      unsigned device;
      struct rl_port_kind {
         unsigned id;
         char *name;
      } *kinds;
      unsigned kind_count;
   } ports[RL_MAX_PORTS];

   /* the frame in progress */
   bool presenting;
   enum retro_execution_phase phase;
   uint32_t frame_count;
   int savestate_context;
   bool fast_savestates;

   /* where a state is written to be summarised */
   uint8_t *hash_buffer;
   size_t hash_capacity;

   /* options */
   struct rl_option options[RL_MAX_OPTIONS];
   unsigned option_count;
   bool options_changed;

   /* what the core asked for */
   struct rl_env_entry env[RL_ENV_LOG_CAPACITY];
   unsigned env_count;

   /* the core's disc interface, when it gave one */
   struct {
      bool given;    /* a disc interface, basic or extended */
      bool extended; /* the extended one, which can be told the disc to start on */
      struct retro_disk_control_ext_callback core; /* a basic one fills its first part */
      bool initial_pending;
      unsigned initial_index;
      char *initial_path;
   } disc;

   /* the calendar clock */
   bool clock_set;
   bool clock_held;
   struct retro_calendar_time clock_start;
   struct timespec clock_real_at_start;
   bool zone_set;
   struct retro_calendar_zone zone;

   /* the debugger: the core's door to its extensions, the interfaces asked
    * through it for the loaded game, the memory map the core declared, and
    * a frame stopped in the middle */
   struct {
      retro_get_proc_address_t get_proc_address;
      const struct retrolab_debug_cpu_v1 *cpu;
      const struct retrolab_debug_exec_v1 *exec;
      const struct retrolab_debug_break_v1 *breaks;
      const struct retrolab_debug_disasm_v1 *disasm;
      const struct retrolab_debug_log_v1 *log;
      const struct retrolab_debug_calls_v1 *calls;
      struct retrolab_instruction instructions[RL_MAX_INSTRUCTIONS];
      unsigned instruction_count;
      uint64_t log_lost; /* what the last read of a log said it had let go */
      struct retrolab_call_frame frames[RL_MAX_FRAMES];
      unsigned frame_count;
      unsigned refused; /* RL_DEBUG_ families whose table said another size or version */
      struct retro_memory_descriptor *descriptors;
      char **addrspaces;
      unsigned descriptor_count;
      bool mid_frame;
      struct retrolab_exec_result result;
   } debug;

   char *system_dir;
   char *save_dir;
   char *message;
   bool message_spent; /* its game was refused, or went: the next one to load drops it */
   bool ended; /* the core asked for its game to be ended */
   int log_level;
} host = { .pixel_format = RETRO_PIXEL_FORMAT_0RGB1555, .log_level = RETRO_LOG_WARN };

static void keep_memory_map(const struct retro_memory_map *map);
static void keep_port_kinds(const struct retro_controller_info *info);
static void debug_attach(void);
static void debug_forget_game(void);

static char *copy_string(const char *text)
{
   size_t length;
   char *copy;
   if (!text)
      return NULL;
   length = strlen(text) + 1;
   copy = (char *)malloc(length);
   if (copy)
      memcpy(copy, text, length);
   return copy;
}

static void replace_string(char **slot, const char *text)
{
   free(*slot);
   *slot = copy_string(text);
}

/* What was said of a game that was refused, or that went. */
static void drop_spent_message(void)
{
   if (!host.message_spent)
      return;
   replace_string(&host.message, NULL);
   host.message_spent = false;
}

/* ---- the request log ---------------------------------------------------- */

static bool note_env(unsigned command, int result, bool answer)
{
   unsigned i;
   for (i = 0; i < host.env_count; i++) {
      if (host.env[i].command == command) {
         host.env[i].calls++;
         return answer;
      }
   }
   if (host.env_count < RL_ENV_LOG_CAPACITY) {
      host.env[host.env_count].command = command;
      host.env[host.env_count].calls = 1;
      host.env[host.env_count].result = result;
      host.env_count++;
   }
   return answer;
}

#define ANSWERED(command) note_env((command), RL_ENV_ANSWERED, true)
#define DECLINED(command) note_env((command), RL_ENV_DECLINED, false)

/* ---- options ------------------------------------------------------------ */

static struct rl_option *find_option(const char *key)
{
   unsigned i;
   for (i = 0; i < host.option_count; i++)
      if (strcmp(host.options[i].key, key) == 0)
         return &host.options[i];
   return NULL;
}

/* The first value of "Description; first|second|third" is the default. */
static char *default_of(const char *spec)
{
   const char *start = strstr(spec, "; ");
   const char *end;
   size_t length;
   char *value;
   if (!start)
      return copy_string("");
   start += 2;
   end = strchr(start, '|');
   length = end ? (size_t)(end - start) : strlen(start);
   value = (char *)malloc(length + 1);
   if (value) {
      memcpy(value, start, length);
      value[length] = '\0';
   }
   return value;
}

static void declare_options(const struct retro_variable *variables)
{
   for (; variables && variables->key; variables++) {
      struct rl_option *option = find_option(variables->key);
      if (!variables->value)
         continue;
      if (!option) {
         if (host.option_count == RL_MAX_OPTIONS)
            return;
         option = &host.options[host.option_count++];
         option->key = copy_string(variables->key);
         option->spec = NULL;
         option->value = NULL;
      }
      replace_string(&option->spec, variables->value);
      /* A value the embedding program set before the core declared the option
       * stays; otherwise the core's default applies. */
      if (!option->value)
         option->value = default_of(variables->value);
   }
}

/* ---- the game file ------------------------------------------------------ */

static bool extension_listed(const char *list, const char *extension)
{
   size_t length = strlen(extension);
   const char *at = list;
   while (at && *at) {
      const char *end = strchr(at, '|');
      size_t span = end ? (size_t)(end - at) : strlen(at);
      if (span == length && strncmp(at, extension, length) == 0)
         return true;
      at = end ? end + 1 : NULL;
   }
   return false;
}

/* Splits "/games/Some Game.NES" into "/games", "Some Game" and "nes". */
static void split_path(const char *path, char **dir, char **name, char **extension)
{
   const char *slash = strrchr(path, '/');
   const char *base = slash ? slash + 1 : path;
   const char *dot = strrchr(base, '.');
   size_t i;
   *dir = copy_string(slash ? path : "");
   if (*dir && slash)
      (*dir)[slash - path] = '\0';
   *name = copy_string(base);
   if (*name && dot)
      (*name)[dot - base] = '\0';
   *extension = copy_string(dot ? dot + 1 : "");
   for (i = 0; *extension && (*extension)[i]; i++)
      if ((*extension)[i] >= 'A' && (*extension)[i] <= 'Z')
         (*extension)[i] = (char)((*extension)[i] - 'A' + 'a');
}

static const struct rl_content_override *override_for(const char *extension)
{
   unsigned i;
   for (i = 0; i < host.content_count; i++)
      if (extension_listed(host.content[i].extensions, extension))
         return &host.content[i];
   return NULL;
}

static void declare_content_overrides(const struct retro_system_content_info_override *list)
{
   for (; list && list->extensions && host.content_count < RL_MAX_CONTENT_OVERRIDES; list++) {
      struct rl_content_override *slot = &host.content[host.content_count++];
      slot->extensions = copy_string(list->extensions);
      slot->need_fullpath = list->need_fullpath;
      slot->persistent_data = list->persistent_data;
   }
}

/* ---- callbacks the core calls ------------------------------------------- */

static void RETRO_CALLCONV on_log(enum retro_log_level level, const char *format, ...)
{
   static const char *const names[] = { "debug", "info", "warn", "error" };
   va_list arguments;
   if ((int)level < host.log_level)
      return;
   fprintf(stderr, "[core %s] ", level <= RETRO_LOG_ERROR ? names[level] : "log");
   va_start(arguments, format);
   vfprintf(stderr, format, arguments);
   va_end(arguments);
}

/* ---- the calendar clock ------------------------------------------------- */

static bool RETRO_CALLCONV on_calendar_start(struct retro_calendar_time *time)
{
   if (!time || !host.clock_set)
      return false;
   *time = host.clock_start;
   return true;
}

static bool RETRO_CALLCONV on_calendar_now(struct retro_calendar_time *time)
{
   struct timespec real;
   int64_t nanoseconds;
   if (!time || !host.clock_set || host.clock_held)
      return false;
   if (clock_gettime(CLOCK_REALTIME, &real) != 0)
      return false;
   nanoseconds = (int64_t)host.clock_start.nsec + (int64_t)(real.tv_nsec - host.clock_real_at_start.tv_nsec);
   time->sec = host.clock_start.sec + (int64_t)(real.tv_sec - host.clock_real_at_start.tv_sec);
   if (nanoseconds < 0) {
      nanoseconds += 1000000000;
      time->sec--;
   } else if (nanoseconds >= 1000000000) {
      nanoseconds -= 1000000000;
      time->sec++;
   }
   time->nsec = (int32_t)nanoseconds;
   time->utc_offset = host.clock_start.utc_offset;
   return true;
}

static bool RETRO_CALLCONV on_calendar_zone(struct retro_calendar_zone *zone)
{
   if (!zone || !host.zone_set)
      return false;
   *zone = host.zone;
   return true;
}

/* Room in memory for a picture of width by height pixels. */
static bool frame_room(unsigned width, unsigned height)
{
   uint32_t *grown;
   if ((size_t)width * height <= host.frame_capacity)
      return true;
   grown = (uint32_t *)realloc(host.frame, (size_t)width * height * sizeof(uint32_t));
   if (!grown)
      return false;
   host.frame = grown;
   host.frame_capacity = (size_t)width * height;
   return true;
}

/* Room for a picture converted before it is turned. */
static bool unturned_room(unsigned width, unsigned height)
{
   uint32_t *grown;
   if ((size_t)width * height <= host.unturned_capacity)
      return true;
   grown = (uint32_t *)realloc(host.unturned, (size_t)width * height * sizeof(uint32_t));
   if (!grown)
      return false;
   host.unturned = grown;
   host.unturned_capacity = (size_t)width * height;
   return true;
}

/* Whether the turns the core asked for lay the picture on its side: a quarter
 * or three quarter turns. */
static bool turned_sideways(void)
{
   return (host.rotation & 1) != 0;
}

/* Whether the picture is handed that way. One drawn with the graphics card is
 * handed as it is drawn. */
static bool shown_sideways(void)
{
   return turned_sideways() && !host.gpu.active;
}

/* A size or a shape the core changes while its game runs. libretro keeps the
 * largest size as it was; a core that names a larger one all the same is
 * believed, since its pictures would not fit the old one. */
static void take_geometry(const struct retro_game_geometry *given)
{
   unsigned width = host.av.geometry.max_width, height = host.av.geometry.max_height;
   host.av.geometry = *given;
   if (host.av.geometry.max_width < width)
      host.av.geometry.max_width = width;
   if (host.av.geometry.max_height < height)
      host.av.geometry.max_height = height;
}

/* Turns a converted picture of width by height pixels by the quarter turns
 * the core asked for, counter-clockwise, into the picture the host hands. */
static void turn_picture(const uint32_t *in, unsigned width, unsigned height)
{
   unsigned x, y;
   uint32_t *out = host.frame;
   switch (host.rotation) {
      case 1: /* a quarter turn: the right edge comes to the top */
         for (y = 0; y < height; y++)
            for (x = 0; x < width; x++)
               out[(size_t)(width - 1 - x) * height + y] = in[(size_t)y * width + x];
         break;
      case 2: /* a half turn */
         for (y = 0; y < height; y++)
            for (x = 0; x < width; x++)
               out[(size_t)(height - 1 - y) * width + (width - 1 - x)] = in[(size_t)y * width + x];
         break;
      default: /* three quarter turns: the left edge comes to the top */
         for (y = 0; y < height; y++)
            for (x = 0; x < width; x++)
               out[(size_t)x * height + (height - 1 - y)] = in[(size_t)y * width + x];
         break;
   }
   host.frame_width = turned_sideways() ? height : width;
   host.frame_height = turned_sideways() ? width : height;
}

/* ---- drawing with the graphics card ------------------------------------- */

/* A core that draws with the card asks for a context of a kind and version.
 * The host offers WebGL 2, which is OpenGL ES 3.0: the core draws into a
 * target of the host's (a framebuffer with a colour texture, and the depth
 * and stencil it asked for), and each picture it presents is copied from
 * there to the canvas, cut to the picture's size and right side up. The
 * canvas then holds exactly the picture, which the embedding program can
 * take as an image without knowing how the core drew it. */

static bool gpu_can_offer(void)
{
#ifdef RL_GPU
   return host.gpu.target != NULL;
#else
   return false;
#endif
}

#ifdef RL_GPU
/* Bytes copied into buffers by unmapping them (rl_gl.js, linked beside the
 * graphics support). */
extern double rl_gl_mapped_bytes(void);

static bool name_listed(const char *list, const char *name)
{
   size_t length = strlen(name);
   const char *at = list;
   while ((at = strstr(at, name)) != NULL) {
      bool starts = at == list || at[-1] == ' ';
      bool ends = at[length] == '\0' || at[length] == ' ';
      if (starts && ends)
         return true;
      at += length;
   }
   return false;
}

static void note_missing_function(const char *symbol)
{
   size_t used = strlen(host.gpu.missing);
   size_t length = strlen(symbol);
   if (name_listed(host.gpu.missing, symbol) || used + length + 2 > sizeof(host.gpu.missing))
      return;
   if (used)
      host.gpu.missing[used++] = ' ';
   memcpy(host.gpu.missing + used, symbol, length + 1);
}

static uintptr_t RETRO_CALLCONV on_gpu_framebuffer(void)
{
   return host.gpu.target_framebuffer;
}

static retro_proc_address_t RETRO_CALLCONV on_gpu_proc_address(const char *symbol)
{
   void *address = symbol ? emscripten_webgl_get_proc_address(symbol) : NULL;
   if (!address && symbol)
      note_missing_function(symbol);
   /* In WebAssembly a function pointer is an index into the function table,
    * the size of any other pointer. */
   return (retro_proc_address_t)(uintptr_t)address;
}

/* Room in the target for a picture of width by height; the target only
 * grows. It may run while a frame of the core is in progress (a core that
 * changes its size), so what it binds is put back. */
static bool gpu_target_room(unsigned width, unsigned height)
{
   GLint texture = 0, renderbuffer = 0, draw = 0, read = 0, unpack = 0;
   GLenum status;
   bool stencil = host.gpu.core.stencil;
   bool depth = host.gpu.core.depth || stencil;

   if (width < 1)
      width = 1;
   if (height < 1)
      height = 1;
   if (host.gpu.target_framebuffer && width <= host.gpu.target_width && height <= host.gpu.target_height)
      return true;
   if (width < host.gpu.target_width)
      width = host.gpu.target_width;
   if (height < host.gpu.target_height)
      height = host.gpu.target_height;

   glGetIntegerv(GL_TEXTURE_BINDING_2D, &texture);
   glGetIntegerv(GL_RENDERBUFFER_BINDING, &renderbuffer);
   glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &draw);
   glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &read);
   glGetIntegerv(GL_PIXEL_UNPACK_BUFFER_BINDING, &unpack);
   /* With a buffer bound here, glTexImage2D would read the new texture's
    * contents from it. */
   glBindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);

   if (!host.gpu.target_framebuffer) {
      glGenFramebuffers(1, &host.gpu.target_framebuffer);
      glGenTextures(1, &host.gpu.target_color);
      if (depth)
         glGenRenderbuffers(1, &host.gpu.target_depth);
   }
   glBindTexture(GL_TEXTURE_2D, host.gpu.target_color);
   glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, (GLsizei)width, (GLsizei)height, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
   glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
   glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
   glBindFramebuffer(GL_FRAMEBUFFER, host.gpu.target_framebuffer);
   glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, host.gpu.target_color, 0);
   if (depth) {
      glBindRenderbuffer(GL_RENDERBUFFER, host.gpu.target_depth);
      glRenderbufferStorage(GL_RENDERBUFFER, stencil ? GL_DEPTH24_STENCIL8 : GL_DEPTH_COMPONENT24, (GLsizei)width, (GLsizei)height);
      glFramebufferRenderbuffer(GL_FRAMEBUFFER, stencil ? GL_DEPTH_STENCIL_ATTACHMENT : GL_DEPTH_ATTACHMENT,
                                GL_RENDERBUFFER, host.gpu.target_depth);
   }
   status = glCheckFramebufferStatus(GL_FRAMEBUFFER);

   glBindTexture(GL_TEXTURE_2D, (GLuint)texture);
   glBindRenderbuffer(GL_RENDERBUFFER, (GLuint)renderbuffer);
   glBindFramebuffer(GL_DRAW_FRAMEBUFFER, (GLuint)draw);
   glBindFramebuffer(GL_READ_FRAMEBUFFER, (GLuint)read);
   glBindBuffer(GL_PIXEL_UNPACK_BUFFER, (GLuint)unpack);

   if (status != GL_FRAMEBUFFER_COMPLETE) {
      fprintf(stderr, "[host] the drawing target of %ux%u is not usable (0x%x)\n", width, height, (unsigned)status);
      return false;
   }
   host.gpu.target_width = width;
   host.gpu.target_height = height;
   return true;
}

/* The target's size: the largest picture the core says it may present. */
static void gpu_follow_geometry(void)
{
   unsigned width = host.av.geometry.max_width, height = host.av.geometry.max_height;
   if (!host.gpu.active || host.gpu.lost || !host.gpu.target_framebuffer)
      return;
   if (width < host.av.geometry.base_width)
      width = host.av.geometry.base_width;
   if (height < host.av.geometry.base_height)
      height = host.av.geometry.base_height;
   gpu_target_room(width, height);
}

/* Reverses the order of the rows of the picture in memory. */
static void flip_rows(uint32_t *pixels, unsigned width, unsigned height)
{
   unsigned top, x;
   for (top = 0; top < height / 2; top++) {
      uint32_t *a = pixels + (size_t)top * width;
      uint32_t *b = pixels + (size_t)(height - 1 - top) * width;
      for (x = 0; x < width; x++) {
         uint32_t swap = a[x];
         a[x] = b[x];
         b[x] = swap;
      }
   }
}

/* Copies the picture the core presented from the target to the canvas, and
 * into memory when asked to. Runs inside the core's frame: what it binds is
 * put back. */
static void gpu_present(unsigned width, unsigned height)
{
   GLint draw = 0, read = 0;
   GLboolean scissor;
   bool read_back;
   /* The canvas's first row is its bottom one. The core's first row is its
    * bottom one too when it draws with the bottom left origin. */
   bool bottom_first = host.gpu.core.bottom_left_origin;

   if (width > host.gpu.target_width)
      width = host.gpu.target_width;
   if (height > host.gpu.target_height)
      height = host.gpu.target_height;
   if (!width || !height)
      return;
   if (width != host.gpu.canvas_width || height != host.gpu.canvas_height) {
      emscripten_set_canvas_element_size(host.gpu.target, (int)width, (int)height);
      host.gpu.canvas_width = width;
      host.gpu.canvas_height = height;
   }

   glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &draw);
   glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &read);
   scissor = glIsEnabled(GL_SCISSOR_TEST);
   /* A blit is cut by the scissor box. */
   if (scissor)
      glDisable(GL_SCISSOR_TEST);
   glBindFramebuffer(GL_READ_FRAMEBUFFER, host.gpu.target_framebuffer);
   glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
   glBlitFramebuffer(0, 0, (GLint)width, (GLint)height,
                     0, bottom_first ? 0 : (GLint)height, (GLint)width, bottom_first ? (GLint)height : 0,
                     GL_COLOR_BUFFER_BIT, GL_NEAREST);

   read_back = host.gpu.readback && frame_room(width, height);
   if (read_back) {
      GLint pack = 0, alignment = 4, row_length = 0, skip_rows = 0, skip_pixels = 0;
      glGetIntegerv(GL_PIXEL_PACK_BUFFER_BINDING, &pack);
      glGetIntegerv(GL_PACK_ALIGNMENT, &alignment);
      glGetIntegerv(GL_PACK_ROW_LENGTH, &row_length);
      glGetIntegerv(GL_PACK_SKIP_ROWS, &skip_rows);
      glGetIntegerv(GL_PACK_SKIP_PIXELS, &skip_pixels);
      glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
      glPixelStorei(GL_PACK_ALIGNMENT, 4);
      glPixelStorei(GL_PACK_ROW_LENGTH, 0);
      glPixelStorei(GL_PACK_SKIP_ROWS, 0);
      glPixelStorei(GL_PACK_SKIP_PIXELS, 0);
      glReadPixels(0, 0, (GLsizei)width, (GLsizei)height, GL_RGBA, GL_UNSIGNED_BYTE, host.frame);
      glPixelStorei(GL_PACK_ALIGNMENT, alignment);
      glPixelStorei(GL_PACK_ROW_LENGTH, row_length);
      glPixelStorei(GL_PACK_SKIP_ROWS, skip_rows);
      glPixelStorei(GL_PACK_SKIP_PIXELS, skip_pixels);
      glBindBuffer(GL_PIXEL_PACK_BUFFER, (GLuint)pack);
      /* Memory holds the top row first. The alpha the core left is not part
       * of the picture. */
      if (bottom_first)
         flip_rows(host.frame, width, height);
      {
         size_t i, count = (size_t)width * height;
         for (i = 0; i < count; i++)
            host.frame[i] |= 0xff000000u;
      }
   }

   glBindFramebuffer(GL_DRAW_FRAMEBUFFER, (GLuint)draw);
   glBindFramebuffer(GL_READ_FRAMEBUFFER, (GLuint)read);
   if (scissor)
      glEnable(GL_SCISSOR_TEST);
   host.frame_width = width;
   host.frame_height = height;
   host.frame_held = read_back;
   host.frame_fresh = true;
}

static bool on_gpu_lost(int type, const void *reserved, void *user)
{
   (void)type;
   (void)reserved;
   (void)user;
   host.gpu.lost = true;
   /* Cancelling the default action is what lets the browser give it back. */
   return true;
}

static bool on_gpu_restored(int type, const void *reserved, void *user)
{
   (void)type;
   (void)reserved;
   (void)user;
   host.gpu.lost = false;
   host.gpu.restored = true;
   return true;
}

/* The browser gave the context back with nothing on the card: the host's
 * target went with the old one, and the extensions a context turned on are
 * off again. */
static void gpu_renew(void)
{
   host.gpu.restored = false;
   host.gpu.restores++;
   EM_ASM({
      var context = GL.contexts[$0];
      if (context) {
         context.initExtensionsDone = false;
         GL.initExtensions(context);
      }
   }, host.gpu.context);
   host.gpu.target_framebuffer = 0;
   host.gpu.target_color = 0;
   host.gpu.target_depth = 0;
}
#endif

static bool gpu_accept(struct retro_hw_render_callback *cb)
{
#ifdef RL_GPU
   EmscriptenWebGLContextAttributes attributes;
   bool es3 = cb && (cb->context_type == RETRO_HW_CONTEXT_OPENGLES3
      || (cb->context_type == RETRO_HW_CONTEXT_OPENGLES_VERSION && cb->version_major == 3 && cb->version_minor == 0));
   if (!host.gpu.target || !es3 || host.game_loaded)
      return false;
   if (!host.gpu.context) {
      emscripten_webgl_init_context_attributes(&attributes);
      attributes.majorVersion = 2;
      attributes.minorVersion = 0;
      /* The canvas only receives finished pictures: what the core draws
       * with is in the target. */
      attributes.alpha = false;
      attributes.depth = false;
      attributes.stencil = false;
      attributes.antialias = false;
      attributes.premultipliedAlpha = false;
      /* The canvas is not on the page: the embedding program takes the
       * picture from it when it wants one, a screenshot between two frames
       * too, and a browser may otherwise empty it once a task ends. */
      attributes.preserveDrawingBuffer = true;
      attributes.powerPreference = EM_WEBGL_POWER_PREFERENCE_HIGH_PERFORMANCE;
      attributes.enableExtensionsByDefault = true;
      host.gpu.context = emscripten_webgl_create_context(host.gpu.target, &attributes);
      if (!host.gpu.context)
         return false;
      emscripten_set_webglcontextlost_callback(host.gpu.target, NULL, false, on_gpu_lost);
      emscripten_set_webglcontextrestored_callback(host.gpu.target, NULL, false, on_gpu_restored);
   }
   /* Taken away since an earlier game had it, and not given back yet. */
   if (host.gpu.lost || emscripten_webgl_make_context_current(host.gpu.context) != EMSCRIPTEN_RESULT_SUCCESS)
      return false;
   if (host.gpu.restored)
      gpu_renew();
   cb->get_current_framebuffer = on_gpu_framebuffer;
   cb->get_proc_address = on_gpu_proc_address;
   host.gpu.core = *cb;
   host.gpu.active = true;
   return true;
#else
   (void)cb;
   return false;
#endif
}

/* Once the game is loaded: the target, and the core's own objects on the
 * card. libretro has a core build those only when context_reset is called.
 * False when the card holds no target of the size the core asks for: the core
 * is told of no context then, and has nothing to draw with. */
static bool gpu_start(void)
{
#ifdef RL_GPU
   host.gpu.target_width = 0;
   host.gpu.target_height = 0;
   host.gpu.canvas_width = 0;
   host.gpu.canvas_height = 0;
   if (!gpu_target_room(host.av.geometry.max_width > host.av.geometry.base_width ? host.av.geometry.max_width : host.av.geometry.base_width,
                        host.av.geometry.max_height > host.av.geometry.base_height ? host.av.geometry.max_height : host.av.geometry.base_height))
      return false;
   if (host.gpu.core.context_reset)
      host.gpu.core.context_reset();
#endif
   return true;
}

#ifdef RL_GPU
/* The context came back: the core's objects went with the old one, and it
 * builds them again. With no target to draw into its game cannot go on. */
static void gpu_rebuild(void)
{
   if (host.gpu.core.context_destroy)
      host.gpu.core.context_destroy();
   gpu_renew();
   if (!gpu_start())
      host.ended = true;
}
#endif

/* The core draws with the card no more, and the target goes. */
static void gpu_forget(void)
{
#ifdef RL_GPU
   if (!host.gpu.lost) {
      if (host.gpu.target_framebuffer)
         glDeleteFramebuffers(1, &host.gpu.target_framebuffer);
      if (host.gpu.target_color)
         glDeleteTextures(1, &host.gpu.target_color);
      if (host.gpu.target_depth)
         glDeleteRenderbuffers(1, &host.gpu.target_depth);
   }
   host.gpu.target_framebuffer = 0;
   host.gpu.target_color = 0;
   host.gpu.target_depth = 0;
   host.gpu.target_width = 0;
   host.gpu.target_height = 0;
#endif
   host.gpu.active = false;
   memset(&host.gpu.core, 0, sizeof(host.gpu.core));
}

/* The game goes: the core lets go of what it has on the card first. */
static void gpu_stop(void)
{
   if (!host.gpu.active)
      return;
   if (host.gpu.core.context_destroy)
      host.gpu.core.context_destroy();
   gpu_forget();
}

static bool RETRO_CALLCONV on_environment(unsigned command, void *data)
{
   switch (command) {
      case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: {
         enum retro_pixel_format format = *(const enum retro_pixel_format *)data;
         if (format != RETRO_PIXEL_FORMAT_0RGB1555 && format != RETRO_PIXEL_FORMAT_XRGB8888 &&
             format != RETRO_PIXEL_FORMAT_RGB565)
            return DECLINED(command);
         host.pixel_format = format;
         return ANSWERED(command);
      }
      case RETRO_ENVIRONMENT_GET_CAN_DUPE:
         *(bool *)data = true;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_LOG_INTERFACE:
         ((struct retro_log_callback *)data)->log = on_log;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
      case RETRO_ENVIRONMENT_GET_CORE_ASSETS_DIRECTORY:
         *(const char **)data = host.system_dir;
         return host.system_dir ? ANSWERED(command) : DECLINED(command);
      case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
         *(const char **)data = host.save_dir;
         return host.save_dir ? ANSWERED(command) : DECLINED(command);

      /* Options. The host takes the original list form; a core that asks
       * which newer forms are understood is told none, and falls back. */
      case RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION:
         *(unsigned *)data = 0;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_VARIABLES:
         declare_options((const struct retro_variable *)data);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_VARIABLE: {
         struct retro_variable *variable = (struct retro_variable *)data;
         struct rl_option *option;
         /* With no variable the core only asks whether the host has options. */
         if (!variable)
            return ANSWERED(command);
         option = variable->key ? find_option(variable->key) : NULL;
         variable->value = option ? option->value : NULL;
         return option ? ANSWERED(command) : DECLINED(command);
      }
      case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
         *(bool *)data = host.options_changed;
         host.options_changed = false;
         return ANSWERED(command);

      case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_INPUT_DEVICE_CAPABILITIES:
         *(uint64_t *)data = (1u << RETRO_DEVICE_JOYPAD) | (1u << RETRO_DEVICE_MOUSE)
            | (1u << RETRO_DEVICE_KEYBOARD) | (1u << RETRO_DEVICE_ANALOG)
            | (1u << RETRO_DEVICE_POINTER);
         return ANSWERED(command);
      /* A core that takes key presses as events: called as each frame starts,
       * with the events that came since the frame before. */
      case RETRO_ENVIRONMENT_SET_KEYBOARD_CALLBACK:
         host.keyboard_event = ((const struct retro_keyboard_callback *)data)->callback;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_INPUT_MAX_USERS:
         *(unsigned *)data = RL_MAX_PORTS;
         return ANSWERED(command);

      /* Bit 0: the picture is wanted. Bit 1: the sound is wanted. Bit 2: the
       * states are short-lived. */
      case RETRO_ENVIRONMENT_GET_AUDIO_VIDEO_ENABLE:
         if (data)
            *(int *)data = (host.presenting ? 3 : 0) | (host.fast_savestates ? 4 : 0);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_FASTFORWARDING:
         *(bool *)data = false;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_SAVESTATE_CONTEXT:
         /* A NULL pointer only asks whether the request is known. */
         if (data)
            *(int *)data = host.savestate_context;
         return ANSWERED(command);
      /* What becomes of the machine this frame leaves. */
      case RETRO_ENVIRONMENT_GET_EXECUTION_PHASE:
         if (data)
            *(enum retro_execution_phase *)data = host.phase;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_CALENDAR_TIME_INTERFACE: {
         struct retro_calendar_time_interface *clock = (struct retro_calendar_time_interface *)data;
         if (!clock || clock->interface_version == 0 || !host.clock_set)
            return DECLINED(command);
         clock->interface_version = 1;
         clock->get_start_time = on_calendar_start;
         clock->get_current_time = on_calendar_now;
         clock->get_zone = on_calendar_zone;
         return ANSWERED(command);
      }

      /* A picture the core draws on its side is handed over turned upright,
       * the quarter turns counter-clockwise the core names. A picture the
       * core draws on the graphics card is handed as it is drawn. */
      case RETRO_ENVIRONMENT_SET_ROTATION:
         host.rotation = *(const unsigned *)data & 3;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_GEOMETRY:
         take_geometry((const struct retro_game_geometry *)data);
#ifdef RL_GPU
         gpu_follow_geometry();
#endif
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO:
         if (!data)
            return DECLINED(command);
         host.av = *(const struct retro_system_av_info *)data;
#ifdef RL_GPU
         gpu_follow_geometry();
#endif
         return ANSWERED(command);

      /* The graphics card: OpenGL ES 3.0, over WebGL 2, when the embedding
       * program gave a canvas for it. */
      case RETRO_ENVIRONMENT_GET_PREFERRED_HW_RENDER:
         if (!gpu_can_offer())
            return DECLINED(command);
         *(unsigned *)data = RETRO_HW_CONTEXT_OPENGLES3;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_HW_RENDER:
         return gpu_accept((struct retro_hw_render_callback *)data) ? ANSWERED(command) : DECLINED(command);
      /* Vulkan and Direct3D, and a context shared with threads of the
       * core's: none offered. */
      case RETRO_ENVIRONMENT_GET_HW_RENDER_INTERFACE:
      case RETRO_ENVIRONMENT_SET_HW_RENDER_CONTEXT_NEGOTIATION_INTERFACE:
      case RETRO_ENVIRONMENT_GET_HW_RENDER_CONTEXT_NEGOTIATION_INTERFACE_SUPPORT:
      case RETRO_ENVIRONMENT_SET_HW_SHARED_CONTEXT:
         return DECLINED(command);

      case RETRO_ENVIRONMENT_SET_MESSAGE:
         replace_string(&host.message, ((const struct retro_message *)data)->msg);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_MESSAGE_EXT:
         replace_string(&host.message, ((const struct retro_message_ext *)data)->msg);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_MESSAGE_INTERFACE_VERSION:
         *(unsigned *)data = 1;
         return ANSWERED(command);
      /* The game is over or cannot go on: no frame runs from here, and the
       * embedding program is told through rl_ended. */
      case RETRO_ENVIRONMENT_SHUTDOWN:
         host.ended = true;
         return ANSWERED(command);

      case RETRO_ENVIRONMENT_SET_CONTENT_INFO_OVERRIDE:
         declare_content_overrides((const struct retro_system_content_info_override *)data);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_GAME_INFO_EXT:
         if (!host.game_path)
            return DECLINED(command);
         *(const struct retro_game_info_ext **)data = &host.game_ext;
         return ANSWERED(command);

      /* Discs: the embedding program swaps them through rl_disc_swap, and
       * names the one to start on through rl_disc_set_initial. */
      case RETRO_ENVIRONMENT_GET_DISK_CONTROL_INTERFACE_VERSION:
         *(unsigned *)data = 1;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_DISK_CONTROL_INTERFACE:
      {
         const struct retro_disk_control_callback *basic = data;
         memset(&host.disc.core, 0, sizeof(host.disc.core));
         host.disc.given = basic != NULL;
         host.disc.extended = false;
         /* None: the core takes back the one it gave. */
         if (!basic)
            return ANSWERED(command);
         host.disc.core.set_eject_state = basic->set_eject_state;
         host.disc.core.get_eject_state = basic->get_eject_state;
         host.disc.core.get_image_index = basic->get_image_index;
         host.disc.core.set_image_index = basic->set_image_index;
         host.disc.core.get_num_images = basic->get_num_images;
         host.disc.core.replace_image_index = basic->replace_image_index;
         host.disc.core.add_image_index = basic->add_image_index;
         return ANSWERED(command);
      }
      case RETRO_ENVIRONMENT_SET_DISK_CONTROL_EXT_INTERFACE:
         memset(&host.disc.core, 0, sizeof(host.disc.core));
         if (data)
            host.disc.core = *(const struct retro_disk_control_ext_callback *)data;
         host.disc.given = data != NULL;
         host.disc.extended = data != NULL;
         return ANSWERED(command);

      /* The memory a debugger shows, and the door to the core's own
       * extensions (libretrolab.h). */
      case RETRO_ENVIRONMENT_SET_MEMORY_MAPS:
         keep_memory_map((const struct retro_memory_map *)data);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_PROC_ADDRESS_CALLBACK:
         host.debug.get_proc_address = data
               ? ((const struct retro_get_proc_address_interface *)data)->get_proc_address
               : NULL;
         return ANSWERED(command);

      /* The kinds of controller each port takes, for the embedding program
       * to plug one in (rl_set_port_device). */
      case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
         keep_port_kinds((const struct retro_controller_info *)data);
         return ANSWERED(command);

      /* Descriptions the host has no use for yet: accepted, so the core goes
       * on as it would under any frontend. */
      case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
      case RETRO_ENVIRONMENT_SET_SUBSYSTEM_INFO:
      case RETRO_ENVIRONMENT_SET_SUPPORT_NO_GAME:
      case RETRO_ENVIRONMENT_SET_PERFORMANCE_LEVEL:
      case RETRO_ENVIRONMENT_SET_SUPPORT_ACHIEVEMENTS:
      case RETRO_ENVIRONMENT_SET_SERIALIZATION_QUIRKS:
      case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_DISPLAY:
      case RETRO_ENVIRONMENT_SET_MINIMUM_AUDIO_LATENCY:
         return ANSWERED(command);

      /* Known, and not offered: the core runs without them. */
      case RETRO_ENVIRONMENT_SET_CORE_OPTIONS:
      case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_INTL:
      case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2:
      case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2_INTL:
      case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_UPDATE_DISPLAY_CALLBACK:
      case RETRO_ENVIRONMENT_SET_VARIABLE:
      case RETRO_ENVIRONMENT_GET_LANGUAGE:
      case RETRO_ENVIRONMENT_GET_VFS_INTERFACE:
      case RETRO_ENVIRONMENT_GET_RUMBLE_INTERFACE:
      /* A camera, a sensor (tilt, light), a microphone, a place on the map:
       * cartridges that had them ask; the game runs without. */
      case RETRO_ENVIRONMENT_GET_CAMERA_INTERFACE:
      case RETRO_ENVIRONMENT_GET_SENSOR_INTERFACE:
      case RETRO_ENVIRONMENT_GET_MICROPHONE_INTERFACE:
      case RETRO_ENVIRONMENT_GET_LOCATION_INTERFACE:
      case RETRO_ENVIRONMENT_GET_LED_INTERFACE:
      case RETRO_ENVIRONMENT_GET_PERF_INTERFACE:
      case RETRO_ENVIRONMENT_GET_USERNAME:
      case RETRO_ENVIRONMENT_GET_OVERSCAN:
      case RETRO_ENVIRONMENT_GET_LIBRETRO_PATH:
      case RETRO_ENVIRONMENT_SET_FRAME_TIME_CALLBACK:
      case RETRO_ENVIRONMENT_SET_AUDIO_CALLBACK:
      case RETRO_ENVIRONMENT_SET_AUDIO_BUFFER_STATUS_CALLBACK:
      case RETRO_ENVIRONMENT_GET_THROTTLE_STATE:
      case RETRO_ENVIRONMENT_SET_FASTFORWARDING_OVERRIDE:
      /* A picture area of the frontend's for the core to draw straight into:
       * it saves a copy a frame. Declined, the core draws into its own. */
      case RETRO_ENVIRONMENT_GET_CURRENT_SOFTWARE_FRAMEBUFFER:
      /* States that stay inside the instance and may point at its resources:
       * the host keeps a state as bytes the embedding program can move. */
      case RETRO_ENVIRONMENT_SET_SAVESTATE_LIFETIME:
      /* A cable between two consoles, sound as float, memory to run generated
       * code from: none offered yet. */
      case RETRO_ENVIRONMENT_GET_LINK_INTERFACE:
      case RETRO_ENVIRONMENT_SET_NETPACKET_INTERFACE:
      case RETRO_ENVIRONMENT_GET_NETPLAY_CLIENT_INDEX:
      case RETRO_ENVIRONMENT_GET_AUDIO_SAMPLE_BATCH_FLOAT:
      case RETRO_ENVIRONMENT_GET_MEMORY_STATUS:
      case RETRO_ENVIRONMENT_EXEC_MEM_ALLOC:
      case RETRO_ENVIRONMENT_EXEC_MEM_FREE:
      case RETRO_ENVIRONMENT_GET_JIT_CAPABLE:
         return DECLINED(command);

      default:
         return note_env(command, RL_ENV_UNKNOWN, false);
   }
}

static void RETRO_CALLCONV on_video(const void *data, unsigned width, unsigned height, size_t pitch)
{
   unsigned x, y;
   uint32_t *out, *converted;

   /* A NULL frame repeats the previous picture. */
   if (!host.presenting || !data)
      return;
   /* A picture the core drew on the card, in the target it was given. */
   if (data == RETRO_HW_FRAME_BUFFER_VALID) {
#ifdef RL_GPU
      if (host.gpu.active && !host.gpu.lost && host.gpu.target_framebuffer)
         gpu_present(width, height);
#endif
      return;
   }
   if (!frame_room(width, height))
      return;
   if (host.rotation && !unturned_room(width, height))
      return;
   converted = host.rotation ? host.unturned : host.frame;
   out = converted;

   /* Each output pixel is R, G, B, A in memory order. */
   switch (host.pixel_format) {
      case RETRO_PIXEL_FORMAT_XRGB8888:
         for (y = 0; y < height; y++) {
            const uint32_t *in = (const uint32_t *)((const uint8_t *)data + y * pitch);
            for (x = 0; x < width; x++) {
               uint32_t pixel = in[x];
               *out++ = 0xff000000u | ((pixel & 0xffu) << 16) | (pixel & 0xff00u) | ((pixel >> 16) & 0xffu);
            }
         }
         break;
      case RETRO_PIXEL_FORMAT_RGB565:
         for (y = 0; y < height; y++) {
            const uint16_t *in = (const uint16_t *)((const uint8_t *)data + y * pitch);
            for (x = 0; x < width; x++) {
               uint32_t pixel = in[x];
               uint32_t red = (pixel >> 11) & 0x1f, green = (pixel >> 5) & 0x3f, blue = pixel & 0x1f;
               red = (red << 3) | (red >> 2);
               green = (green << 2) | (green >> 4);
               blue = (blue << 3) | (blue >> 2);
               *out++ = 0xff000000u | (blue << 16) | (green << 8) | red;
            }
         }
         break;
      default: /* RETRO_PIXEL_FORMAT_0RGB1555 */
         for (y = 0; y < height; y++) {
            const uint16_t *in = (const uint16_t *)((const uint8_t *)data + y * pitch);
            for (x = 0; x < width; x++) {
               uint32_t pixel = in[x];
               uint32_t red = (pixel >> 10) & 0x1f, green = (pixel >> 5) & 0x1f, blue = pixel & 0x1f;
               red = (red << 3) | (red >> 2);
               green = (green << 3) | (green >> 2);
               blue = (blue << 3) | (blue >> 2);
               *out++ = 0xff000000u | (blue << 16) | (green << 8) | red;
            }
         }
         break;
   }
   if (host.rotation) {
      turn_picture(converted, width, height);
   } else {
      host.frame_width = width;
      host.frame_height = height;
   }
   host.frame_held = true;
   host.frame_fresh = true;
}

static size_t RETRO_CALLCONV on_audio_batch(const int16_t *data, size_t frames)
{
   size_t room;
   if (!host.presenting || !data)
      return frames;
   room = RL_AUDIO_CAPACITY - host.audio_frames;
   if (frames > room) {
      host.audio_overflowed += frames - room;
      memcpy(host.audio + host.audio_frames * 2, data, room * 2 * sizeof(int16_t));
      host.audio_frames += room;
      return frames;
   }
   memcpy(host.audio + host.audio_frames * 2, data, frames * 2 * sizeof(int16_t));
   host.audio_frames += frames;
   return frames;
}

static void RETRO_CALLCONV on_audio_sample(int16_t left, int16_t right)
{
   int16_t pair[2];
   pair[0] = left;
   pair[1] = right;
   on_audio_batch(pair, 1);
}

static void RETRO_CALLCONV on_input_poll(void)
{
}

static int16_t clamp_axis(int32_t value)
{
   return (int16_t)(value < -32768 ? -32768 : value > 32767 ? 32767 : value);
}

/* The mouse as a core reads it, from the frame's latched motion, wheel and
 * buttons. A wheel step reads as one press for the frame that takes it. */
static int16_t mouse_state(unsigned id)
{
   const struct rl_mouse *m = &host.mouse_latched;
   switch (id) {
      case RETRO_DEVICE_ID_MOUSE_X: return clamp_axis(m->dx);
      case RETRO_DEVICE_ID_MOUSE_Y: return clamp_axis(m->dy);
      case RETRO_DEVICE_ID_MOUSE_LEFT: return (int16_t)(m->buttons & 1u);
      case RETRO_DEVICE_ID_MOUSE_RIGHT: return (int16_t)((m->buttons >> 1) & 1u);
      case RETRO_DEVICE_ID_MOUSE_MIDDLE: return (int16_t)((m->buttons >> 2) & 1u);
      case RETRO_DEVICE_ID_MOUSE_BUTTON_4: return (int16_t)((m->buttons >> 3) & 1u);
      case RETRO_DEVICE_ID_MOUSE_BUTTON_5: return (int16_t)((m->buttons >> 4) & 1u);
      case RETRO_DEVICE_ID_MOUSE_WHEELUP: return m->vertical > 0;
      case RETRO_DEVICE_ID_MOUSE_WHEELDOWN: return m->vertical < 0;
      case RETRO_DEVICE_ID_MOUSE_HORIZ_WHEELUP: return m->horizontal > 0;
      case RETRO_DEVICE_ID_MOUSE_HORIZ_WHEELDOWN: return m->horizontal < 0;
      default: return 0;
   }
}

/* The pointer as a core reads it: a place on the picture, from -0x7fff to
 * 0x7fff each way. Outside the picture it reads as the edge it went past,
 * and presses nothing. One finger: a second index is never pressed. */
static int16_t pointer_state(unsigned index, unsigned id)
{
   const struct rl_pointer *p = &host.pointer_latched;
   const int32_t edge = 0x7fff;
   bool outside = p->x < -edge || p->x > edge || p->y < -edge || p->y > edge;
   if (index != 0)
      return 0;
   switch (id) {
      case RETRO_DEVICE_ID_POINTER_X: return (int16_t)(p->x < -edge ? -edge : p->x > edge ? edge : p->x);
      case RETRO_DEVICE_ID_POINTER_Y: return (int16_t)(p->y < -edge ? -edge : p->y > edge ? edge : p->y);
      case RETRO_DEVICE_ID_POINTER_PRESSED:
      case RETRO_DEVICE_ID_POINTER_COUNT: return p->down && !outside;
      case RETRO_DEVICE_ID_POINTER_IS_OFFSCREEN: return outside;
      default: return 0;
   }
}

static int16_t RETRO_CALLCONV on_input_state(unsigned port, unsigned device, unsigned index, unsigned id)
{
   if (port >= RL_MAX_PORTS)
      return 0;
   switch (device & RETRO_DEVICE_MASK) {
      case RETRO_DEVICE_JOYPAD:
         if (id == RETRO_DEVICE_ID_JOYPAD_MASK)
            return (int16_t)(host.input_latched[port] & 0xffffu);
         return id < 16 ? (int16_t)((host.input_latched[port] >> id) & 1u) : 0;
      case RETRO_DEVICE_ANALOG:
         if (index <= RETRO_DEVICE_INDEX_ANALOG_RIGHT)
            return id <= RETRO_DEVICE_ID_ANALOG_Y ? host.analog_latched[port][index][id] : 0;
         /* No button gives a pressure: a button held reads all the way down. */
         if (index == RETRO_DEVICE_INDEX_ANALOG_BUTTON && id < 16)
            return (host.input_latched[port] >> id) & 1u ? 0x7fff : 0;
         return 0;
      case RETRO_DEVICE_KEYBOARD:
         return id < RETROK_LAST ? (int16_t)((host.keys_latched[id / 32] >> (id % 32)) & 1u) : 0;
      case RETRO_DEVICE_MOUSE:
         return port == 0 ? mouse_state(id) : 0;
      case RETRO_DEVICE_POINTER:
         return port == 0 ? pointer_state(index, id) : 0;
      default:
         return 0;
   }
}

/* ---- lifetime ----------------------------------------------------------- */

RL_API int rl_host_abi(void)
{
   return RL_HOST_ABI;
}

RL_API void rl_set_directories(const char *system_dir, const char *save_dir)
{
   replace_string(&host.system_dir, system_dir);
   replace_string(&host.save_dir, save_dir);
}

RL_API int rl_init(void)
{
   if (host.initialized)
      return 1;
   if (retro_api_version() != RETRO_API_VERSION)
      return 0;
   drop_spent_message();
   retro_set_environment(on_environment);
   retro_set_video_refresh(on_video);
   retro_set_audio_sample(on_audio_sample);
   retro_set_audio_sample_batch(on_audio_batch);
   retro_set_input_poll(on_input_poll);
   retro_set_input_state(on_input_state);
   retro_init();
   memset(&host.system, 0, sizeof(host.system));
   retro_get_system_info(&host.system);
   host.initialized = true;
   return 1;
}

static void forget_game(void)
{
   free(host.game_data);
   host.game_data = NULL;
   replace_string(&host.game_path, NULL);
   replace_string(&host.game_dir, NULL);
   replace_string(&host.game_name, NULL);
   replace_string(&host.game_extension, NULL);
   memset(&host.game_ext, 0, sizeof(host.game_ext));
   replace_string(&host.disc.initial_path, NULL);
   /* The next game asks for its own turn, or none. */
   host.rotation = 0;
   /* Key events, motion and wheel steps were meant for the game that went. */
   host.key_event_count = 0;
   host.mouse_next.dx = host.mouse_next.dy = 0;
   host.mouse_next.vertical = host.mouse_next.horizontal = 0;
   host.pointer_next.down = false;
   host.ended = false;
   /* Its last picture goes with it. What was said of it is still to be read,
    * and goes as another game loads. */
   host.frame_width = 0;
   host.frame_height = 0;
   host.frame_held = false;
   host.frame_fresh = false;
   host.message_spent = true;
   debug_forget_game();
}

static bool needs_file(const char *extension)
{
   const struct rl_content_override *override = override_for(extension);
   return override ? override->need_fullpath : host.system.need_fullpath;
}

RL_API int rl_content_needs_file(const char *path)
{
   char *dir, *name, *extension;
   bool answer;
   if (!host.initialized || !path)
      return 0;
   split_path(path, &dir, &name, &extension);
   answer = needs_file(extension ? extension : "");
   free(dir);
   free(name);
   free(extension);
   return answer ? 1 : 0;
}

RL_API int rl_load_game(void *data, size_t size, const char *path)
{
   struct retro_game_info game;
   unsigned port;
   bool from_file;

   if (!host.initialized || host.game_loaded || !path) {
      free(data);
      return 0;
   }
   drop_spent_message();
   host.game_data = data;
   host.game_path = copy_string(path);
   split_path(path, &host.game_dir, &host.game_name, &host.game_extension);
   from_file = needs_file(host.game_extension);

   /* The same facts in the two forms a core may ask for them. */
   memset(&game, 0, sizeof(game));
   game.path = host.game_path;
   game.data = from_file ? NULL : data;
   game.size = from_file ? 0 : size;
   memset(&host.game_ext, 0, sizeof(host.game_ext));
   host.game_ext.full_path = host.game_path;
   host.game_ext.dir = host.game_dir;
   host.game_ext.name = host.game_name;
   host.game_ext.ext = host.game_extension;
   host.game_ext.data = game.data;
   host.game_ext.size = game.size;
   /* The bytes stay where they are until the game is unloaded. */
   host.game_ext.persistent_data = !from_file;

   /* The disc to start on, for a core that is told it before its game
    * loads; asked for once, it goes with this load either way. The path
    * stays until the game goes: a core may read it as the game loads. */
   if (host.disc.initial_pending && host.disc.extended && host.disc.core.set_initial_image)
      host.disc.core.set_initial_image(host.disc.initial_index, host.disc.initial_path);
   host.disc.initial_pending = false;

   if (!retro_load_game(&game)) {
      /* A core that asked for a context and then gave up the game never got
       * to build anything on the card. */
      gpu_forget();
      forget_game();
      return 0;
   }
   memset(&host.av, 0, sizeof(host.av));
   retro_get_system_av_info(&host.av);
   if (host.gpu.active && !gpu_start()) {
      /* Nor did one whose pictures are larger than the card draws. */
      gpu_forget();
      retro_unload_game();
      forget_game();
      return 0;
   }
   /* A core that draws with the card may start its game only once it has
    * one, in its context_reset, after it took the game: what it finds wrong
    * then it can only say by asking for the end. */
   if (host.ended) {
      gpu_stop();
      retro_unload_game();
      forget_game();
      return 0;
   }
   for (port = 0; port < RL_MAX_PORTS; port++) {
      if (host.ports[port].chosen)
         retro_set_controller_port_device(port, host.ports[port].device);
      else if (port < 2)
         retro_set_controller_port_device(port, RETRO_DEVICE_JOYPAD);
   }
   host.frame_count = 0;
   host.audio_frames = 0;
   host.audio_overflowed = 0;
   host.frame_fresh = false;
   host.game_loaded = true;
   debug_attach();
   return 1;
}

RL_API void rl_unload_game(void)
{
   if (!host.game_loaded)
      return;
   /* The core lets go of what it has on the card before the game goes, as
    * RetroArch has it do. */
   gpu_stop();
   retro_unload_game();
   forget_game();
   host.game_loaded = false;
}

RL_API void rl_deinit(void)
{
   rl_unload_game();
   if (!host.initialized)
      return;
   retro_deinit();
   host.initialized = false;
   /* The core's disc functions go with it, its keyboard callback, and its
    * door to its extensions. */
   replace_string(&host.disc.initial_path, NULL);
   memset(&host.disc, 0, sizeof(host.disc));
   host.keyboard_event = NULL;
   host.debug.get_proc_address = NULL;
   keep_port_kinds(NULL);
   /* What a core says as it starts, it says again when it starts again. */
   host.pixel_format = RETRO_PIXEL_FORMAT_0RGB1555;
   while (host.content_count)
      replace_string(&host.content[--host.content_count].extensions, NULL);
}

RL_API void rl_reset(void)
{
   if (!host.game_loaded)
      return;
   retro_reset();
   /* A frame stopped in the middle does not survive the reset: the next
    * frame starts from the reset machine. */
   host.debug.mid_frame = false;
}

RL_API void *rl_alloc(size_t size)
{
   return malloc(size);
}

RL_API void rl_free(void *pointer)
{
   free(pointer);
}

/* ---- sleeping ----------------------------------------------------------- */

/* libretro-common leaves retro_sleep to the frontend on Emscripten
 * (retro_timers.h: "defined in frontend"), and a core that waits through it
 * does not link without one. Here a frame is one call of retro_run and
 * nothing else runs while a core waits, so a sleep returns at once. Weak, so
 * a core that brings its own keeps it. */
__attribute__((weak)) void retro_sleep(unsigned msec)
{
   (void)msec;
}

/* ---- running ------------------------------------------------------------ */

/* Hands a core that gave a keyboard callback the key events that came since
 * the frame before, in order, and forgets them. */
static void deliver_key_events(void)
{
   unsigned i, count = host.key_event_count;
   host.key_event_count = 0;
   if (!host.keyboard_event)
      return;
   for (i = 0; i < count; i++) {
      const struct rl_key_event *e = &host.key_events[i];
      host.keyboard_event(e->down, e->keycode, e->character, e->modifiers);
   }
}

/* What starts a frame: the input set for it is latched, and the picture and
 * the sound of the frame before are let go. */
static void begin_frame(bool presenting, enum retro_execution_phase phase)
{
   replace_string(&host.message, NULL);
#ifdef RL_GPU
   if (host.gpu.restored && host.gpu.active)
      gpu_rebuild();
#endif
   memcpy(host.input_latched, host.input_next, sizeof(host.input_latched));
   memcpy(host.analog_latched, host.analog_next, sizeof(host.analog_latched));
   memcpy(host.keys_latched, host.keys_next, sizeof(host.keys_latched));
   host.mouse_latched = host.mouse_next;
   host.mouse_next.dx = host.mouse_next.dy = 0;
   host.mouse_next.vertical = host.mouse_next.horizontal = 0;
   host.pointer_latched = host.pointer_next;
   deliver_key_events();
   host.presenting = presenting;
   host.phase = phase;
   host.audio_frames = 0;
   host.frame_fresh = false;
}

/* A frame a debugger stopped in the middle is finished by the core's own
 * run, never by retro_run, which starts a frame. Its input was latched when
 * it began. */
static void finish_stopped_frame(void)
{
   struct retrolab_exec_result result;
   memset(&result, 0, sizeof(result));
   host.debug.mid_frame = false;
   if (!host.debug.exec->run(RETROLAB_EXEC_FINISH_FRAME, 0, 0, &result)
         || result.reason != RETROLAB_EXEC_FRAME_END)
      fprintf(stderr, "[host] the core did not finish a frame stopped in the middle\n");
   host.frame_count++;
}

static void run_one(bool presenting, enum retro_execution_phase phase)
{
   if (!host.game_loaded || host.ended)
      return;
   if (host.debug.mid_frame && host.debug.exec) {
      finish_stopped_frame();
      return;
   }
   begin_frame(presenting, phase);
   /* The core may have found, given its card back, that it cannot go on. */
   if (host.ended)
      return;
   retro_run();
   host.frame_count++;
}

RL_API void rl_run_frame(void)
{
   run_one(true, RETRO_EXECUTION_PHASE_RETAINED);
}

RL_API void rl_run_frame_headless(void)
{
   run_one(false, RETRO_EXECUTION_PHASE_REPLAY);
}

RL_API void rl_run_frame_as(int present, int phase)
{
   if (phase != RETRO_EXECUTION_PHASE_REPLAY && phase != RETRO_EXECUTION_PHASE_SPECULATIVE)
      phase = RETRO_EXECUTION_PHASE_RETAINED;
   run_one(present != 0, (enum retro_execution_phase)phase);
}

/* ---- the calendar clock ------------------------------------------------- */

RL_API void rl_set_start_time(double seconds, int32_t nanoseconds, int32_t utc_offset)
{
   host.clock_start.sec = (int64_t)seconds;
   host.clock_start.nsec = nanoseconds < 0 ? 0 : nanoseconds > 999999999 ? 999999999 : nanoseconds;
   host.clock_start.utc_offset = utc_offset;
   if (clock_gettime(CLOCK_REALTIME, &host.clock_real_at_start) != 0)
      memset(&host.clock_real_at_start, 0, sizeof(host.clock_real_at_start));
   host.clock_set = true;
}

RL_API void rl_set_clock_held(int held)
{
   host.clock_held = held != 0;
}

RL_API void rl_set_time_zone(int32_t standard_offset, const char *name)
{
   memset(&host.zone, 0, sizeof(host.zone));
   host.zone.standard_offset = standard_offset;
   if (name)
      strncpy(host.zone.name, name, sizeof(host.zone.name) - 1);
   host.zone_set = true;
}

RL_API uint32_t rl_frame_count(void)
{
   return host.frame_count;
}

RL_API void rl_set_input(unsigned port, uint32_t buttons)
{
   if (port < RL_MAX_PORTS)
      host.input_next[port] = buttons;
}

/* Keeps the kinds of controller the core offers, in place of those it gave
 * before. The list ends at the port with no kinds. */
static void keep_port_kinds(const struct retro_controller_info *info)
{
   unsigned port, i;
   for (port = 0; port < RL_MAX_PORTS; port++) {
      struct rl_port *p = &host.ports[port];
      for (i = 0; i < p->kind_count; i++)
         free(p->kinds[i].name);
      free(p->kinds);
      p->kinds = NULL;
      p->kind_count = 0;
   }
   for (port = 0; info && port < RL_MAX_PORTS && info[port].types; port++) {
      struct rl_port *p = &host.ports[port];
      p->kinds = (struct rl_port_kind *)calloc(info[port].num_types ? info[port].num_types : 1, sizeof(*p->kinds));
      for (i = 0; p->kinds && i < info[port].num_types; i++) {
         /* One with no name is the end mark some cores count among the kinds. */
         char *name = copy_string(info[port].types[i].desc);
         if (!name)
            continue;
         p->kinds[p->kind_count].id = info[port].types[i].id;
         p->kinds[p->kind_count].name = name;
         p->kind_count++;
      }
   }
}

RL_API int rl_set_port_device(unsigned port, unsigned device)
{
   if (port >= RL_MAX_PORTS)
      return 0;
   host.ports[port].chosen = true;
   host.ports[port].device = device;
   if (host.game_loaded)
      retro_set_controller_port_device(port, device);
   return 1;
}

RL_API unsigned rl_port_kind_count(unsigned port)
{
   return port < RL_MAX_PORTS ? host.ports[port].kind_count : 0;
}

RL_API unsigned rl_port_kind_device(unsigned port, unsigned index)
{
   return index < rl_port_kind_count(port) ? host.ports[port].kinds[index].id : 0;
}

RL_API const char *rl_port_kind_name(unsigned port, unsigned index)
{
   return index < rl_port_kind_count(port) ? host.ports[port].kinds[index].name : NULL;
}

RL_API void rl_set_analog(unsigned port, unsigned stick, int x, int y)
{
   if (port >= RL_MAX_PORTS || stick > 1)
      return;
   host.analog_next[port][stick][RETRO_DEVICE_ID_ANALOG_X] = clamp_axis(x);
   host.analog_next[port][stick][RETRO_DEVICE_ID_ANALOG_Y] = clamp_axis(y);
}

RL_API void rl_set_key(unsigned keycode, int down, uint32_t character, unsigned modifiers)
{
   if (keycode == 0 || keycode >= RETROK_LAST)
      return;
   if (down)
      host.keys_next[keycode / 32] |= 1u << (keycode % 32);
   else
      host.keys_next[keycode / 32] &= ~(1u << (keycode % 32));
   if (host.key_event_count < RL_KEY_EVENT_CAPACITY) {
      struct rl_key_event *e = &host.key_events[host.key_event_count++];
      e->down = down != 0;
      e->keycode = keycode;
      e->character = character;
      e->modifiers = (uint16_t)modifiers;
   }
}

RL_API void rl_move_mouse(int dx, int dy)
{
   host.mouse_next.dx += dx;
   host.mouse_next.dy += dy;
}

RL_API void rl_set_mouse_buttons(uint32_t buttons)
{
   host.mouse_next.buttons = buttons & 0x1fu;
}

RL_API void rl_scroll_mouse(int vertical, int horizontal)
{
   host.mouse_next.vertical += vertical;
   host.mouse_next.horizontal += horizontal;
}

RL_API void rl_set_pointer(int x, int y, int down)
{
   host.pointer_next.x = x;
   host.pointer_next.y = y;
   host.pointer_next.down = down != 0;
}

/* ---- picture and sound -------------------------------------------------- */

RL_API const uint8_t *rl_video_data(void)
{
   return host.frame_held ? (const uint8_t *)host.frame : NULL;
}

RL_API unsigned rl_video_width(void)
{
   return host.frame_width;
}

RL_API unsigned rl_video_height(void)
{
   return host.frame_height;
}

RL_API int rl_video_fresh(void)
{
   return host.frame_fresh ? 1 : 0;
}

RL_API int rl_pixel_format(void)
{
   return (int)host.pixel_format;
}

/* ---- drawing with the graphics card ------------------------------------- */

RL_API int rl_gpu_offer(const char *target)
{
#ifdef RL_GPU
   if (!target || !*target || host.game_loaded)
      return 0;
   /* A context stays on its canvas. */
   if (host.gpu.context && strcmp(target, host.gpu.target) != 0)
      return 0;
   replace_string(&host.gpu.target, target);
   return host.gpu.target ? 1 : 0;
#else
   (void)target;
   return 0;
#endif
}

RL_API int rl_gpu_active(void)
{
   return host.gpu.active ? 1 : 0;
}

RL_API void rl_gpu_set_readback(int enabled)
{
   host.gpu.readback = enabled != 0;
}

RL_API int rl_gpu_lost(void)
{
   return host.gpu.lost ? 1 : 0;
}

RL_API unsigned rl_gpu_restores(void)
{
   return host.gpu.restores;
}

RL_API const char *rl_gpu_missing_functions(void)
{
   return host.gpu.missing;
}

RL_API double rl_gpu_mapped_bytes(void)
{
#ifdef RL_GPU
   return rl_gl_mapped_bytes();
#else
   return 0;
#endif
}

RL_API const int16_t *rl_audio_data(void)
{
   return host.audio;
}

RL_API size_t rl_audio_frames(void)
{
   return host.audio_frames;
}

RL_API size_t rl_audio_overflowed(void)
{
   return host.audio_overflowed;
}

/* ---- what the core says about itself ------------------------------------ */

RL_API const char *rl_library_name(void)
{
   return host.system.library_name ? host.system.library_name : "";
}

RL_API const char *rl_library_version(void)
{
   return host.system.library_version ? host.system.library_version : "";
}

RL_API const char *rl_valid_extensions(void)
{
   return host.system.valid_extensions ? host.system.valid_extensions : "";
}

RL_API int rl_need_fullpath(void)
{
   return host.system.need_fullpath ? 1 : 0;
}

RL_API double rl_fps(void)
{
   return host.av.timing.fps;
}

RL_API double rl_sample_rate(void)
{
   return host.av.timing.sample_rate;
}

/* The usual picture and the largest, as they are shown: turned on its side, a
 * picture's width is the core's height. */
RL_API unsigned rl_base_width(void)
{
   return shown_sideways() ? host.av.geometry.base_height : host.av.geometry.base_width;
}

RL_API unsigned rl_base_height(void)
{
   return shown_sideways() ? host.av.geometry.base_width : host.av.geometry.base_height;
}

RL_API unsigned rl_max_width(void)
{
   return shown_sideways() ? host.av.geometry.max_height : host.av.geometry.max_width;
}

RL_API unsigned rl_max_height(void)
{
   return shown_sideways() ? host.av.geometry.max_width : host.av.geometry.max_height;
}

/* The shape of the picture as it is shown. A core that asks for a turn
 * names the shape of the turned picture, as RetroArch reads it (FinalBurn
 * Neo, and MAME 2003-Plus with its picture transposed), so it is handed as
 * the core gives it. Zero or less: take it from the picture's size. */
RL_API float rl_aspect_ratio(void)
{
   return host.av.geometry.aspect_ratio;
}

RL_API unsigned rl_region(void)
{
   return host.game_loaded ? retro_get_region() : RETRO_REGION_NTSC;
}

/* ---- state and memory --------------------------------------------------- */

RL_API size_t rl_state_size(void)
{
   return host.game_loaded ? retro_serialize_size() : 0;
}

/* With a frame stopped in the middle, a state is taken or loaded only when
 * the core says it can be. */
static bool state_allowed(void)
{
   return !host.debug.mid_frame
         || (host.debug.exec && (host.debug.exec->flags & RETROLAB_EXEC_STATE_MID_FRAME));
}

RL_API int rl_state_save(void *buffer, size_t size)
{
   if (!host.game_loaded || !buffer || !state_allowed())
      return 0;
   /* Cleared first: a core may report more room than a state fills, and what
    * it leaves untouched would otherwise be whatever the buffer held before,
    * so two machines in the same state would give different bytes. */
   memset(buffer, 0, size);
   return retro_serialize(buffer, size) ? 1 : 0;
}

/* A state loaded puts the machine where the state was taken, and the next
 * frame starts there: a frame stopped in the middle is not resumed. */
RL_API int rl_state_load(const void *buffer, size_t size)
{
   if (!host.game_loaded || !buffer || !state_allowed() || !retro_unserialize(buffer, size))
      return 0;
   host.debug.mid_frame = false;
   return 1;
}

RL_API int rl_state_hash(uint32_t *halves)
{
   /* FNV-1a, 64 bits, over the state as the core serializes it. The buffer is
    * cleared first: a core may report more room than a state fills, and what
    * it leaves untouched must not reach the summary. */
   uint64_t hash = 0xcbf29ce484222325ull;
   size_t size = host.game_loaded ? retro_serialize_size() : 0;
   size_t i;
   if (!size || !halves || !state_allowed())
      return 0;
   if (size > host.hash_capacity)
   {
      free(host.hash_buffer);
      host.hash_buffer   = (uint8_t *)malloc(size);
      host.hash_capacity = host.hash_buffer ? size : 0;
   }
   if (!host.hash_buffer)
      return 0;
   memset(host.hash_buffer, 0, size);
   if (!retro_serialize(host.hash_buffer, size))
      return 0;
   for (i = 0; i < size; i++)
   {
      hash ^= host.hash_buffer[i];
      hash *= 0x100000001b3ull;
   }
   halves[0] = (uint32_t)hash;
   halves[1] = (uint32_t)(hash >> 32);
   return 1;
}

RL_API void *rl_memory_data(unsigned id)
{
   return host.game_loaded ? retro_get_memory_data(id) : NULL;
}

RL_API size_t rl_memory_size(unsigned id)
{
   return host.game_loaded ? retro_get_memory_size(id) : 0;
}

RL_API void rl_set_savestate_context(int context)
{
   host.savestate_context = context;
}

RL_API void rl_set_fast_savestates(int enabled)
{
   host.fast_savestates = enabled != 0;
}

/* ---- the debugger ------------------------------------------------------- */

/* The memory a debugger shows is answered here, from the memory map the core
 * declared (RETRO_ENVIRONMENT_SET_MEMORY_MAPS), or, when it declared none,
 * from the blocks retro_get_memory_data gives. The processors, running in
 * pieces of a frame, breakpoints, the disassembly, the instruction log and
 * the call stack come from the core, through the retrolab.debug families of
 * libretrolab.h, when it offers them. */

static void forget_memory_map(void)
{
   unsigned i;
   for (i = 0; i < host.debug.descriptor_count; i++)
      free(host.debug.addrspaces[i]);
   free(host.debug.addrspaces);
   free(host.debug.descriptors);
   host.debug.addrspaces = NULL;
   host.debug.descriptors = NULL;
   host.debug.descriptor_count = 0;
}

static void keep_memory_map(const struct retro_memory_map *map)
{
   unsigned i, count;
   forget_memory_map();
   if (!map || !map->descriptors || !map->num_descriptors)
      return;
   count = map->num_descriptors;
   host.debug.descriptors = (struct retro_memory_descriptor *)calloc(count, sizeof(*host.debug.descriptors));
   host.debug.addrspaces = (char **)calloc(count, sizeof(*host.debug.addrspaces));
   if (!host.debug.descriptors || !host.debug.addrspaces) {
      free(host.debug.descriptors);
      free(host.debug.addrspaces);
      host.debug.descriptors = NULL;
      host.debug.addrspaces = NULL;
      return;
   }
   for (i = 0; i < count; i++) {
      host.debug.descriptors[i] = map->descriptors[i];
      host.debug.addrspaces[i] = copy_string(map->descriptors[i].addrspace);
      host.debug.descriptors[i].addrspace = host.debug.addrspaces[i];
   }
   host.debug.descriptor_count = count;
}

/* Whether a descriptor claims the address, as the libretro header defines
 * it: through `select` when it has one, else by its start and length. A
 * descriptor with no memory claims its addresses too: the header gives them
 * to it, as a hole, before any descriptor that follows. */
static bool descriptor_claims(const struct retro_memory_descriptor *d, uint64_t address)
{
   if (d->select)
      return (address & d->select) == (d->start & d->select);
   return address >= d->start && address - d->start < d->len;
}

/* The byte an address the descriptor claims maps to: the libretro header's
 * own algorithm, the disconnected bits removed, then the highest bits cleared
 * until the offset is inside the length. */
static uint8_t *descriptor_byte(const struct retro_memory_descriptor *d, uint64_t address)
{
   size_t offset = (size_t)(address - d->start);
   size_t mask = d->disconnect;
   while (mask) {
      size_t below = (mask - 1) & ~mask;
      offset = (offset & below) | ((offset >> 1) & ~below);
      mask = (mask & (mask - 1)) >> 1;
   }
   while (d->len && offset >= d->len) {
      size_t top = offset;
      while (top & (top - 1))
         top &= top - 1;
      offset &= ~top;
   }
   return (uint8_t *)d->ptr + d->offset + offset;
}

/* The addresses a descriptor claims one after another from its start: with
 * `select`, the run below the lowest bit it names (the next address has
 * that bit set, and the descriptor does not claim it), and no more than its
 * length when it gives one; without, its length. A region is walked over
 * that run alone, so every address of it is one the descriptor claims. */
static uint64_t descriptor_span(const struct retro_memory_descriptor *d)
{
   uint64_t run;
   if (!d->select)
      return d->len;
   run = (uint64_t)(d->select & (~d->select + 1));
   return d->len && d->len < run ? d->len : run;
}

static const char *descriptor_name(const struct retro_memory_descriptor *d)
{
   if (d->addrspace && d->addrspace[0])
      return d->addrspace;
   if (d->flags & RETRO_MEMDESC_VIDEO_RAM)
      return "VRAM";
   if (d->flags & RETRO_MEMDESC_SAVE_RAM)
      return "SRAM";
   if (d->flags & RETRO_MEMDESC_SYSTEM_RAM)
      return "RAM";
   if (d->flags & RETRO_MEMDESC_CONST)
      return "ROM";
   return "MEM";
}

/* The blocks a core without a memory map gives, in the order of their ids. */
static const struct {
   unsigned id;
   const char *name;
   uint32_t flags;
} fallback_blocks[] = {
   { RETRO_MEMORY_SYSTEM_RAM, "RAM", RL_REGION_SYSTEM_RAM },
   { RETRO_MEMORY_SAVE_RAM, "SRAM", RL_REGION_SAVE_RAM },
   { RETRO_MEMORY_VIDEO_RAM, "VRAM", RL_REGION_VIDEO_RAM },
   { RETRO_MEMORY_RTC, "RTC", 0 },
};

/* A region, as the debugger lists them: a descriptor of the map with memory
 * behind it, or a block of retro_get_memory_data. */
struct rl_region {
   const char *name;
   uint64_t start;
   uint64_t length;
   uint32_t flags;
   const struct retro_memory_descriptor *descriptor; /* NULL for a block */
   uint8_t *data;                                    /* a block's bytes */
};

static bool region_at(unsigned index, struct rl_region *region)
{
   unsigned i, seen = 0;
   memset(region, 0, sizeof(*region));
   if (!host.game_loaded)
      return false;
   if (host.debug.descriptor_count) {
      for (i = 0; i < host.debug.descriptor_count; i++) {
         const struct retro_memory_descriptor *d = &host.debug.descriptors[i];
         if (!d->ptr || !descriptor_span(d))
            continue;
         if (seen++ != index)
            continue;
         region->name = descriptor_name(d);
         region->start = d->start;
         region->length = descriptor_span(d);
         region->flags = RL_REGION_ADDRESSED;
         if (!(d->flags & RETRO_MEMDESC_CONST))
            region->flags |= RL_REGION_WRITABLE;
         if (d->flags & RETRO_MEMDESC_SYSTEM_RAM)
            region->flags |= RL_REGION_SYSTEM_RAM;
         if (d->flags & RETRO_MEMDESC_SAVE_RAM)
            region->flags |= RL_REGION_SAVE_RAM;
         if (d->flags & RETRO_MEMDESC_VIDEO_RAM)
            region->flags |= RL_REGION_VIDEO_RAM;
         if (d->flags & RETRO_MEMDESC_BIGENDIAN)
            region->flags |= RL_REGION_BIG_ENDIAN;
         region->descriptor = d;
         return true;
      }
      return false;
   }
   for (i = 0; i < sizeof(fallback_blocks) / sizeof(fallback_blocks[0]); i++) {
      uint8_t *data = (uint8_t *)retro_get_memory_data(fallback_blocks[i].id);
      size_t size = retro_get_memory_size(fallback_blocks[i].id);
      if (!data || !size)
         continue;
      if (seen++ != index)
         continue;
      region->name = fallback_blocks[i].name;
      region->length = size;
      region->flags = RL_REGION_WRITABLE | fallback_blocks[i].flags;
      region->data = data;
      return true;
   }
   return false;
}

RL_API unsigned rl_debug_region_count(void)
{
   struct rl_region region;
   unsigned count = 0;
   while (region_at(count, &region))
      count++;
   return count;
}

RL_API const char *rl_debug_region_name(unsigned index)
{
   struct rl_region region;
   return region_at(index, &region) ? region.name : NULL;
}

RL_API double rl_debug_region_start(unsigned index)
{
   struct rl_region region;
   return region_at(index, &region) ? (double)region.start : 0;
}

RL_API double rl_debug_region_length(unsigned index)
{
   struct rl_region region;
   return region_at(index, &region) ? (double)region.length : 0;
}

RL_API unsigned rl_debug_region_flags(unsigned index)
{
   struct rl_region region;
   return region_at(index, &region) ? region.flags : 0;
}

/* Copies `length` bytes of a region from `offset`, or writes them. A byte
 * past the region's end is not touched. Returns the bytes done. */
static size_t region_access(unsigned index, double offset, uint8_t *bytes, size_t length, bool write)
{
   struct rl_region region;
   uint64_t first;
   size_t i;
   if (!bytes || offset < 0 || !region_at(index, &region))
      return 0;
   if (write && !(region.flags & RL_REGION_WRITABLE))
      return 0;
   first = (uint64_t)offset;
   if (first >= region.length)
      return 0;
   if (length > region.length - first)
      length = (size_t)(region.length - first);
   for (i = 0; i < length; i++) {
      uint8_t *byte = region.descriptor
            ? descriptor_byte(region.descriptor, region.start + first + i)
            : region.data + first + i;
      if (write)
         *byte = bytes[i];
      else
         bytes[i] = *byte;
   }
   return length;
}

RL_API size_t rl_debug_region_read(unsigned index, double offset, void *buffer, size_t length)
{
   return region_access(index, offset, (uint8_t *)buffer, length, false);
}

RL_API size_t rl_debug_region_write(unsigned index, double offset, const void *buffer, size_t length)
{
   return region_access(index, offset, (uint8_t *)buffer, length, true);
}

/* Reads memory by the console's addresses, through the map: each byte from
 * the first descriptor that claims it, as libretro orders them. A byte no
 * descriptor claims, or one a descriptor with no memory claims first, reads
 * as 0. Returns the bytes that were mapped. */
RL_API size_t rl_debug_memory_read(double address, void *buffer, size_t length)
{
   uint8_t *bytes = (uint8_t *)buffer;
   size_t i, mapped = 0;
   unsigned d;
   if (!bytes || address < 0 || !host.game_loaded)
      return 0;
   for (i = 0; i < length; i++) {
      uint64_t at = (uint64_t)address + i;
      bytes[i] = 0;
      for (d = 0; d < host.debug.descriptor_count; d++) {
         const struct retro_memory_descriptor *descriptor = &host.debug.descriptors[d];
         if (!descriptor_claims(descriptor, at))
            continue;
         if (descriptor->ptr) {
            bytes[i] = *descriptor_byte(descriptor, at);
            mapped++;
         }
         break;
      }
   }
   return mapped;
}

/* Asks the core for an interface, and keeps it only when the table says the
 * version asked for and is at least as large as that version's fields. A
 * table that says otherwise is noted as refused. */
static const void *ask_interface(const char *name, uint32_t version, size_t size, uint32_t family)
{
   retrolab_get_interface_t get;
   const struct retrolab_interface_header *table;
   if (!host.debug.get_proc_address)
      return NULL;
   get = (retrolab_get_interface_t)host.debug.get_proc_address(RETROLAB_GET_INTERFACE_SYMBOL);
   if (!get)
      return NULL;
   table = (const struct retrolab_interface_header *)get(name, version);
   if (!table)
      return NULL;
   if (table->version != version || table->size < size) {
      host.debug.refused |= family;
      return NULL;
   }
   return table;
}

static void debug_attach(void)
{
   host.debug.cpu = (const struct retrolab_debug_cpu_v1 *)ask_interface(
         RETROLAB_DEBUG_CPU, 1, sizeof(struct retrolab_debug_cpu_v1), RL_DEBUG_CPU);
   host.debug.exec = (const struct retrolab_debug_exec_v1 *)ask_interface(
         RETROLAB_DEBUG_EXEC, 1, sizeof(struct retrolab_debug_exec_v1), RL_DEBUG_EXEC);
   host.debug.breaks = (const struct retrolab_debug_break_v1 *)ask_interface(
         RETROLAB_DEBUG_BREAK, 1, sizeof(struct retrolab_debug_break_v1), RL_DEBUG_BREAK);
   host.debug.disasm = (const struct retrolab_debug_disasm_v1 *)ask_interface(
         RETROLAB_DEBUG_DISASM, 1, sizeof(struct retrolab_debug_disasm_v1), RL_DEBUG_DISASM);
   host.debug.log = (const struct retrolab_debug_log_v1 *)ask_interface(
         RETROLAB_DEBUG_LOG, 1, sizeof(struct retrolab_debug_log_v1), RL_DEBUG_LOG);
   host.debug.calls = (const struct retrolab_debug_calls_v1 *)ask_interface(
         RETROLAB_DEBUG_CALLS, 1, sizeof(struct retrolab_debug_calls_v1), RL_DEBUG_CALLS);
}

/* What goes with the game: the interfaces (asked again for the next one), a
 * frame stopped in the middle, the map. */
static void debug_forget_game(void)
{
   host.debug.cpu = NULL;
   host.debug.exec = NULL;
   host.debug.breaks = NULL;
   host.debug.disasm = NULL;
   host.debug.log = NULL;
   host.debug.calls = NULL;
   host.debug.instruction_count = 0;
   host.debug.log_lost = 0;
   host.debug.frame_count = 0;
   host.debug.refused = 0;
   host.debug.mid_frame = false;
   memset(&host.debug.result, 0, sizeof(host.debug.result));
   forget_memory_map();
}

RL_API unsigned rl_debug_families(void)
{
   unsigned families = 0;
   if (rl_debug_region_count())
      families |= RL_DEBUG_MEMORY;
   if (host.debug.cpu)
      families |= RL_DEBUG_CPU;
   if (host.debug.exec)
      families |= RL_DEBUG_EXEC;
   if (host.debug.breaks)
      families |= RL_DEBUG_BREAK;
   if (host.debug.disasm)
      families |= RL_DEBUG_DISASM;
   if (host.debug.log)
      families |= RL_DEBUG_LOG;
   if (host.debug.calls)
      families |= RL_DEBUG_CALLS;
   return families;
}

RL_API unsigned rl_debug_refused(void)
{
   return host.debug.refused;
}

/* -- retrolab.debug.cpu -- */

static bool cpu_info_of(unsigned cpu, struct retrolab_cpu_info *info)
{
   memset(info, 0, sizeof(*info));
   return host.debug.cpu && host.debug.cpu->cpu_info(cpu, info);
}

static bool register_info_of(unsigned cpu, unsigned reg, struct retrolab_register_info *info)
{
   memset(info, 0, sizeof(*info));
   return host.debug.cpu && host.debug.cpu->register_info(cpu, reg, info);
}

static bool field_info_of(unsigned cpu, unsigned reg, unsigned field, struct retrolab_register_field *info)
{
   memset(info, 0, sizeof(*info));
   return host.debug.cpu && host.debug.cpu->field_info(cpu, reg, field, info);
}

RL_API unsigned rl_debug_cpu_count(void)
{
   return host.debug.cpu ? host.debug.cpu->cpu_count() : 0;
}

RL_API const char *rl_debug_cpu_name(unsigned cpu)
{
   struct retrolab_cpu_info info;
   return cpu_info_of(cpu, &info) ? info.name : NULL;
}

RL_API const char *rl_debug_cpu_architecture(unsigned cpu)
{
   struct retrolab_cpu_info info;
   return cpu_info_of(cpu, &info) ? info.architecture : NULL;
}

RL_API unsigned rl_debug_cpu_address_bits(unsigned cpu)
{
   struct retrolab_cpu_info info;
   return cpu_info_of(cpu, &info) ? info.address_bits : 0;
}

RL_API unsigned rl_debug_cpu_flags(unsigned cpu)
{
   struct retrolab_cpu_info info;
   return cpu_info_of(cpu, &info) ? info.flags : 0;
}

RL_API unsigned rl_debug_register_count(unsigned cpu)
{
   return host.debug.cpu ? host.debug.cpu->register_count(cpu) : 0;
}

RL_API const char *rl_debug_register_name(unsigned cpu, unsigned reg)
{
   struct retrolab_register_info info;
   return register_info_of(cpu, reg, &info) ? info.name : NULL;
}

RL_API const char *rl_debug_register_group(unsigned cpu, unsigned reg)
{
   struct retrolab_register_info info;
   return register_info_of(cpu, reg, &info) ? info.group : NULL;
}

RL_API unsigned rl_debug_register_bits(unsigned cpu, unsigned reg)
{
   struct retrolab_register_info info;
   return register_info_of(cpu, reg, &info) ? info.bits : 0;
}

RL_API unsigned rl_debug_register_flags(unsigned cpu, unsigned reg)
{
   struct retrolab_register_info info;
   return register_info_of(cpu, reg, &info) ? info.flags : 0;
}

RL_API unsigned rl_debug_field_count(unsigned cpu, unsigned reg)
{
   return host.debug.cpu ? host.debug.cpu->field_count(cpu, reg) : 0;
}

RL_API const char *rl_debug_field_name(unsigned cpu, unsigned reg, unsigned field)
{
   struct retrolab_register_field info;
   return field_info_of(cpu, reg, field, &info) ? info.name : NULL;
}

RL_API unsigned rl_debug_field_low_bit(unsigned cpu, unsigned reg, unsigned field)
{
   struct retrolab_register_field info;
   return field_info_of(cpu, reg, field, &info) ? info.low_bit : 0;
}

RL_API unsigned rl_debug_field_bits(unsigned cpu, unsigned reg, unsigned field)
{
   struct retrolab_register_field info;
   return field_info_of(cpu, reg, field, &info) ? info.bits : 0;
}

/* A register's value in two 32-bit halves, low first: JavaScript takes them
 * without 64-bit integers. Returns 1 when the register holds a value now. */
RL_API int rl_debug_register_read(unsigned cpu, unsigned reg, uint32_t *halves)
{
   uint64_t value = 0;
   if (!halves || !host.debug.cpu || !host.debug.cpu->register_read(cpu, reg, &value))
      return 0;
   halves[0] = (uint32_t)value;
   halves[1] = (uint32_t)(value >> 32);
   return 1;
}

RL_API int rl_debug_register_write(unsigned cpu, unsigned reg, uint32_t low, uint32_t high)
{
   uint64_t value = ((uint64_t)high << 32) | low;
   return host.debug.cpu && host.debug.cpu->register_write(cpu, reg, value) ? 1 : 0;
}

/* The address of the processor's next instruction, or -1. */
RL_API double rl_debug_next_instruction(unsigned cpu)
{
   uint64_t address = 0;
   if (!host.debug.cpu || !host.debug.cpu->next_instruction(cpu, &address))
      return -1;
   return (double)address;
}

RL_API size_t rl_debug_bus_read(unsigned cpu, double address, void *buffer, size_t length)
{
   if (!host.debug.cpu || !buffer || address < 0)
      return 0;
   return host.debug.cpu->bus_read(cpu, (uint64_t)address, buffer, length);
}

RL_API size_t rl_debug_bus_write(unsigned cpu, double address, const void *buffer, size_t length)
{
   if (!host.debug.cpu || !buffer || address < 0)
      return 0;
   return host.debug.cpu->bus_write(cpu, (uint64_t)address, buffer, length);
}

/* -- retrolab.debug.exec -- */

RL_API unsigned rl_debug_exec_flags(void)
{
   return host.debug.exec ? host.debug.exec->flags : 0;
}

/* 1 while a frame is stopped in the middle. */
RL_API int rl_debug_mid_frame(void)
{
   return host.debug.mid_frame ? 1 : 0;
}

/* Runs as `mode` asks (RETROLAB_EXEC_RUN, _STEP or _FINISH_FRAME), and
 * returns why it stopped (RETROLAB_EXEC_FRAME_END ...), or 0 when the core
 * runs in pieces of no size but a frame. From a frame's boundary it starts a
 * frame as rl_run_frame does: the input set for the next frame is latched,
 * and the picture and the sound of the frame are the new ones when it ends.
 * The details of the stop are read with rl_debug_result_*. */
RL_API int rl_debug_run(int mode, unsigned cpu, double budget)
{
   struct retrolab_exec_result result;
   unsigned cpus;
   if (!host.game_loaded || !host.debug.exec)
      return 0;
   /* A mode or a processor the core does not know is refused before a frame
    * starts: starting one hands the core the input for the next frame. So is
    * a run of a game the core asked to end. */
   cpus = host.debug.cpu ? host.debug.cpu->cpu_count() : 1;
   if (mode < RETROLAB_EXEC_RUN || mode > RETROLAB_EXEC_FINISH_FRAME || cpu >= cpus || host.ended) {
      memset(&host.debug.result, 0, sizeof(host.debug.result));
      host.debug.result.reason = RETROLAB_EXEC_ERROR;
      return RETROLAB_EXEC_ERROR;
   }
   if (!host.debug.mid_frame)
      begin_frame(true, RETRO_EXECUTION_PHASE_RETAINED);
   memset(&result, 0, sizeof(result));
   if (!host.debug.exec->run((uint32_t)mode, cpu, budget > 0 ? (uint64_t)budget : 0, &result)) {
      memset(&host.debug.result, 0, sizeof(host.debug.result));
      host.debug.result.reason = RETROLAB_EXEC_ERROR;
      return RETROLAB_EXEC_ERROR;
   }
   host.debug.result = result;
   if (result.reason == RETROLAB_EXEC_FRAME_END) {
      host.debug.mid_frame = false;
      host.frame_count++;
   } else if (result.reason != RETROLAB_EXEC_ERROR) {
      host.debug.mid_frame = true;
   }
   return (int)result.reason;
}

RL_API unsigned rl_debug_result_cpu(void)
{
   return host.debug.result.cpu;
}

RL_API double rl_debug_result_address(void)
{
   return (double)host.debug.result.address;
}

RL_API double rl_debug_result_executed(void)
{
   return (double)host.debug.result.executed;
}

RL_API unsigned rl_debug_result_breakpoint(void)
{
   return host.debug.result.breakpoint;
}

RL_API unsigned rl_debug_result_access(void)
{
   return host.debug.result.access;
}

RL_API double rl_debug_result_accessed(void)
{
   return (double)host.debug.result.accessed;
}

/* -- retrolab.debug.break -- */

RL_API unsigned rl_debug_break_kinds(unsigned cpu)
{
   return host.debug.breaks ? host.debug.breaks->kinds(cpu) : 0;
}

/* Replaces the list of breakpoints. Each takes six 32-bit words: the
 * processor, the kinds (RETROLAB_BREAK_), the first address in two halves,
 * low first, and the last address the same way. Returns 1 when the core took
 * the list; with 0 it keeps the one it had. */
RL_API int rl_debug_set_breakpoints(const uint32_t *words, unsigned count)
{
   struct retrolab_breakpoint *list = NULL;
   unsigned i;
   bool taken;
   if (!host.debug.breaks || (count && !words))
      return 0;
   if (count) {
      list = (struct retrolab_breakpoint *)calloc(count, sizeof(*list));
      if (!list)
         return 0;
   }
   for (i = 0; i < count; i++) {
      const uint32_t *w = words + (size_t)i * 6;
      list[i].cpu = w[0];
      list[i].kinds = w[1];
      list[i].first = ((uint64_t)w[3] << 32) | w[2];
      list[i].last = ((uint64_t)w[5] << 32) | w[4];
   }
   taken = host.debug.breaks->set(list, count);
   free(list);
   return taken ? 1 : 0;
}

/* -- retrolab.debug.disasm -- */

RL_API unsigned rl_debug_disassemble(unsigned cpu, double address, unsigned count)
{
   unsigned done;
   host.debug.instruction_count = 0;
   if (!host.debug.disasm || address < 0)
      return 0;
   if (count > RL_MAX_INSTRUCTIONS)
      count = RL_MAX_INSTRUCTIONS;
   memset(host.debug.instructions, 0, sizeof(host.debug.instructions));
   done = host.debug.disasm->disassemble(cpu, (uint64_t)address, count, host.debug.instructions);
   host.debug.instruction_count = done < count ? done : count;
   return host.debug.instruction_count;
}

RL_API double rl_debug_instruction_address(unsigned index)
{
   return index < host.debug.instruction_count ? (double)host.debug.instructions[index].address : -1;
}

RL_API unsigned rl_debug_instruction_size(unsigned index)
{
   return index < host.debug.instruction_count ? host.debug.instructions[index].size : 0;
}

RL_API const char *rl_debug_instruction_text(unsigned index)
{
   return index < host.debug.instruction_count ? host.debug.instructions[index].text : NULL;
}

/* -- retrolab.debug.log -- */

RL_API unsigned rl_debug_log_capacity(unsigned cpu)
{
   return host.debug.log ? host.debug.log->capacity(cpu) : 0;
}

RL_API int rl_debug_log_arm(unsigned cpu, unsigned entries)
{
   return host.debug.log && host.debug.log->arm(cpu, entries) ? 1 : 0;
}

/* The oldest instructions the log holds, at most `count`, copied into
 * `buffer` as the core writes them: rl_host.h gives their words. */
RL_API unsigned rl_debug_log_read(unsigned cpu, void *buffer, unsigned count)
{
   uint64_t lost = 0;
   unsigned done;
   host.debug.log_lost = 0;
   if (!host.debug.log || (count && !buffer))
      return 0;
   done = host.debug.log->read(cpu, (struct retrolab_logged_instruction *)buffer, count, &lost);
   host.debug.log_lost = lost;
   return done < count ? done : count;
}

/* How many instructions the last read found the log had let go unread. */
RL_API double rl_debug_log_lost(void)
{
   return (double)host.debug.log_lost;
}

/* The lines of logged instructions, read with rl_debug_instruction_* as the
 * disassembly's are. */
RL_API unsigned rl_debug_log_decode(unsigned cpu, const void *entries, unsigned count)
{
   unsigned done;
   host.debug.instruction_count = 0;
   if (!host.debug.log || !entries)
      return 0;
   if (count > RL_MAX_INSTRUCTIONS)
      count = RL_MAX_INSTRUCTIONS;
   memset(host.debug.instructions, 0, sizeof(host.debug.instructions));
   done = host.debug.log->decode(cpu, (const struct retrolab_logged_instruction *)entries, count,
         host.debug.instructions);
   host.debug.instruction_count = done < count ? done : count;
   return host.debug.instruction_count;
}

/* -- retrolab.debug.calls -- */

RL_API int rl_debug_calls_follow(unsigned cpu, int on)
{
   return host.debug.calls && host.debug.calls->follow(cpu, on != 0) ? 1 : 0;
}

/* How many frames the processor is in; the innermost of them are kept for
 * the rl_debug_frame_* functions. */
RL_API unsigned rl_debug_call_stack(unsigned cpu)
{
   unsigned depth;
   host.debug.frame_count = 0;
   if (!host.debug.calls)
      return 0;
   memset(host.debug.frames, 0, sizeof(host.debug.frames));
   depth = host.debug.calls->frames(cpu, host.debug.frames, RL_MAX_FRAMES);
   host.debug.frame_count = depth < RL_MAX_FRAMES ? depth : RL_MAX_FRAMES;
   return depth;
}

static const struct retrolab_call_frame *frame_at(unsigned index)
{
   return index < host.debug.frame_count ? &host.debug.frames[index] : NULL;
}

RL_API double rl_debug_frame_call(unsigned index)
{
   const struct retrolab_call_frame *frame = frame_at(index);
   return frame ? (double)frame->call : -1;
}

RL_API double rl_debug_frame_target(unsigned index)
{
   const struct retrolab_call_frame *frame = frame_at(index);
   return frame ? (double)frame->target : -1;
}

RL_API double rl_debug_frame_return(unsigned index)
{
   const struct retrolab_call_frame *frame = frame_at(index);
   return frame ? (double)frame->return_address : -1;
}

RL_API double rl_debug_frame_stack(unsigned index)
{
   const struct retrolab_call_frame *frame = frame_at(index);
   return frame ? (double)frame->stack : -1;
}

RL_API unsigned rl_debug_frame_kind(unsigned index)
{
   const struct retrolab_call_frame *frame = frame_at(index);
   return frame ? frame->kind : 0;
}

/* ---- options ------------------------------------------------------------ */

RL_API unsigned rl_option_count(void)
{
   return host.option_count;
}

RL_API const char *rl_option_key(unsigned index)
{
   return index < host.option_count ? host.options[index].key : NULL;
}

RL_API const char *rl_option_spec(unsigned index)
{
   return index < host.option_count ? host.options[index].spec : NULL;
}

RL_API const char *rl_option_value(unsigned index)
{
   return index < host.option_count ? host.options[index].value : NULL;
}

RL_API int rl_set_option(const char *key, const char *value)
{
   struct rl_option *option;
   if (!key || !value)
      return 0;
   option = find_option(key);
   if (!option) {
      /* Set before the core declared it: kept, and honoured when it does. */
      if (host.option_count == RL_MAX_OPTIONS)
         return 0;
      option = &host.options[host.option_count++];
      option->key = copy_string(key);
      option->spec = NULL;
      option->value = NULL;
   }
   replace_string(&option->value, value);
   host.options_changed = true;
   return 1;
}

/* ---- discs -------------------------------------------------------------- */

RL_API unsigned rl_disc_count(void)
{
   if (!host.disc.given || !host.disc.core.get_num_images)
      return 0;
   return host.disc.core.get_num_images();
}

RL_API int rl_disc_index(void)
{
   if (!host.disc.given || !host.disc.core.get_image_index)
      return -1;
   return (int)host.disc.core.get_image_index();
}

RL_API int rl_disc_ejected(void)
{
   if (!host.disc.given || !host.disc.core.get_eject_state)
      return 0;
   return host.disc.core.get_eject_state() ? 1 : 0;
}

RL_API int rl_disc_swap(unsigned index)
{
   struct retro_disk_control_ext_callback *core = &host.disc.core;
   bool was_open;
   if (!host.game_loaded || !host.disc.given || !core->set_eject_state || !core->set_image_index)
      return 0;
   if (core->get_num_images && index >= core->get_num_images())
      return 0;
   /* As a player does it: the tray opens, the disc changes, the tray closes. */
   was_open = core->get_eject_state && core->get_eject_state();
   if (!was_open && !core->set_eject_state(true))
      return 0;
   if (!core->set_image_index(index)) {
      /* Refused: the tray is left as it was. */
      if (!was_open)
         core->set_eject_state(false);
      return 0;
   }
   return core->set_eject_state(false) ? 1 : 0;
}

RL_API int rl_disc_can_start_on(void)
{
   return host.disc.extended && host.disc.core.set_initial_image ? 1 : 0;
}

RL_API int rl_disc_set_initial(unsigned index, const char *path)
{
   if (!rl_disc_can_start_on() || !path)
      return 0;
   host.disc.initial_index = index;
   replace_string(&host.disc.initial_path, path);
   host.disc.initial_pending = true;
   return 1;
}

/* ---- what the core asked of the host ------------------------------------ */

RL_API unsigned rl_env_count(void)
{
   return host.env_count;
}

RL_API unsigned rl_env_command(unsigned index)
{
   return index < host.env_count ? host.env[index].command : 0;
}

RL_API unsigned rl_env_calls(unsigned index)
{
   return index < host.env_count ? host.env[index].calls : 0;
}

RL_API int rl_env_result(unsigned index)
{
   return index < host.env_count ? host.env[index].result : 0;
}

RL_API const char *rl_last_message(void)
{
   return host.message;
}

RL_API int rl_ended(void)
{
   return host.ended ? 1 : 0;
}

RL_API void rl_set_log_level(int level)
{
   host.log_level = level;
}
