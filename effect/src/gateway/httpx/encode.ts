// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading request bytes as JSON text. */

// A byte order mark is kept, so JSON.parse refuses it.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

export const utf8Text = (b: Uint8Array): string => decoder.decode(b)

/** Deeper values are refused, so that walking a parsed body can't overflow the stack. */
export const MAX_NESTING_DEPTH = 10000

/** Whether text nests arrays and objects deeper than {@link MAX_NESTING_DEPTH}. */
export const tooDeep = (text: string): boolean => {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (inString) {
      if (c === 0x5c) i++
      else if (c === 0x22) inString = false
    } else if (c === 0x22) inString = true
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > MAX_NESTING_DEPTH) return true
    } else if (c === 0x7d || c === 0x5d) depth--
  }
  return false
}
