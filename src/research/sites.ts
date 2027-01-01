// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which pages are the same page, the same site, or the same text. */
import { plain } from "./checks.ts"

/** Second levels under which sites are registered, for the countries that have them. */
const SECOND = new Set(["ac", "co", "com", "edu", "gob", "gouv", "gov", "gv", "ltd", "net", "nom", "or", "org", "sch"])

/** The site an address is on, whatever it puts before its name: news.example.co.uk is on example.co.uk. */
export const siteOf = (address: string): string => {
  const host = (URL.parse(address)?.hostname ?? "").replace(/\.$/, "")
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return host
  const labels = host.split(".")
  const country = labels.at(-1)?.length === 2 && SECOND.has(labels.at(-2) ?? "")
  return labels.slice(country ? -3 : -2).join(".")
}

const TRACKING = /^(?:utm_\w+|fbclid|gclid|msclkid|mc_[ce]id|ref|ref_src|igshid|cmpid)$/i

const withoutEnd = (path: string): string => {
  let end = path.length
  while (path[end - 1] === "/") end--
  return path.slice(0, end)
}

/** The same for two addresses of one page. */
export const pageKey = (address: string): string => {
  const u = URL.parse(address)
  if (u === null) return address
  for (const name of [...u.searchParams.keys()]) if (TRACKING.test(name)) u.searchParams.delete(name)
  u.searchParams.sort()
  return u.host.replace(/^(?:www|m|amp)\./, "") + withoutEnd(u.pathname) + u.search
}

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
