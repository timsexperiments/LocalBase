// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Texts as their words, for comparing what people, pages and models write. */

/** Words of the same text spelled another way are the same: case, accents' form, quotation marks, spacing. */
const LETTERS = /[\p{L}\p{M}\p{N}]/u

/** A text's letters and digits with single spaces between words, and where each was in it. */
export interface Plain {
  readonly text: string
  readonly at: ReadonlyArray<number>
  readonly original: string
}

export const plain = (original: string): Plain => {
  const out: Array<string> = []
  const at: Array<number> = []
  let gap = false
  let i = 0
  for (const c of original) {
    if (LETTERS.test(c)) {
      if (gap && out.length > 0) {
        out.push(" ")
        at.push(i)
      }
      gap = false
      for (const unit of c.normalize("NFKC").toLowerCase().split("")) {
        out.push(unit)
        at.push(i)
      }
    } else gap = true
    i += c.length
  }
  return { text: out.join(""), at, original }
}

/** The words of a question that say what it is about: not its short ones, which are in every text. */
export const terms = (question: string): Array<string> => [
  ...new Set(
    plain(question)
      .text.split(" ")
      .filter((w) => w.length > 3 || /\d/.test(w) || /[^\u0000-\u024f]/.test(w))
      .map((w) => (w.length > 6 ? w.slice(0, 6) : w))
  )
]
