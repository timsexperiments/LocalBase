// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The search service this LocalBase uses: what is kept of it, choosing another, and searching with it. */
import { Effect, Result } from "effect"
import type { SqlClient } from "effect/sql"
import { usable } from "../secrets/envelope.ts"
import { searchKey, type SecretDatabase } from "../store/secrets.ts"
import {
  now,
  setting,
  WEB_SEARCH_COUNT_KEY,
  WEB_SEARCH_KEY,
  WEB_SEARCH_OTHER_KEY,
  WEB_SEARCH_SECRET_KEY
} from "../store/settings.ts"
import { webError } from "./errors.ts"
import { knownService, OTHER, PLAIN, SEARXNG } from "./known.ts"
import {
  ask,
  KEY_PLACES,
  keyMayGo,
  METHODS,
  needsKey,
  type Other,
  OTHER_ADDRESS_HELP,
  otherAddress,
  readShape,
  type Shape,
  validKey,
  wrongIn
} from "./other.ts"
import type { Fetch } from "./request.ts"
import { ADDRESS_HELP, search, searchAddress } from "./searxng.ts"
import { failed, type Found, type Kind, ownFetch } from "./service.ts"

type Sql = SqlClient.SqlClient

/** A service to search with. Without a shape it is a SearXNG. */
export interface Chosen {
  readonly address: string
  /** "unreadable" for one this version can't use, which must not be taken for a SearXNG. */
  readonly shape: Shape | "unreadable" | undefined
  /** "" when there is none, or it can't be decrypted. */
  readonly key: string
}

/** What is kept, or undefined while web search is off. */
export const chosenService = Effect.fnUntraced(function* ({ sql, secrets }: SecretDatabase) {
  const rows = yield* sql<{ key: string; value: string }>`SELECT key, value FROM settings
    WHERE key IN (${WEB_SEARCH_KEY}, ${WEB_SEARCH_OTHER_KEY}, ${WEB_SEARCH_SECRET_KEY})`
  const kept = (key: string) => rows.find((r) => r.key === key)?.value ?? ""
  const address = kept(WEB_SEARCH_KEY)
  if (address === "") return undefined
  const other = kept(WEB_SEARCH_OTHER_KEY)
  return {
    address,
    shape: other === "" ? undefined : (readShape(other) ?? "unreadable"),
    key: usable(yield* secrets.open(kept(WEB_SEARCH_SECRET_KEY), searchKey(address)))
  } satisfies Chosen
})

/** A service as it may be shown: its key only as there or not. */
export const publicService = ({ address, shape, key }: Chosen) => ({
  address,
  service: shape === undefined ? SEARXNG : shape === "unreadable" ? null : shape.service,
  ...(typeof shape === "object" ? { ...shape, has_key: key !== "" } : {})
})
/** What somebody gives of a service. What is left out stays as it is kept, or as it mostly is. */
export type Given = { readonly [K in keyof Shape]?: Shape[K] | string | undefined } & {
  readonly address?: string | undefined
  readonly key?: string | undefined
}

export class WrongGiven {
  readonly _tag = "WrongGiven"
  constructor(
    readonly field: string,
    readonly message: string
  ) {}
}
const wrong = (field: string, message: string) => Result.fail(new WrongGiven(field, message))

/**
 * The service that is meant: without one it is of the kept kind, or a SearXNG when there is none. The kept key is
 * for the kept address only.
 */
export const meant = (given: Given, kept: Chosen | undefined): Result.Result<Chosen, WrongGiven> => {
  const keptShape = typeof kept?.shape === "object" ? kept.shape : undefined
  const keptId = kept === undefined ? "" : kept.shape === undefined ? SEARXNG : (keptShape?.service ?? "")
  if (!given.service && kept?.shape === "unreadable")
    return wrong("service", "The saved settings can’t be read. Say which search service it is, and give them again.")
  const id = given.service || keptId || SEARXNG
  const same = id === keptId
  if (id === SEARXNG) {
    const address = searchAddress(given.address || (same ? kept!.address : ""))
    if (given.key) return wrong("key", "SearXNG takes no key here. Choose another search service to send one.")
    return address === undefined
      ? wrong("address", ADDRESS_HELP)
      : Result.succeed({ address, shape: undefined, key: "" })
  }
  const known = knownService(id)
  if (known === undefined && id !== OTHER) return wrong("service", "There is no search service of that name to choose.")
  const base = (same ? keptShape : undefined) ?? known?.shape ?? PLAIN
  const address = otherAddress(given.address || (same ? kept!.address : (known?.address ?? "")))
  if (address === undefined) return wrong("address", OTHER_ADDRESS_HELP)
  const method = METHODS.find((m) => m === (given.method || base.method))
  if (method === undefined) return wrong("method", `The method is ${METHODS.join(", ")}.`)
  const placed = given.key_in || (given.key && base.key_in === "none" ? "header" : base.key_in)
  const keyIn = KEY_PLACES.find((p) => p === placed)
  if (keyIn === undefined) return wrong("key_in", `The key goes in ${KEY_PLACES.join(", ")}.`)
  if (keyIn === "none" && given.key) return wrong("key_in", "Say where the key goes: header or field.")
  const own = kept !== undefined && kept.address === address ? kept.key : ""
  const key = keyIn === "none" ? "" : given.key || own
  if (keyIn !== "none" && key === "" && keptShape !== undefined && same && keptShape.key_in !== "none")
    return wrong(
      "key",
      kept!.address === address
        ? "Enter the key again. The saved one can’t be read."
        : "Enter the key again. The saved one is only for the address it was saved with."
    )
  if (key !== "" && !validKey(key)) return wrong("key", "The key can hold only letters, digits and signs, on one line.")
  if (key !== "" && !keyMayGo(address))
    return wrong("address", "Use an address that starts with https://. Otherwise others on the way could read the key.")
  const shape: Shape = {
    service: id,
    method,
    query_field: given.query_field || base.query_field,
    // None was ever given: the service wants none.
    key_in: key === "" ? "none" : keyIn,
    key_name: key === "" ? "" : (given.key_name ?? base.key_name),
    results_at: given.results_at ?? base.results_at,
    url_field: given.url_field ?? base.url_field,
    title_field: given.title_field ?? base.title_field,
    text_field: given.text_field ?? base.text_field,
    per_day: typeof given.per_day === "number" ? given.per_day : base.per_day
  }
  const problem = wrongIn(shape)
  return problem === undefined ? Result.succeed({ address, shape, key }) : wrong(...problem)
}

