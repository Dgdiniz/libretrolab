// Takes the fingerprint of a core and a game in Node (see fingerprint-core.mjs).
//
// usage: node fingerprint.mjs <module.mjs> <game file> [--frames N] [--every N] [--seed N]
//          [--system <file>]... [--option key=value]... [--json <out.json>] [--compare <other.json>]
//
// --compare reads a fingerprint taken elsewhere (another browser, another
// computer) and says whether the two agree, and where they first part.
//
// SPDX-License-Identifier: MIT
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HostedCore } from '../host/web/hosted-core.mjs'
import { commandLineOf } from './command-line.mjs'
import { FINGERPRINT_DEFAULTS, fingerprint, firstDifference } from './fingerprint-core.mjs'

const line = commandLineOf(
  'node fingerprint.mjs <module.mjs> <game file> [--frames N] [--every N] [--seed N] [--system <file>]... [--option key=value]... [--json <out.json>] [--compare <other.json>]',
  2,
  { valued: ['frames', 'every', 'seed', 'json', 'compare', 'system', 'option'] },
)
const [modulePath, gamePath] = line.files.map((p) => resolve(p))
const { default: createModule } = await import(pathToFileURL(modulePath).href)
const files = Object.fromEntries(line.every('system').map((path) => [basename(path), readFileSync(resolve(path))]))
const options = line.pairs('option')

const result = await fingerprint(HostedCore, createModule, {
  game: new Uint8Array(readFileSync(gamePath)),
  name: basename(gamePath),
  files,
  options,
  frames: Number(line.value('frames', FINGERPRINT_DEFAULTS.frames)),
  every: Number(line.value('every', FINGERPRINT_DEFAULTS.every)),
  seed: Number(line.value('seed', FINGERPRINT_DEFAULTS.seed)),
})
result.where = `node ${process.version}`

console.log(`${result.library} ${result.version}, ${basename(gamePath)}: ${result.frames} frames, script ${result.seed}`)
for (const point of result.points) console.log(`  frame ${String(point.frame).padStart(6)}  state ${point.state}  picture ${point.picture}`)
const json = line.value('json')
if (json) writeFileSync(resolve(json), `${JSON.stringify(result, null, 2)}\n`)

const compare = line.value('compare')
if (compare) {
  const other = JSON.parse(readFileSync(resolve(compare), 'utf8'))
  const difference = firstDifference(result, other)
  if (difference === null) {
    console.log(`the same as ${other.where ?? compare}`)
  } else {
    console.log(`NOT the same as ${other.where ?? compare}: first at point ${difference.index}`)
    console.log(`  here:  ${JSON.stringify(difference.a)}`)
    console.log(`  there: ${JSON.stringify(difference.b)}`)
    process.exitCode = 1
  }
}
