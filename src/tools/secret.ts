// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Takes a server's secret out of what the server says. Both can be chosen to make a search slow, and nothing
 * else runs meanwhile, so the time depends only on how long the text is (Knuth, Morris and Pratt's search).
 */

const MARK = "[the secret]"
/** Shorter ones are in too much that has nothing to do with them. */
export const SHORTEST = 6
/** How deep JSON may stand in JSON for a secret in it to be found. */
export const MAX_LAYERS = 4

const BACKSLASH = 0x5c

/** The four hex digits from i on, or -1. */
const hexAt = (codes: Uint16Array, i: number, length: number): number => {
  if (i + 4 > length) return -1
  let value = 0
  for (let k = i; k < i + 4; k++) {
    const c = codes[k]!
    const lower = c | 0x20
    const digit = c >= 0x30 && c <= 0x39 ? c - 0x30 : lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1
    if (digit < 0) return -1
    value = value * 16 + digit
  }
  return value
}

/**
 * Undoes one layer of the escapes JSON may write a visible character with, in place, and gives the new length.
 * from[i] stays where character i begins in the text, and from[length] where the text ends.
 */
const unescape = (codes: Uint16Array, from: Int32Array, length: number): number => {
  const end = from[length]!
  let out = 0
  for (let i = 0; i < length;) {
    let code = codes[i]!
    let size = 1
    if (code === BACKSLASH && i + 1 < length) {
      const next = codes[i + 1]!
      const hex = next === 0x75 ? hexAt(codes, i + 2, length) : -1
      if (hex >= 0) {
        code = hex
        size = 6
      } else if (next === BACKSLASH || next === 0x22 || next === 0x2f) {
        code = next
        size = 2
      }
    }
    codes[out] = code
    from[out++] = from[i]!
    i += size
  }
  from[out] = end
  return out
}

/** For each place in the secret, how much of its beginning also ends there. */
const overlaps = (secret: string): Int32Array => {
  const table = new Int32Array(secret.length)
  for (let i = 1, k = 0; i < secret.length; i++) {
    while (k > 0 && secret[i] !== secret[k]) k = table[k - 1]!
    if (secret[i] === secret[k]) k++
    table[i] = k
  }
  return table
}

/** Takes a secret out of text, as it is or as JSON writes it, also inside other JSON. */
export const withoutSecret = (secret: string): ((text: string) => string) => {
  if (secret.length < SHORTEST) return (text) => text
  const wanted = Uint16Array.from(secret, (c) => c.charCodeAt(0))
  const table = overlaps(secret)
  // A long number loses its last digits when JSON is read.
  const asNumber = /^[1-9]\d*$/.test(secret) ? String(Number(secret)) : secret

  return (text) => {
    if (text === asNumber) return MARK
    if (text.length < secret.length) return text
    const codes = new Uint16Array(text.length)
    const from = new Int32Array(text.length + 1)
    for (let i = 0; i < text.length; i++) {
      codes[i] = text.charCodeAt(i)
      from[i] = i
    }
    from[text.length] = text.length

    /** Where the secret that begins at a place ends, or 0. */
    let ends: Int32Array | undefined
    let length = text.length
    for (let layer = 0; ; layer++) {
      for (let i = 0, k = 0; i < length; i++) {
        while (k > 0 && codes[i] !== wanted[k]) k = table[k - 1]!
        if (codes[i] === wanted[k]) k++
        if (k < wanted.length) continue
        ends ??= new Int32Array(text.length)
        const begin = from[i + 1 - k]!
        ends[begin] = Math.max(ends[begin]!, from[i + 1]!)
        k = table[k - 1]!
      }
      if (layer === MAX_LAYERS) break
      const shorter = unescape(codes, from, length)
      if (shorter === length) break
      length = shorter
    }
    if (ends === undefined) return text

    const out: Array<string> = []
    let kept = 0
    for (let i = 0; i < text.length; i++) {
      let end = ends[i]!
      if (end === 0) continue
      out.push(text.slice(kept, i), MARK)
      // What overlaps it goes too.
      while (++i < end) end = Math.max(end, ends[i]!)
      kept = end
      i = end - 1
    }
    out.push(text.slice(kept))
    return out.join("")
  }
}
