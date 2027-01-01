// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What code decides about words a model wrote: whether a quote is in its page, whether a number was read
 * anywhere, and which sources a text may name.
 */
import { plainLine, start, visible } from "../websearch/text.ts"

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
/** A model is asked for 40 words. */
const MAX_GIVEN_QUOTE = 1000
/** Fewer letters than this are in every page. */
const FEW_LETTERS = 12

const boundary = (s: string, i: number) => i < 0 || i >= s.length || s[i] === " "

/** The page's own words that a quote names, or undefined when the page doesn't have them. */
export const quoted = (page: Plain, quote: string): string | undefined => {
  // A model shortens with dots: the longest piece is still a quote.
  const piece = start(quote.replace(/\s+/g, " "), MAX_GIVEN_QUOTE)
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

/** A number without the zeros that end its decimals. In one pass: a page can hold one as long as itself. */
const shortest = (n: string): string => {
  if (!n.includes(".")) return n
  let end = n.length
  while (n[end - 1] === "0") end--
  return n.slice(0, n[end - 1] === "." ? end - 1 : end)
}

/**
 * The numbers in a text, each without what groups its digits. "1,200" and "1.200" are both 1200, and a
 * number written with a point or a comma is the same number.
 */
export const numbersIn = (s: string): Array<string> =>
  [...s.normalize("NFKC").matchAll(NUMBER)].map(([n]) =>
    shortest(
      n
        .replace(/[.,'’\u00a0\u202f ](?=\p{Nd}{3}(?!\p{Nd}))/gu, "")
        .replace(",", ".")
        .replace(/^0+(?=\d)/, "")
    )
  )

/** Whether each number of a text is among those known. One digit alone is as often a count of the model's own. */
export const numbersKnown = (s: string, known: ReadonlySet<string>): boolean =>
  numbersIn(s).every((n) => n.length < 2 || known.has(n))

const URLS = /(?:https?:\/\/|mailto:|\bwww\.)[^\s)\]>]+/gi

/** Applies f until it changes nothing: what it takes out of a text may bring together what it looks for. */
const settled = (s: string, f: (s: string) => string): string => {
  for (let last = ""; last !== s;) {
    last = s
    s = f(s)
  }
  return s
}

/** Source numbers in any way a model writes them: [1, 2], 【3】 or (source 4). */
const CITED = /[[(【](?:(?:sources?|notes?)\s*)?((?:\d+)(?:\s*[,;]\s*(?:(?:sources?|notes?)\s*)?\d+)*)\s*[\])】]/gi
/** A plain (3) stays what it is. */
const cites = (s: string) => !s.startsWith("(") || /source|note/i.test(s)
const BRACKETS = /[[\]【】]/g

/** More than any claim has, and little enough to look through again and again. */
const MAX_GIVEN = 4000

/** One line that may be shown and handed on: no address, picture, markup or source number, whoever wrote it. */
export const claimLine = (s: string, max: number): string =>
  plainLine(
    settled(start(visible(s).replace(/\s+/g, " "), MAX_GIVEN), (t) =>
      t
        .replace(/!\[/g, "[")
        .replace(/\]\([^)]*\)/g, "]")
        .replace(URLS, "")
        .replace(CITED, (all) => (cites(all) ? " " : all))
        .replace(/\[[\d\s,;]*\]/g, " ")
    )
      .replace(BRACKETS, " ")
      .replace(/[`*_#|<>]+/g, " ")
      .replace(/ +([.,;!?])/g, "$1"),
    max
  )

/** Stand for the brackets of a source number that may stay. */
const [OPEN, CLOSE] = ["\ue000", "\ue001"]

/** Source numbers one after another as [1][2], and no other square brackets. */
const cited = (s: string, allowed: ReadonlySet<number>) =>
  s
    .replace(CITED, (all: string, list: string) => {
      if (!cites(all)) return all
      const ns = [...new Set((list.match(/\d+/g) ?? []).map(Number))].filter((n) => allowed.has(n))
      return ns.length === 0 ? " " : ns.map((n) => OPEN + n + CLOSE).join("")
    })
    .replace(BRACKETS, " ")
    .replaceAll(OPEN, "[")
    .replaceAll(CLOSE, "]")

/** The source numbers a text names, in its order. */
export const citations = (s: string): Array<number> => [
  ...new Set([...s.matchAll(/\[(\d{1,4})\]/g)].map(([, n]) => Number(n)))
]

/** Several times what a request for a part of a report may answer. */
const MAX_TEXT = 12_000

/** Where a sentence ends: not after "3." or an initial, as in "N.V. Name". */
const SENTENCE = /(?<!(?:^|[\s.(])\p{Lu}\.)(?<=[^\s\d.][.!?。！？]["”’)]?(?:\s?\[\d{1,4}\]){0,12})\s+(?=[^\s[a-z])/u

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
  settled(
    start(visible(s), MAX_TEXT)
      .replace(/[\ue000\ue001]/g, "")
      .replace(/(\S)[^\S\n]+/g, "$1 "),
    (t) =>
      t
        .replace(/<[^>]{0,200}>/g, "")
        .replace(/!\[[^\]]{0,300}\](?:\([^)]{0,2000}\))?/g, "")
        .replace(/^ {0,3}\[[^\]\n]{1,300}\]:.*$/gm, "")
        .replace(/\]\([^)]{0,2000}\)/g, "]")
        .replace(URLS, "")
  )
    .split("\n")
    .map((line) => {
      const [, mark = "", rest = ""] = /^(\s*(?:[-*+] |\d+[.)] |> |#{1,6} )?)(.*)$/.exec(line)!
      const whole = cited(rest, allowed)
        .replace(/ {2,}/g, " ")
        .replace(/ ([.,;!?])/g, "$1")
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
