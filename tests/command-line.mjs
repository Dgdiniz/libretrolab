// The arguments of the tools beside this file: the files they take, in order,
// and their options, `--name value` or, for one that is only said, `--name`.
//
// SPDX-License-Identifier: MIT

/**
 * Reads the words of a command line. An option the tool does not have, or
 * one left without its value, is an error: passed over, it would run a test
 * other than the one asked for.
 *
 * @param {string[]} words what follows the script's name
 * @param {{ valued: string[], said?: string[] }} options the names of those
 *   that take a value, and of those only said
 */
export function readCommandLine(words, { valued, said = [] }) {
  const files = []
  const given = new Map()
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (!word.startsWith('--')) {
      files.push(word)
      continue
    }
    const name = word.slice(2)
    if (said.includes(name)) {
      given.set(name, [])
      continue
    }
    if (!valued.includes(name)) throw new Error(`no such option: ${word}`)
    if (i + 1 === words.length) throw new Error(`${word} takes a value`)
    given.set(name, [...(given.get(name) ?? []), words[++i]])
  }
  return {
    files,
    /** Whether an option was given. */
    has: (name) => given.has(name),
    /** The value of an option, or `fallback` for one not given. */
    value: (name, fallback) => given.get(name)?.[0] ?? fallback,
    /** Every value of an option that may be given several times. */
    every: (name) => given.get(name) ?? [],
    /** The same, each a `key=value`: the value goes on past any other `=`. */
    pairs: (name) =>
      (given.get(name) ?? []).map((text) => {
        const at = text.indexOf('=')
        if (at < 1) throw new Error(`--${name} takes key=value, not ${text}`)
        return [text.slice(0, at), text.slice(at + 1)]
      }),
  }
}

/** The command line of a tool that needs `files` files: anything wrong with it prints the usage and ends the tool. */
export function commandLineOf(usage, files, options) {
  try {
    const line = readCommandLine(process.argv.slice(2), options)
    if (line.files.length < files) throw new Error('a file is missing')
    return line
  } catch (error) {
    console.error(`${error.message}\nusage: ${usage}`)
    process.exit(2)
  }
}
