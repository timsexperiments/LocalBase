// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which of a page's links may lead on to an answer. */
import { pageKey, siteOf } from "./address.ts"
import { plainLine } from "./text.ts"
import { plain, terms } from "./words.ts"

export interface Link {
  readonly url: string
  readonly words: string
  /** The line it is in, if that is known. */
  readonly near?: string
}

/** Words of a question that lines on any subject share. */
const COMMON = new Set(
  plain(
    "what when where which who whom whose why how with from that this these those have does did were was will would could should there their they about into than then them your also most many much some tell find please"
  ).text.split(" ")
)

/** Places that take something from a reader, and never tell. */
const TAKES =
  /\/\/(?:[\w-]+\.)*(?:doubleclick\.net|googleadservices\.com|googlesyndication\.com|taboola\.com|outbrain\.com)\/|\/(?:sharer|intent|share|shareArticle|submit|dialog\/share|pin\/create)(?:[/.?]|$)|[?&]action=(?:edit|history|info|raw)\b|[?&](?:oldid|redlink|replytocom)=|\/issues\/new\b|\/(?:Special|User|User_talk|Talk|Help|Category|Template|Portal|Wikipedia):/i
/** Files that are no page of text. */
const FILE =
  /\.(?:pdf|docx?|xlsx?|pptx?|zip|gz|tgz|dmg|exe|pkg|deb|rpm|iso|jpe?g|png|gif|svg|webp|mp[34]|m4[av]|mov|webm|ics|csv|epub)$/i
/** What is beside the matter on every site. They stay when their words answer to the question. */
const AROUND =
  /\/(?:log-?in|sign-?in|sign-?up|register|account|subscribe|newsletter|cart|checkout|privacy(?:-policy)?|terms(?:-of-\w+)?|cookies?|contact(?:-us)?|advertis\w+|careers|jobs|donate|feed|rss)(?:[/.?]|$)/i
/** A link's words that don't say where it leads. */
const SAYS_NOTHING =
  /^(?:\W*|\W*(?:(?:click|see|read|learn|find out|view|show|continue)\s)?(?:here|more|this|link|details|reading|source|next|previous|edit|share|website|article|page)\W*|\d+)$/iu

const MAX_LABEL = 80

/** A line this short names a thing and its value, such as "Architect | Jane Doe". */
const SHORT_LINE = 80

/** Of the lines a link is in, how many are looked at. */
const MAX_LINES = 4

const pathOf = (url: string) => url.replace(/^https?:\/\/[^/]*/, "")

const LANGUAGES = new Intl.DisplayNames("en", { type: "language", fallback: "none" })
/** Which two letters are a language's, as far as they were asked about. */
const known = new Map<string, boolean>()
/** da, en-GB or zh-Hans. */
const isLanguage = (part: string): boolean => {
  if (!/^[a-z]{2}(?:[-_][A-Za-z]{2,4})?$/.test(part)) return false
  const code = part.slice(0, 2)
  const answer = known.get(code) ?? LANGUAGES.of(code) !== undefined
  known.set(code, answer)
  return answer
}
const VERSION = /^(?:(?:latest-)?v\d+(?:[.-][\dx]+)*|\d+(?:\.(?:\d+|x))+|latest|stable|current|devel)$/i
/** A whole number is a version where those stand, and elsewhere a chapter, a season or an item. */
const NUMBER = /^\d{1,3}$/
const DOCS = /^(?:docs?|documentation|manual|guide|reference|api)$/i

/**
 * An address on its site without what names a language or a version, so that it is the same for a page's
 * translations and versions. The last part of a path stays, as it says which page it is: a release's notes are
 * no other version of another's. Only a language may stand alone, for a site's front page in it.
 */
const pageOf = (url: string): string => {
  const [path = "", query = ""] = pathOf(`https://${pageKey(url)}`).split("?")
  const parts = path.split("/").filter((part) => part !== "")
  // The part before this one, without languages.
  let before: string | undefined
  const kept = parts.filter((part, i) => {
    const isLast = i === parts.length - 1
    if (isLast && i > 0) return true
    if (isLanguage(part)) return false
    const isVersion = VERSION.test(part) || (NUMBER.test(part) && (before === undefined || DOCS.test(before)))
    before = part
    return isLast || !isVersion
  })
  const asked = query.split("&").filter((pair) => !/^(?:lang|language|locale|hl|uselang|version)=/i.test(pair))
  return `${kept.join("/")}?${asked.join("&")}`
}

