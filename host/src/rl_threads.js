// How the page hears from the threads of a module.
//
// Linked into a module built with threads (--js-library, beside -pthread). It
// stands before Emscripten's _emscripten_thread_mailbox_await and lets only
// the module's workers through to it.
//
// A thread has a mailbox, in which another leaves it work, and where the
// browser has Atomics.waitAsync it waits there to be told of a letter, each
// letter starting the next wait. On the page that never ends: a module has no
// call that ends it, and a browser keeps a wait, with the memory it is on,
// for as long as the page that made it lives. So a page kept the whole memory
// of every module it was done with, whether it had ended the module's workers
// or not: 600 MB more at each game closed, on the core of a console with a
// large memory.
//
// Without the wait, whoever leaves the page a letter tells it with a message
// (postMessage), as Emscripten does where the browser has no
// Atomics.waitAsync. A worker's wait goes with the worker.
//
// SPDX-License-Identifier: MIT

addToLibrary({
  $rlWaitForLetters__deps: ['$checkMailbox'],
  $rlWaitForLetters: LibraryManager.library._emscripten_thread_mailbox_await,

  _emscripten_thread_mailbox_await__deps: ['$rlWaitForLetters'],
  _emscripten_thread_mailbox_await: (pthread_ptr) => {
    if (ENVIRONMENT_IS_PTHREAD) rlWaitForLetters(pthread_ptr);
  },
});
