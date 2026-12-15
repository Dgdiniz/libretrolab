/*
 * rl_host: a small libretro frontend that is linked into one core.
 * See rl_host.h for what it offers.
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

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define RL_API EMSCRIPTEN_KEEPALIVE
#else
#define RL_API
#endif

/* Room for the samples of one frame. A core at 48 kHz and 50 frames a second
 * produces 960; the rest is margin for cores that deliver in uneven bursts. */
#define RL_AUDIO_CAPACITY 16384
#define RL_ENV_LOG_CAPACITY 128
#define RL_MAX_OPTIONS 256
#define RL_MAX_CONTENT_OVERRIDES 16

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
   unsigned frame_width;
   unsigned frame_height;
   bool frame_fresh;

   /* sound */
   int16_t audio[RL_AUDIO_CAPACITY * 2];
   size_t audio_frames;
   size_t audio_overflowed;

   /* input */
   uint32_t input_next[RL_MAX_PORTS];
   uint32_t input_latched[RL_MAX_PORTS];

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

   /* the calendar clock */
   bool clock_set;
   bool clock_held;
   struct retro_calendar_time clock_start;
   struct timespec clock_real_at_start;
   bool zone_set;
   struct retro_calendar_zone zone;

   char *system_dir;
   char *save_dir;
   char *message;
   int log_level;
} host = { .pixel_format = RETRO_PIXEL_FORMAT_0RGB1555, .log_level = RETRO_LOG_WARN };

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
         struct rl_option *option = variable->key ? find_option(variable->key) : NULL;
         variable->value = option ? option->value : NULL;
         return option ? ANSWERED(command) : DECLINED(command);
      }
      case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
         *(bool *)data = host.options_changed;
         host.options_changed = false;
         return ANSWERED(command);

      case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_INPUT_MAX_USERS:
         *(unsigned *)data = RL_MAX_PORTS;
         return ANSWERED(command);

      /* Bit 0: the picture is wanted. Bit 1: the sound is wanted. Bit 2: the
       * states are short-lived. */
      case RETRO_ENVIRONMENT_GET_AUDIO_VIDEO_ENABLE:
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

      case RETRO_ENVIRONMENT_SET_GEOMETRY:
         host.av.geometry = *(const struct retro_game_geometry *)data;
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO:
         host.av = *(const struct retro_system_av_info *)data;
         return ANSWERED(command);

      case RETRO_ENVIRONMENT_SET_MESSAGE:
         replace_string(&host.message, ((const struct retro_message *)data)->msg);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_SET_MESSAGE_EXT:
         replace_string(&host.message, ((const struct retro_message_ext *)data)->msg);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_MESSAGE_INTERFACE_VERSION:
         *(unsigned *)data = 1;
         return ANSWERED(command);

      case RETRO_ENVIRONMENT_SET_CONTENT_INFO_OVERRIDE:
         declare_content_overrides((const struct retro_system_content_info_override *)data);
         return ANSWERED(command);
      case RETRO_ENVIRONMENT_GET_GAME_INFO_EXT:
         if (!host.game_path)
            return DECLINED(command);
         *(const struct retro_game_info_ext **)data = &host.game_ext;
         return ANSWERED(command);

      /* Descriptions the host has no use for yet: accepted, so the core goes
       * on as it would under any frontend. */
      case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
      case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
      case RETRO_ENVIRONMENT_SET_SUBSYSTEM_INFO:
      case RETRO_ENVIRONMENT_SET_MEMORY_MAPS:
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
      case RETRO_ENVIRONMENT_GET_PREFERRED_HW_RENDER:
      case RETRO_ENVIRONMENT_SET_HW_RENDER:
      case RETRO_ENVIRONMENT_SET_ROTATION:
      case RETRO_ENVIRONMENT_SET_KEYBOARD_CALLBACK:
      case RETRO_ENVIRONMENT_SET_FRAME_TIME_CALLBACK:
      case RETRO_ENVIRONMENT_SET_AUDIO_CALLBACK:
      case RETRO_ENVIRONMENT_SET_AUDIO_BUFFER_STATUS_CALLBACK:
      case RETRO_ENVIRONMENT_SET_DISK_CONTROL_INTERFACE:
      case RETRO_ENVIRONMENT_GET_DISK_CONTROL_INTERFACE_VERSION:
      case RETRO_ENVIRONMENT_SET_DISK_CONTROL_EXT_INTERFACE:
      case RETRO_ENVIRONMENT_SET_PROC_ADDRESS_CALLBACK:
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
   uint32_t *out;

   /* A NULL frame repeats the previous picture. */
   if (!host.presenting || !data || data == RETRO_HW_FRAME_BUFFER_VALID)
      return;
   if ((size_t)width * height > host.frame_capacity) {
      uint32_t *grown = (uint32_t *)realloc(host.frame, (size_t)width * height * sizeof(uint32_t));
      if (!grown)
         return;
      host.frame = grown;
      host.frame_capacity = (size_t)width * height;
   }
   out = host.frame;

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
   host.frame_width = width;
   host.frame_height = height;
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

