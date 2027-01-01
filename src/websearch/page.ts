// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reads one web page as text. Each address on the way, the first and every redirect, must be a public
 * one when it is dialled, and a site's robots.txt is asked before its page.
 */
import { Effect } from "effect"
import { constants, createGunzip } from "node:zlib"
import * as netguard from "../netguard/netguard.ts"
import { webError } from "./errors.ts"
import { AGENT, drop, type Fetch, firstBytes, send } from "./request.ts"
import type { Link } from "./links.ts"
import { allows } from "./robots.ts"
import { MAX_URL } from "./searxng.ts"
import { htmlText, type PageText, start, tidy, type WholePage } from "./text.ts"

export interface Page extends PageText {
  /** Where the redirects ended. */
  readonly url: string
  /** Only the start of the page is here. */
  readonly cut: boolean
}

/** A page with what leads on from it. */
export interface LinkedPage extends Page {
  /** Public web pages it links to, each once and not itself. */
  readonly links: ReadonlyArray<Link>
  /** Whether the whole page, not only the text here, is mostly links: a list to choose from. */
  readonly list: boolean
  /** The day it says it was published or changed, as YYYY-MM-DD, or "". */
  readonly date: string
}

const MAX_REDIRECTS = 5
const MAX_PAGE = 2 << 20
const MAX_ROBOTS = 500 << 10
export const MAX_TEXT = 20_000
const PAGE_TIMEOUT_MS = 15_000
/** Of the lines around a link that a page has several times, what is enough. */
const MAX_NEAR = 400

const publicFetch = netguard.makeFetch({})

const REDIRECTS = [301, 302, 303, 307, 308]

const failed = (message: string) => webError("web_page_failed", message)
const refuses = () =>
  webError("web_page_failed", "The site’s robots.txt asks readers like this one not to read the page.")

/** Where a redirect leads, or undefined when the answer isn't one. */
const nextOf = (res: Response, from: URL): URL | undefined => {
  const location = res.headers.get("location")
  if (location === null || !REDIRECTS.includes(res.status)) return undefined
  return URL.parse(location, from.href) ?? undefined
}

