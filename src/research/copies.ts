// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which pages have the same text. */
import { plain } from "../websearch/words.ts"

const RUN = 6
const KEPT = 128

/** A few numbers that stand for a text: the smallest hashes of its runs of words. */
export const fingerprint = (text: string): ReadonlySet<bigint> => {
  const words = plain(text).text.split(" ")
  const hashes = new Set<bigint>()
  for (let i = 0; i + RUN <= words.length; i++) hashes.add(Bun.hash.wyhash(words.slice(i, i + RUN).join(" ")))
  return new Set([...hashes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, KEPT))
}

/** Whether most of one text is in the other's: a press release, or an article passed on. */
export const repeats = (a: ReadonlySet<bigint>, b: ReadonlySet<bigint>): boolean => {
  if (a.size < 20 || b.size < 20) return false
  const smallest = [...new Set([...a, ...b])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).slice(0, KEPT)
  return smallest.filter((h) => a.has(h) && b.has(h)).length / smallest.length >= 0.5
}
