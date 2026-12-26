# Headers

`libretrolab.h` is this repository's: the extensions a core may offer
(`spec/debug.md`). A core that offers them carries a copy, as it carries
`libretro.h`.

## Vendored

`libretro.h` is the libretro API header, copied unchanged from the RetroArch
repository at commit `580245236` of 13 December 2026
(`libretro-common/include/libretro.h`). It carries its own MIT licence
statement at the top.

SHA-256: `b1d10dfb6d6c1e0565007e1c3700ca92c3ed2c8558de28ce5800816a2f050906`

A commit, not a release: the newest release (`v1.22.2`, November 2025) stops
before two requests the host answers: what becomes of the machine a frame
leaves (`RETRO_ENVIRONMENT_GET_EXECUTION_PHASE`), for rollback, and the
calendar clock (`RETRO_ENVIRONMENT_GET_CALENDAR_TIME_INTERFACE`), for consoles
that have one.
