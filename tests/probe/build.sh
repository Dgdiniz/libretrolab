#!/usr/bin/env bash
# Links the probe core with the host into a WebAssembly module.
#
# usage: tests/probe/build.sh <output (.mjs)>
#
# SPDX-License-Identifier: MIT
set -euo pipefail

output="$1"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

emcc -O2 \
  "$root/host/src/rl_host.c" "$root/tests/probe/probe_core.c" \
  -I"$root/host/include" -I"$root/host/src" \
  -Wall -Wextra -Wno-unused-parameter \
  --no-entry \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createCore \
  -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP16,UTF8ToString,stringToNewUTF8,FS \
  -sEXPORTED_FUNCTIONS=_malloc,_free \
  -sFILESYSTEM=1 \
  -o "$output"
