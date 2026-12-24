// host/src/rl_threads.js, which keeps the page of a module with threads from
// waiting for letters with a wait nothing ends. The library is evaluated here
// with stand-ins for what Emscripten links beside it, so the test needs no
// build.
//
// usage: node --test tests/threads-library.test.mjs
//
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../host/src/rl_threads.js', import.meta.url), 'utf8')

/** The library's functions as Emscripten links them, on the page or in a worker, and the waits its own function made. */
function library(inWorker) {
  const waits = []
  const emscripten = { _emscripten_thread_mailbox_await: (thread) => { waits.push(thread) } }
  let entries
  new Function('addToLibrary', 'LibraryManager', source)((given) => { entries = given }, { library: emscripten })
  // A library's functions are written into the module's script as they read,
  // where `$name` is a plain name and Emscripten's variables are beside them.
  const link = new Function(
    'ENVIRONMENT_IS_PTHREAD', 'rlWaitForLetters',
    `return ${entries._emscripten_thread_mailbox_await}`,
  )
  return { wait: link(inWorker, entries.$rlWaitForLetters), waits, entries }
}

test('the page makes no wait, which it could never end', () => {
  const { wait, waits } = library(false)
  wait(4096)
  assert.deepEqual(waits, [])
})

test('a worker waits as Emscripten has it wait', () => {
  const { wait, waits } = library(true)
  wait(4096)
  assert.deepEqual(waits, [4096])
})

test('each function names what it needs linked beside it', () => {
  const { entries } = library(true)
  assert.deepEqual(entries._emscripten_thread_mailbox_await__deps, ['$rlWaitForLetters'])
  assert.deepEqual(entries.$rlWaitForLetters__deps, ['$checkMailbox'])
})
