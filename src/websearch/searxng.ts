// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Asks a person's own SearXNG. The words go in a form rather than the address, so that no proxy or
 * server on the way keeps them in its log of addresses.
 */
import { Effect, Result, Schema } from "effect"
import { isObject } from "../shared/guards.ts"
import { jsonReader, maybe } from "../shared/schema.ts"
import { webError } from "./errors.ts"
import { drop, type Fetch, firstBytes, send } from "./request.ts"
import {
  cleaned,
  failed,
  inTime,
  MAX_ANSWER,
  MAX_RESULTS,
  MAX_URL,
  ownFetch,
  refusal as anyRefusal,
  SEARCH_TIMEOUT_MS
} from "./service.ts"

export interface Wide {
  readonly most: number
  /** A category of engines to ask besides the general ones. A SearXNG without any just has less to give. */
  readonly also: string | undefined
}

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

const Answer = Schema.Struct({
  results: Schema.Array(Schema.Unknown),
  unresponsive_engines: maybe(Schema.Array(Schema.Unknown))
})
const readAnswer = jsonReader(Answer, { unknownKeys: "ignore" })

const refusal = (status: number) =>
  status === 403
    ? webError(
        "web_search_no_json",
        "The search service refused (403). SearXNG does that when its JSON format is off: add json under search, formats in its settings.yml and restart it."
      )
    : anyRefusal(status)

export const search = (
  address: string,
  words: string,
  fetch: Fetch = ownFetch,
  timeoutMs = SEARCH_TIMEOUT_MS,
  { most, also }: Wide = { most: MAX_RESULTS, also: undefined }
) =>
  inTime(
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
        return yield* failed(
          "What answers at the search service’s address isn’t SearXNG, or it isn’t answering in JSON."
        )
      const seen = new Set<string>()
      const all = answer.results.flatMap((v) => {
        const { url, title, content } = (isObject(v) ? v : {}) as Record<string, unknown>
        const r = cleaned(url, title, content)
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
    }),
    timeoutMs
  )