/**
 * Counts a search, unless as many as allowed were sent today. In one statement, so that two at once can't both
 * be the last. A day ends at midnight UTC.
 */
const count = (sql: Sql, most: number) => {
  const at = now()
  const day = at.slice(0, 10)
  return sql`INSERT INTO settings (key, value, updated_at) VALUES (${WEB_SEARCH_COUNT_KEY}, ${day + " 1"}, ${at})
    ON CONFLICT (key) DO UPDATE SET updated_at = excluded.updated_at, value = CASE
      WHEN substr(value, 1, 10) = ${day} THEN ${day + " "} || (CAST(substr(value, 12) AS INTEGER) + 1)
      ELSE excluded.value END
    WHERE substr(value, 1, 10) <> ${day} OR CAST(substr(value, 12) AS INTEGER) < ${most}
    RETURNING value`.pipe(Effect.map((rows) => rows.length > 0))
}

/** How many searches were sent today to a service that counts them. */
export const sentToday = (sql: Sql) =>
  Effect.map(setting(sql, WEB_SEARCH_COUNT_KEY), (kept = "") =>
    kept.startsWith(now().slice(0, 10)) ? Number(kept.slice(11)) || 0 : 0
  )

/** How many searches a service may still be sent today, or undefined for any number. */
export const leftToday = (sql: Sql, c: Chosen) => {
  const most = typeof c.shape === "object" ? c.shape.per_day : 0
  return most === 0 ? Effect.succeed(undefined) : Effect.map(sentToday(sql), (n) => Math.max(0, most - n))
}

const unreadable = () => failed("The search service’s settings can’t be read. Save them again in Settings.")
export const limitReached = () =>
  webError(
    "web_search_limit",
    "This LocalBase has sent its search service as many searches as it may today. The count begins again at midnight UTC."
  )
const notCounted = () => failed("LocalBase can’t count its searches right now, so none was sent.", true)

const TEST_WORDS = "wikipedia"
const TEST_MOST = 8

/** What a try came to. One that found nothing is no success: the place for the addresses can be wrong. */
export const triedSays = (found: number, service: unknown): string =>
  found > 0
    ? `It works: ${found} ${found === 1 ? "result" : "results"} for the word “${TEST_WORDS}”.`
    : service === SEARXNG
      ? `The search service answers, but it found nothing for the word “${TEST_WORDS}”. Check that its search engines are on.`
      : `The search service answers, but no public web page was found in it for the word “${TEST_WORDS}”. Check where its results and their addresses are.`

/** Searches with a chosen service. */
export const searchWith = (sql: Sql, c: Chosen, words: string, most: number, kind?: Kind, fetch: Fetch = ownFetch) =>
  Effect.gen(function* () {
    const { address, shape, key } = c
    if (shape === "unreadable") return yield* unreadable()
    if (shape === undefined) return yield* search(address, words, fetch, undefined, { most, also: kind })
    const other: Other = { address, shape, key }
    yield* needsKey(other)
    const may = shape.per_day === 0 || (yield* count(sql, shape.per_day).pipe(Effect.mapError(notCounted)))
    if (!may) return yield* limitReached()
    return (yield* ask(other, words, most, false, fetch)).found
  })

/**
 * Tries a service with a word that every search engine finds and that says nothing, and gives it with what was
 * worked out from the answer. It counts as a search, but isn't refused: whoever sets this up chose it.
 */
export const tryService = (sql: Sql, c: Chosen, fetch: Fetch = ownFetch) =>
  Effect.gen(function* () {
    if (typeof c.shape !== "object") {
      const found = yield* searchWith(sql, c, TEST_WORDS, TEST_MOST, undefined, fetch)
      return { chosen: c, found: found as ReadonlyArray<Found> }
    }
    yield* count(sql, Number.MAX_SAFE_INTEGER).pipe(Effect.mapError(notCounted))
    const other: Other = { ...c, shape: c.shape }
    const { shape, found } = yield* ask(other, TEST_WORDS, TEST_MOST, true, fetch)
    return { chosen: { ...c, shape } satisfies Chosen, found }
  })
