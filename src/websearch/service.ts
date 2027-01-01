// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * All that Chat and research know of a search service: words go in, and results or a refusal come out. What
 * every service has in common is here: what a result may be, and how a request to one ends.
 */
import { Effect } from "effect"
import * as netguard from "../netguard/netguard.ts"
import { webError, type WebSearchError } from "./errors.ts"
import type { Fetch, NoAnswer } from "./request.ts"
import { plainLine } from "./text.ts"

/** What a search may ask for besides the web at large. It is a hint: a service that can't tell them apart ignores it. */
export const KINDS = ["news", "science"] as const
export type Kind = (typeof KINDS)[number]
export const kindOf = (v: unknown): Kind | undefined => KINDS.find((k) => k === v)

export interface Found {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

/** E is what else can go wrong besides a refusal. */
export type SearchService<E = never> = (
  words: string,
  kind?: Kind
) => Effect.Effect<ReadonlyArray<Found>, WebSearchError | E>

export const MAX_RESULTS = 8
/** Longer words than this are no search: they are something else on its way out. */
export const MAX_WORDS = 200
export const MAX_URL = 2000
/** Bytes of an answer. */
export const MAX_ANSWER = 2 << 20
export const SEARCH_TIMEOUT_MS = 20_000
const MAX_TITLE = 200
const MAX_SNIPPET = 400

/**
 * The administrator chose the service's address, so it may be on this network. Only it is ever asked for with
 * this, and a redirect isn't followed.
 */
export const ownFetch: Fetch = netguard.makeFetch({ allowPrivate: true })

const text = (v: unknown): string => (typeof v === "string" ? v : "")

/** A result as the gateway hands it on, or undefined for one that names no public web page. */
export const cleaned = (url: unknown, title: unknown, snippet: unknown): Found | undefined => {
  const u = URL.parse(text(url))
  if (u === null) return undefined
  u.hash = ""
  if (u.username !== "" || u.password !== "" || u.href.length > MAX_URL) return undefined
  if (netguard.checkUrl({}, u) !== undefined) return undefined
  return {
    url: u.href,
    title: plainLine(text(title), MAX_TITLE) || u.hostname,
    snippet: plainLine(text(snippet), MAX_SNIPPET)
  }
}

export const failed = (message: string, later = false) => webError("web_search_failed", message, later)

/** What any service means by a status. One that means something else by it says so before. */
export const refusal = (status: number) => {
  if (status === 429)
    return webError(
      "web_search_busy",
      "The search service says there were too many searches. Try again in a while.",
      true
    )
  if (status >= 300 && status < 400)
    return failed("The search service sends requests on to another address. Give the address it ends up at.")
  return failed(`The search service answered with an error (${status}).`, status >= 500)
}

const unreachable = () =>
  webError(
    "web_search_unreachable",
    "The search service can’t be reached. It may be off, or this computer may be offline.",
    true
  )
const tooLong = () => webError("web_search_unreachable", "The search service took too long to answer.", true)

/** Ends a request to a service in time, and says in our own words when nothing came of it. */
export const inTime = <A>(asking: Effect.Effect<A, WebSearchError | NoAnswer>, timeoutMs: number) =>
  asking.pipe(
    Effect.catchTag("NoAnswer", () => Effect.fail(unreachable())),
    Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail(tooLong()) })
  )