static int16_t RETRO_CALLCONV on_input_state(unsigned port, unsigned device, unsigned index, unsigned id)
{
   (void)index;
   if (port >= RL_MAX_PORTS || (device & RETRO_DEVICE_MASK) != RETRO_DEVICE_JOYPAD)
      return 0;
   if (id == RETRO_DEVICE_ID_JOYPAD_MASK)
      return (int16_t)(host.input_latched[port] & 0xffffu);
   return id < 16 ? (int16_t)((host.input_latched[port] >> id) & 1u) : 0;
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

   if (!retro_load_game(&game)) {
      forget_game();
      return 0;
   }
   memset(&host.av, 0, sizeof(host.av));
   retro_get_system_av_info(&host.av);
   for (port = 0; port < 2; port++)
      retro_set_controller_port_device(port, RETRO_DEVICE_JOYPAD);
   host.frame_count = 0;
   host.audio_frames = 0;
   host.audio_overflowed = 0;
   host.frame_fresh = false;
   host.game_loaded = true;
   return 1;
}

RL_API void rl_unload_game(void)
{
   if (!host.game_loaded)
      return;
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
}

RL_API void rl_reset(void)
{
   if (host.game_loaded)
      retro_reset();
}

RL_API void *rl_alloc(size_t size)
{
   return malloc(size);
}

RL_API void rl_free(void *pointer)
{
   free(pointer);
}

/* ---- running ------------------------------------------------------------ */

static void run_one(bool presenting, enum retro_execution_phase phase)
{
   if (!host.game_loaded)
      return;
   memcpy(host.input_latched, host.input_next, sizeof(host.input_latched));
   host.presenting = presenting;
   host.phase = phase;
   host.audio_frames = 0;
   host.frame_fresh = false;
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

/* ---- picture and sound -------------------------------------------------- */

RL_API const uint8_t *rl_video_data(void)
{
   return (const uint8_t *)host.frame;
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

RL_API unsigned rl_base_width(void)
{
   return host.av.geometry.base_width;
}

RL_API unsigned rl_base_height(void)
{
   return host.av.geometry.base_height;
}

RL_API unsigned rl_max_width(void)
{
   return host.av.geometry.max_width;
}

RL_API unsigned rl_max_height(void)
{
   return host.av.geometry.max_height;
}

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

RL_API int rl_state_save(void *buffer, size_t size)
{
   if (!host.game_loaded || !buffer)
      return 0;
   /* Cleared first: a core may report more room than a state fills, and what
    * it leaves untouched would otherwise be whatever the buffer held before,
    * so two machines in the same state would give different bytes. */
   memset(buffer, 0, size);
   return retro_serialize(buffer, size) ? 1 : 0;
}

RL_API int rl_state_load(const void *buffer, size_t size)
{
   return host.game_loaded && retro_unserialize(buffer, size) ? 1 : 0;
}

RL_API int rl_state_hash(uint32_t *halves)
{
   /* FNV-1a, 64 bits, over the state as the core serializes it. The buffer is
    * cleared first: a core may report more room than a state fills, and what
    * it leaves untouched must not reach the summary. */
   uint64_t hash = 0xcbf29ce484222325ull;
   size_t size = host.game_loaded ? retro_serialize_size() : 0;
   size_t i;
   if (!size || !halves)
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
   struct rl_option *option = find_option(key);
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

RL_API void rl_set_log_level(int level)
{
   host.log_level = level;
}