const decode = (bytes: Uint8Array, charset: string): string => {
  try {
    return new TextDecoder((charset || "utf-8") as Bun.Encoding).decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

const charsetIn = (s: string) => /charset\s*=\s*["']?([\w.:-]{1,40})/i.exec(s)?.[1] ?? ""

/** Follows redirects from url to an answer; before says whether each address may be asked for. */
const follow = <E, R>(fetch: Fetch, url: URL, before: (url: URL) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    let at = url
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      yield* before(at)
      const res = yield* send(fetch, at)
      const next = nextOf(res, at)
      if (next === undefined) return { res, at }
      yield* drop(res)
      next.hash = ""
      // A name and password in a redirect would be sent as credentials.
      next.username = next.password = ""
      at = next
    }
    return yield* failed("The page sends its readers on too many times.")
  })

const isGzip = (b: Uint8Array) => b[0] === 0x1f && b[1] === 0x8b

/** The first limit bytes that gzip holds, and whether there are more. The rest is never unpacked. */
const gunzipped = async (packed: Uint8Array, limit: number) => {
  const chunks: Array<Uint8Array> = []
  let size = 0
  // Packed bytes that end early give what they hold up to there.
  const unpacking = createGunzip({ finishFlush: constants.Z_SYNC_FLUSH })
  unpacking.end(packed)
  for await (const chunk of unpacking as AsyncIterable<Uint8Array>) {
    chunks.push(chunk)
    size += chunk.byteLength
    if (size > limit) break
  }
  const bytes: Uint8Array = Buffer.concat(chunks).subarray(0, limit)
  return { bytes, cut: size > limit }
}

const UNPACKED = ["", "identity", "gzip", "x-gzip"]

/** The first limit bytes of a body. Some servers compress it though asked not to: gzip is unpacked. */
const bodyOf = (res: Response, limit: number) =>
  Effect.gen(function* () {
    const encoding = (res.headers.get("content-encoding") ?? "").trim().toLowerCase()
    if (!UNPACKED.includes(encoding)) {
      yield* drop(res)
      return yield* failed("The site sends its pages in a form that can’t be unpacked here.")
    }
    const sent = yield* firstBytes(res, limit)
    if (!isGzip(sent.bytes)) return sent
    const { bytes, cut } = yield* Effect.tryPromise({
      try: () => gunzipped(sent.bytes, limit),
      catch: () => failed("The page could not be unpacked.")
    })
    return { bytes, cut: cut || sent.cut }
  })

/** Asks a site's robots.txt whether the page may be read: yes when there is none, no when it can't say. */
const permitted = (fetch: Fetch, asked: Map<string, string | undefined>) => (url: URL) =>
  Effect.gen(function* () {
    if (!asked.has(url.origin)) {
      const { res } = yield* follow(fetch, new URL("/robots.txt", url), () => Effect.void)
      if (res.status === 200) {
        const { bytes } = yield* bodyOf(res, MAX_ROBOTS)
        asked.set(url.origin, new TextDecoder().decode(bytes))
      } else {
        yield* drop(res)
        asked.set(url.origin, res.status >= 400 && res.status < 500 ? "" : undefined)
      }
    }
    const robots = asked.get(url.origin)
    if (robots === undefined) return yield* failed("The site isn’t working properly right now.")
    if (!allows(robots, AGENT, url)) return yield* refuses()
  })

/** Where a page's links lead, without what no search result could be. */
const leads = ({ links, base }: WholePage, at: URL): LinkedPage["links"] => {
  const from = URL.parse(base, at.href) ?? at
  const itself = at.origin + at.pathname + at.search
  const found = new Map<string, { url: string; words: string; near: string }>()
  for (const { href, words, near } of links) {
    const u = URL.parse(href, from.href)
    if (u === null) continue
    u.hash = ""
    const known = found.get(u.href)
    if (known !== undefined && known.near.length < MAX_NEAR) known.near += ` … ${near}`
    if (known !== undefined || u.href === itself || u.href.length > MAX_URL) continue
    if (u.username !== "" || u.password !== "" || netguard.checkUrl({}, u) !== undefined) continue
    found.set(u.href, { url: u.href, words, near })
  }
  return [...found.values()]
}

const PLAIN = { title: "", links: [], list: false, base: "", date: "" }

/** A page with its links and date, and up to maxText characters of its text. */
export const readLinkedPage = (
  address: string,
  maxText: number,
  fetch: Fetch = publicFetch,
  timeoutMs = PAGE_TIMEOUT_MS
) =>
  Effect.gen(function* () {
    const { res, at } = yield* follow(fetch, new URL(address), permitted(fetch, new Map()))
    if (res.status !== 200) {
      yield* drop(res)
      if ([401, 402, 403, 429, 451].includes(res.status))
        return yield* failed(`The site doesn’t let this reader have the page (${res.status}).`)
      return yield* failed(`The site answered with an error (${res.status}).`)
    }
    const type = res.headers.get("content-type") ?? ""
    const kind = type.split(";")[0]!.trim().toLowerCase()
    const isHTML = kind === "text/html" || kind === "application/xhtml+xml"
    if (!isHTML && kind !== "text/plain" && kind !== "text/markdown") {
      yield* drop(res)
      return yield* webError("web_page_not_text", "This result isn’t a page of text, so it can’t be read here.")
    }
    const { bytes: body, cut } = yield* bodyOf(res, MAX_PAGE)
    const charset =
      charsetIn(type) || (isHTML ? charsetIn(new TextDecoder("latin1").decode(body.subarray(0, 2048))) : "")
    const content = decode(body, charset)
    const whole = isHTML ? htmlText(content) : { ...PLAIN, text: tidy(content) }
    const { title, text, date } = whole
    if (text === "")
      return yield* webError("web_page_not_text", "The page has no text to read. It may need a browser to show it.")
    const page: LinkedPage = {
      url: at.href,
      title,
      text: start(text, maxText),
      cut: cut || text.length > maxText,
      links: leads(whole, at),
      list: whole.list,
      date
    }
    return page
  }).pipe(
    Effect.catchTag("NoAnswer", ({ cause }) =>
      Effect.fail(
        netguard.isBlocked(cause)
          ? webError("web_page_blocked", "The page leads to an address on a private network, so it wasn’t opened.")
          : failed("The site can’t be reached.")
      )
    ),
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(failed("The site took too long to answer."))
    })
  )

export const readPage = (address: string, fetch: Fetch = publicFetch, timeoutMs = PAGE_TIMEOUT_MS) =>
  readLinkedPage(address, MAX_TEXT, fetch, timeoutMs)
