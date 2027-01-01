// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What code decides about words a model wrote: whether a quote is in its page, whether a number was read
 * anywhere, and which sources a text may name.
 */
import { plainLine } from "../websearch/text.ts"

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

export const MAX_QUOTE = 300
/** Fewer letters than this are in every page. */
const FEW_LETTERS = 12

const boundary = (s: string, i: number) => i < 0 || i >= s.length || s[i] === " "

/** The page's own words that a quote names, or undefined when the page doesn't have them. */
export const quoted = (page: Plain, quote: string): string | undefined => {
  // A model shortens with dots: the longest piece is still a quote.
  const piece = quote
    .split(/\s*(?:…|\.{3,}|\[\.*\])\s*/)
    .map((s) => plain(s).text)
    .reduce((a, b) => (b.length > a.length ? b : a), "")
  if (piece.length < FEW_LETTERS) return undefined
  for (let from = page.text.indexOf(piece); from >= 0; from = page.text.indexOf(piece, from + 1)) {
    const end = from + piece.length
    // "It is 15" isn't in "it is 150".
    if (!boundary(page.text, from - 1) || !boundary(page.text, end)) continue
    const last = page.at[end - 1]!
    const size = String.fromCodePoint(page.original.codePointAt(last)!).length
    return plainLine(page.original.slice(page.at[from]!, last + size), MAX_QUOTE)
  }
  return undefined
}

const NUMBER = /\p{Nd}+(?:[.,'’\u00a0\u202f ]\p{Nd}{3}(?!\p{Nd}))*(?:[.,]\p{Nd}+)?/gu

/**
 * The numbers in a text, each without what groups its digits. "1,200" and "1.200" are both 1200, and a
 * number written with a point or a comma is the same number.
 */
export const numbersIn = (s: string): Array<string> =>
  [...s.normalize("NFKC").matchAll(NUMBER)].map(([n]) =>
    n
      .replace(/[.,'’\u00a0\u202f ](?=\p{Nd}{3}(?!\p{Nd}))/gu, "")
      .replace(",", ".")
      .replace(/^0+(?=\d)/, "")
      .replace(/(\.\d*?)0+$/, "$1")
      .replace(/\.$/, "")
  )

/** Whether each number of a text is among those known. One digit alone is as often a count of the model's own. */
export const numbersKnown = (s: string, known: ReadonlySet<string>): boolean =>
  numbersIn(s).every((n) => n.length < 2 || known.has(n))

const URLS = /\b(?:https?:\/\/|www\.)[^\s)\]>]+/gi

/** One line that may be shown and handed on: no address, picture, markup or source number of a model's making. */
export const claimLine = (s: string, max: number): string =>
  plainLine(
    s
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(URLS, "")
      .replace(/\[\d+(?:\s*,\s*\d+)*\]/g, "")
      .replace(/[`*_#|<>]+/g, " ")
      .replace(/\s+([.,;:!?])/g, "$1"),
    max
  )

const CITED = /[[(【](?:(?:sources?|notes?)\s*)?((?:\d+)(?:\s*[,;]\s*(?:(?:sources?|notes?)\s*)?\d+)*)[\])】]/gi

/** Source numbers one after another as [1][2]. A plain (3) stays what it is: only [3] or (source 3) cites. */
const cited = (s: string, allowed: ReadonlySet<number>) =>
  s.replace(CITED, (all: string, list: string) => {
    if (all.startsWith("(") && !/source|note/i.test(all)) return all
    const ns = [...new Set((list.match(/\d+/g) ?? []).map(Number))]
    return ns
      .filter((n) => allowed.has(n))
      .map((n) => `[${n}]`)
      .join("")
  })

/** The source numbers a text names, in its order. */
export const citations = (s: string): Array<number> => [
  ...new Set([...s.matchAll(/\[(\d{1,4})\]/g)].map(([, n]) => Number(n)))
]

/** Where a sentence ends: not after "3." or an initial, as in "N.V. Name". */
const SENTENCE = /(?<!(?:^|[\s.(])\p{Lu}\.)(?<=[^\s\d.][.!?。！？]["”’)]?(?:\s?\[\d+\])*)\s+(?=[^\s[a-z])/u

/**
 * A model's paragraph as it may stand in a report: no address or picture, only source numbers it was given,
 * and no sentence with a figure that isn't in what it cites. One that cites nothing is held to what the rest
 * of its line cites. known gives the figures of some sources.
 */
export const checkedText = (
  s: string,
  allowed: ReadonlySet<number>,
  known: (sources: ReadonlyArray<number>) => ReadonlySet<string>
): string =>
  s
    .replace(/<[^>]{0,200}>/g, "")
    .replace(/!\[[^\]]*\](?:\([^)]*\))?/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^ {0,3}\[[^\]]+\]:.*$/gm, "")
    .replace(URLS, "")
    .split("\n")
    .map((line) => {
      const [, mark = "", rest = ""] = /^(\s*(?:[-*+] |\d+[.)] |> |#{1,6} )?)(.*)$/.exec(line)!
      const whole = cited(rest, allowed).replace(/ +([.,;!?])/g, "$1")
      const kept = whole
        .split(SENTENCE)
        .filter((sentence) => {
          const own = citations(sentence)
          return numbersKnown(sentence.replace(/\[\d+\]/g, ""), known(own.length > 0 ? own : citations(whole)))
        })
        .join(" ")
        .replace(/\s+((?:\[\d+\])+)/g, " $1")
        .trimEnd()
      return kept === "" ? (rest.trim() === "" ? line.trim() : undefined) : mark + kept
    })
    .filter((line) => line !== undefined)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

/** A text's sentences, each with where it starts, so that some can be put right in place. */
export const sentences = (s: string): Array<{ readonly at: number; readonly text: string }> => {
  let at = 0
  return s.split("\n").flatMap((line) => {
    const from = at
    at += line.length + 1
    let i = 0
    return line.split(SENTENCE).flatMap((text) => {
      const start = line.indexOf(text, i)
      i = start + text.length
      return text.trim() === "" ? [] : { at: from + start, text }
    })
  })
}
