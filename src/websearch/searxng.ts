// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Asks a person's own SearXNG. The words go in a form rather than the address, so that no proxy or
 * server on the way keeps them in its log of addresses.
 */
import { Effect, Result, Schema } from "effect"
import * as netguard from "../netguard/netguard.ts"
import { jsonReader, maybe } from "../shared/schema.ts"
import { webError } from "./errors.ts"
import { drop, type Fetch, firstBytes, send } from "./request.ts"
import { plainLine } from "./text.ts"

export interface Found {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

export const MAX_RESULTS = 8
/** Kinds of engines a search can ask besides the general ones. A SearXNG without any just has less to give. */
export const KINDS = ["news", "science"] as const

export interface Wide {
  readonly most: number
  readonly also: (typeof KINDS)[number] | undefined
}
/** Longer words than this are no search: they are something else on its way out. */
export const MAX_WORDS = 200
export const MAX_URL = 2000
const MAX_TITLE = 200
const MAX_SNIPPET = 400
const MAX_ANSWER = 2 << 20
const SEARCH_TIMEOUT_MS = 20_000

/**
 * The address of a SearXNG as it is kept: http or https, with the path it is under. Undefined for
 * anything else, and for one with a name and password in it.
 */
export const searchAddress = (given: string): string | undefined => {
  let u: URL
  try {
    u = new URL(given.trim())
  } catch {
    return undefined
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username !== "" || u.password !== "") return undefined
  const path = u.pathname.replace(/\/+$/, "").replace(/\/search$/, "")
  const address = u.origin + path
  return address.length <= MAX_URL ? address : undefined
}

export const ADDRESS_HELP =
  "Give the address SearXNG opens at, such as https://search.example or http://192.168.1.20:8080, without a name or password in it."

/**
 * The administrator chose this address, so it may be on this network. Only it is ever asked for with
 * this, and a redirect isn't followed.
 */
const ownFetch = netguard.makeFetch({ allowPrivate: true })

const Answer = Schema.Struct({
  results: Schema.Array(Schema.Unknown),
  unresponsive_engines: maybe(Schema.Array(Schema.Unknown))
})
const readAnswer = jsonReader(Answer, { unknownKeys: "ignore" })

const text = (v: unknown): string => (typeof v === "string" ? v : "")

/** A result as the gateway hands it on, or undefined for one that names no public web page. */
const result = (v: unknown): Found | undefined => {
  if (typeof v !== "object" || v === null) return undefined
  const { url, title, content } = v as Record<string, unknown>
  let u: URL
  try {
    u = new URL(text(url))
  } catch {
    return undefined
  }
  u.hash = ""
  if (u.username !== "" || u.password !== "" || u.href.length > MAX_URL) return undefined
  if (netguard.checkUrl({}, u) !== undefined) return undefined
  return {
    url: u.href,
    title: plainLine(text(title), MAX_TITLE) || u.hostname,
    snippet: plainLine(text(content), MAX_SNIPPET)
  }
}

const unreachable = () =>
  webError(
    "web_search_unreachable",
    "The search service can’t be reached. It may be off, or this computer may be offline.",
    true
  )
const failed = (message: string, later = false) => webError("web_search_failed", message, later)

const refusal = (status: number) => {
  if (status === 403)
    return webError(
      "web_search_no_json",
      "The search service refused (403). SearXNG does that when its JSON format is off: add json under search, formats in its settings.yml and restart it."
    )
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

export const search = (
  address: string,
  words: string,
  fetch: Fetch = ownFetch,
  timeoutMs = SEARCH_TIMEOUT_MS,
  { most, also }: Wide = { most: MAX_RESULTS, also: undefined }
) =>
  Effect.gen(function* () {
    const res = yield* send(fetch, new URL(address + "/search"), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        q: words,
        format: "json",
        ...(also === undefined ? {} : { categories: `general,${also}` })
      }).toString()
    })
    if (res.status !== 200) {
      yield* drop(res)
      return yield* refusal(res.status)
    }
    const { bytes, cut } = yield* firstBytes(res, MAX_ANSWER)
    const answer = cut ? undefined : Result.getOrUndefined(readAnswer(bytes))
    if (answer === undefined)
      return yield* failed("What answers at the search service’s address isn’t SearXNG, or it isn’t answering in JSON.")
    const seen = new Set<string>()
    const all = answer.results.flatMap((v) => {
      const r = result(v)
      if (r === undefined || seen.has(r.url)) return []
      seen.add(r.url)
      return { r, extra: also !== undefined && (v as { readonly category?: unknown }).category === also }
    })
    // Several engines of the other kind would leave no room for the general ones.
    const extra = all.filter((x) => x.extra).slice(0, Math.max(most / 2, most - all.filter((x) => !x.extra).length))
    const found = all
      .filter((x) => !x.extra || extra.includes(x))
      .slice(0, most)
      .map(({ r }) => r)
    // No results because nobody was asked is not the same as nothing to find.
    if (found.length === 0 && (answer.unresponsive_engines?.length ?? 0) > 0)
      return yield* failed("The search service got no answer from its search engines. Try again in a while.", true)
    return found
  }).pipe(
    Effect.catchTag("NoAnswer", () => Effect.fail(unreachable())),
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(webError("web_search_unreachable", "The search service took too long to answer.", true))
    })
  )
