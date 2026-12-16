// A fingerprint of a core and a game: the machine state at fixed frames of a
// scripted match, as 64-bit summaries.
//
// Two places that run the same build of a core with the same game and the
// same script must give the same fingerprint, whatever runs them: Node, a
// browser, another browser, another computer. A netplay session between two
// of them depends on exactly that, so a fingerprint taken in each place a
// session may run, and found equal, is what says the build behaves the same
// there. The script, the clock and the frames are fixed here, so a
// fingerprint taken by another program that follows them is comparable too.
//
// This file uses nothing of Node or of a browser: the caller hands it the
// wrapper class and the module's factory.
//
// SPDX-License-Identifier: MIT

/** The calendar clock every fingerprint starts from, held: 1 Jan 2026, 12:00 UTC. */
export const FINGERPRINT_CLOCK = { startMs: Date.UTC(2026, 0, 1, 12, 0, 0), utcOffsetSeconds: 0, held: true }

/** The defaults: a minute of play, a point every five seconds, the first script. */
export const FINGERPRINT_DEFAULTS = { frames: 3600, every: 300, seed: 1, hold: 4 }

/** The twelve RetroPad buttons a script presses: B, Y, Select, Start, the d-pad, A, X, L, R. */
const BUTTON_BITS = 12

/** A seeded sequence of 32-bit numbers (mulberry32), the same everywhere. */
export function scriptRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}

/**
 * What the two players hold on every frame of a script: a new choice every
 * `hold` frames, three buttons at most each, Start only now and then so a
 * game is not paused most of the time.
 */
export function scriptedButtons(frames, seed, hold) {
  const next = scriptRandom(seed)
  const out = []
  let held = [0, 0]
  for (let frame = 0; frame < frames; frame++) {
    if (frame % hold === 0) {
      held = [0, 1].map(() => {
        let buttons = 0
        const count = next() % 4
        for (let i = 0; i < count; i++) {
          const bit = next() % BUTTON_BITS
          if (bit === 3 && next() % 8 !== 0) continue
          buttons |= 1 << bit
        }
        return buttons
      })
    }
    out.push(held)
  }
  return out
}

/** FNV-1a, 64 bits, over bytes: how a picture is summarised. */
export function fnv1a64(bytes) {
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i])
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash
}

const hex = (value) => value.toString(16).padStart(16, '0')

/**
 * Runs the script and returns the fingerprint: at every `every` frames, and
 * after the last, the frame number, the summary of the state and the summary
 * of the picture.
 *
 * @param {typeof import('../host/web/hosted-core.mjs').HostedCore} HostedCore
 * @param {(options?: object) => Promise<object>} createModule the module's factory
 * @param {{ game: Uint8Array, name: string, files?: Record<string, Uint8Array>, options?: Array<[string, string]>, frames?: number, every?: number, seed?: number, hold?: number }} input
 */
export async function fingerprint(HostedCore, createModule, input) {
  const frames = input.frames ?? FINGERPRINT_DEFAULTS.frames
  const every = input.every ?? FINGERPRINT_DEFAULTS.every
  const seed = input.seed ?? FINGERPRINT_DEFAULTS.seed
  const hold = input.hold ?? FINGERPRINT_DEFAULTS.hold
  const core = await HostedCore.create(createModule, {
    game: input.game.slice(),
    name: input.name,
    files: input.files ?? {},
    options: input.options ?? [],
    clock: FINGERPRINT_CLOCK,
  })
  try {
    const buttons = scriptedButtons(frames, seed, hold)
    const points = []
    const note = (frame) => {
      points.push({ frame, state: hex(core.stateHash()), picture: hex(fnv1a64(core.pictureBytes())) })
    }
    note(0)
    for (let frame = 0; frame < frames; frame++) {
      core.setInput(0, buttons[frame][0])
      core.setInput(1, buttons[frame][1])
      core.runFrame()
      core.takeAudio(1 << 20)
      if ((frame + 1) % every === 0 || frame + 1 === frames) note(frame + 1)
    }
    const info = core.info
    return { library: info.library, version: info.version, frames, every, seed, hold, points }
  } finally {
    core.unload()
  }
}

/** Where two fingerprints first part, or null when they agree everywhere. */
export function firstDifference(a, b) {
  const length = Math.max(a.points.length, b.points.length)
  for (let i = 0; i < length; i++) {
    const x = a.points[i]
    const y = b.points[i]
    if (!x || !y || x.frame !== y.frame || x.state !== y.state || x.picture !== y.picture) {
      return { index: i, a: x ?? null, b: y ?? null }
    }
  }
  return null
}
