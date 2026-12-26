#!/usr/bin/env bash
# Links the probe core with the host into a WebAssembly module.
#
# usage: tests/probe/build.sh <output (.mjs)> [gpu]
#
# With gpu, the host's support for drawing with the graphics card is linked in.
#
# SPDX-License-Identifier: MIT
set -euo pipefail

output="$1"
gpu=()
methods=HEAPU8,HEAP16,UTF8ToString,stringToNewUTF8,FS
if [ "${2:-}" = gpu ]; then
  gpu=(-DRL_HOST_GPU -sUSE_WEBGL2=1 -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2 -sFULL_ES3=1)
  methods+=,specialHTMLTargets,GL
fi
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

emcc -O2 \
  "$root/host/src/rl_host.c" "$root/tests/probe/probe_core.c" \
  -I"$root/host/include" -I"$root/host/src" \
  -Wall -Wextra -Wno-unused-parameter \
  --no-entry \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createCore \
  -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 \
  -sEXPORTED_RUNTIME_METHODS="$methods" \
  -sEXPORTED_FUNCTIONS=_malloc,_free \
  -sFILESYSTEM=1 \
  ${gpu[@]+"${gpu[@]}" --js-library "$root/host/src/rl_gl.js"} \
  -o "$output"
