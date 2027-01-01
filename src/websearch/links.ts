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
  /\/\/(?:[\w-]+\.)*(?:doubleclick\.net|googleadservices\.com|googlesyndication\.com|taboola\.com|outbrain\.com)\/|\/(?:sharer|intent|share|shareArticle|submit|dialog\/share|pin\/create)(?:[/.?]|$)|[?&]action=(?:edit|history|info|raw)\b|[?&](?:oldid|redlink|replytocom)=|\/issues\/new\b|\/(?:Special|User|User_talk|Talk|Help|Category|Template|Portal):/i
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

const pathOf = (url: string) => url.replace(/^https?:\/\/[^/]*/, "")

/** Whether a text, as `plain` gives it, has a word that starts as w does, or the number w. */
const has = (text: string, w: string): boolean =>
  /^\d+$/.test(w)
    ? new RegExp(`(?<!\\d)${w}(?!\\d)`).test(text)
    : /[^\u0000-\u024f]/.test(w)
      ? text.includes(w)
      : ` ${text}`.includes(` ${w}`)

/** What to call a link: its own words, or some of its line around them when those don't say enough. */
const label = ({ words, near = "" }: Link, clear: boolean): string => {
  if (clear && !SAYS_NOTHING.test(words)) return plainLine(words, MAX_LABEL)
  const at = near.indexOf(words)
  const from = near.length <= MAX_LABEL ? 0 : Math.max(0, at - Math.max(20, (MAX_LABEL - words.length) / 2))
  // From the start of a word, without a list's mark.
  const around = (from === 0 ? near : near.slice(from).replace(/^\S*\s/, "")).replace(/^(?:- |#+ )+/, "")
  return plainLine(around || words, MAX_LABEL)
}

export interface Related {
  readonly links: Array<{ readonly url: string; readonly words: string }>
  /** Whether the page is mostly links: a list to choose from. */
  readonly list: boolean
}

/**
 * The links of a page that may lead on to an answer, best first: up to `most`, or `mostOfList` of a page that is
 * mostly links. Each is measured by how much of what is asked about is in its words and address, and less so in
 * its line: a page names its film's director without that word in the link. Words that many of its links share say
 * little, and so do those in the page's own title. A list's other links fill up its room, in its order.
 */
export const relatedLinks = (
  page: {
    readonly url: string
    readonly title: string
    readonly text: string
    readonly links: ReadonlyArray<Link>
  },
  about: string,
  most: number,
  mostOfList = most
): Related => {
  const wanted = terms(about).filter((w) => !COMMON.has(w))
  const title = plain(page.title).text
  const [site, itsPath] = [siteOf(page.url), pathOf(page.url)]
  const seen = new Set([pageKey(page.url)])
  const links = page.links.flatMap((link, at) => {
    const key = pageKey(link.url)
    const path = pathOf(link.url)
    if (seen.has(key) || TAKES.test(link.url) || FILE.test(path.replace(/[?#].*/, ""))) return []
    // The front page, or this page in another language.
    if (siteOf(link.url) === site && (path.length <= 1 || path === itsPath)) return []
    seen.add(key)
    const own = plain(`${link.words} ${path.slice(0, 300)}`).text
    const near = plain(link.near ?? "").text
    const hits = wanted.map((w) => (has(own, w) ? 2 : has(near, w) ? 1 : 0) as number)
    // Its own words say why it is here, or they are all there is to say.
    const words = plain(link.words).text
    const clear = hits.every((n) => n === 0) || wanted.some((w) => has(words, w))
    return { at, link, hits, clear, aside: path.length <= 1 || AROUND.test(path) }
  })
  const weights = wanted.map((w, i) => {
    const shared = links.filter(({ hits }) => hits[i] !== 0).length
    return Math.log(1 + links.length / (1 + shared)) * (has(title, w) ? 0.3 : 1)
  })
  const list = page.links.reduce((n, { words }) => n + words.length, 0) > page.text.length / 2
  const ranked = links
    .map((l) => ({ ...l, score: l.hits.reduce((sum, n, i) => sum + n * weights[i]!, 0) }))
    .filter(({ score, aside, hits }) => (aside ? hits.includes(2) : score > 0 || list))
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ link, clear }) => ({ url: link.url, words: label(link, clear) }))
    .filter(({ words }) => /[\p{L}\p{N}]/u.test(words))
  return { links: ranked.slice(0, list ? mostOfList : most), list }
}