/** Finds a word that starts as w does, or the number w, in a text as `plain` gives it. */
const finder = (w: string): ((text: string) => boolean) => {
  if (/^\d+$/.test(w)) {
    const number = new RegExp(`(?<!\\d)${w}(?!\\d)`)
    return (text) => number.test(text)
  }
  if (/[^\u0000-\u024f]/.test(w)) return (text) => text.includes(w)
  return (text) => text.startsWith(w) || text.includes(` ${w}`)
}

/** Without numbers in brackets, which are how a model is given results and links: a page's own would pass for those. */
const unnumbered = (line: string) =>
  line
    .replace(/[[［【][[\]［］【】\p{N}\s]*[\]］】]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()

/** What to call a link: its own words, and some of its line around them when those don't say why it is here. */
const label = (link: Link, clear: boolean): string => {
  const words = unnumbered(plainLine(link.words, Infinity))
  const empty = SAYS_NOTHING.test(words)
  const line = unnumbered(plainLine((link.near ?? "").split(" … ")[0]!, Infinity))
  if ((clear && !empty) || line === "" || line === words) return plainLine(words, MAX_LABEL)
  const room = empty ? MAX_LABEL : MAX_LABEL - words.length
  const from = line.length <= room ? 0 : Math.max(0, line.indexOf(words) - Math.max(20, room / 2))
  // From the start of a word, without a list's mark.
  const around = (from === 0 ? line : line.slice(from).replace(/^\S*\s/, "")).replace(/^(?:- |#+ )+/, "")
  return plainLine(empty ? around : `${words}: ${around.replace(words, "…")}`, MAX_LABEL)
}

/** Whether a site's name has a word of the question in it: names are written without spaces. */
const isNamed = (site: string, w: string) => w.length > 3 && !/^\d/.test(w) && site.replaceAll("-", "").includes(w)

export interface Related {
  readonly url: string
  readonly words: string
}

/**
 * The links of a page that may lead on to an answer, best first: up to `most`, or `mostOfList` of a page that is
 * mostly links. Each is measured by how much of what is asked about is in its words and address or in a short line
 * around it, and less so in a long one: a page names its film's director without that word in the link. Words that
 * many of its links share say little, and so do those in the page's own title. A list's other links fill up its
 * room, in its order.
 */
export const relatedLinks = (
  page: {
    readonly url: string
    readonly title: string
    readonly links: ReadonlyArray<Link>
    readonly list: boolean
  },
  about: string,
  most: number,
  mostOfList = most
): Array<Related> => {
  const wanted = terms(about).filter((w) => !COMMON.has(w))
  const finds = wanted.map(finder)
  const title = plain(page.title).text
  const [site, itself] = [siteOf(page.url), pageOf(page.url)]
  const seen = new Set([pageKey(page.url)])
  const links = page.links.flatMap((link, at) => {
    const key = pageKey(link.url)
    const path = pathOf(link.url)
    if (seen.has(key) || TAKES.test(link.url) || FILE.test(path.replace(/[?#].*/, ""))) return []
    // The front page, or this page in another language or version.
    const elsewhere = siteOf(link.url)
    const which = elsewhere === site ? pageOf(link.url) : ""
    if (elsewhere === site && (which === "?" || which === itself)) return []
    seen.add(key)
    const own = plain(`${link.words} ${path.slice(0, 300)}`).text
    // The lines it is in, if there are several.
    const lines = (link.near ?? "")
      .split(" … ", MAX_LINES)
      .map((s) => ({ text: plain(s).text, worth: s.length <= SHORT_LINE ? 2 : 1 }))
    // Another site's name says whose it is. In this site's every link has it.
    const inOwn = finds.map((find, i) => find(own) || (elsewhere !== site && isNamed(elsewhere, wanted[i]!)))
    const hits = finds.map((find, i) =>
      inOwn[i] ? 2 : lines.reduce((most, { text, worth }) => (worth > most && find(text) ? worth : most), 0)
    )
    // Its own words say why it is here, or they are all there is to say.
    const words = plain(link.words).text
    const clear = hits.every((n) => n === 0) || finds.some((find) => find(words))
    return { at, link, hits, clear, fits: !AROUND.test(path) || inOwn.includes(true) }
  })
  const weights = finds.map((find, i) => {
    const shared = links.filter(({ hits }) => hits[i] !== 0).length
    return Math.log(1 + links.length / (1 + shared)) * (find(title) ? 0.3 : 1)
  })
  const ranked = links
    .map((l) => ({ ...l, score: l.hits.reduce((sum, n, i) => sum + n * weights[i]!, 0) }))
    .filter(({ score, fits }) => fits && (score > 0 || page.list))
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ link, clear }) => ({ url: link.url, words: label(link, clear) }))
    .filter(({ words }) => /[\p{L}\p{N}]/u.test(words))
  return ranked.slice(0, page.list ? mostOfList : most)
}
