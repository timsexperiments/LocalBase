// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Asks any search service that takes words in a field and answers in JSON. How it does both is a few plain
 * names, which whoever runs this LocalBase gives or which are worked out from one answer.
 */
import { Effect, Result, Schema } from "effect"
import * as netguard from "../netguard/netguard.ts"
import { isObject } from "../shared/guards.ts"
import { parse } from "../shared/json.ts"
import { jsonReader, text, whole } from "../shared/schema.ts"
import { validHeader, validSecret } from "../tools/address.ts"
import { SHORTEST, withoutSecret } from "../tools/secret.ts"
import { webError } from "./errors.ts"
import { knownService } from "./known.ts"
import { drop, type Fetch, firstBytes, send } from "./request.ts"
import {
  cleaned,
  failed,
  type Found,
  inTime,
  MAX_ANSWER,
  MAX_URL,
  ownFetch,
  refusal as anyRefusal,
  SEARCH_TIMEOUT_MS
} from "./service.ts"
import { visible } from "./text.ts"

export const METHODS = ["get", "json", "form"] as const
export const KEY_PLACES = ["none", "header", "field"] as const

/** How a service asks and answers, as it is kept. A place in an answer is names joined by dots, and "." the answer itself. */
const ShapeSchema = Schema.Struct({
  /** Which ready-filled choice it began as, or "other". */
  service: text,
  /** Where its fields go: in the address, or in the body as JSON or as a form. */
  method: Schema.Literals(METHODS),
  query_field: text,
  key_in: Schema.Literals(KEY_PLACES),
  /** The header or field the key goes in. No name for a header means a bearer token, as for tool servers. */
  key_name: text,
  results_at: text,
  url_field: text,
  /** "" when it gives none. */
  title_field: text,
  text_field: text,
  /** Searches a day at most, or 0 for any number. */
  per_day: whole
})
export type Shape = typeof ShapeSchema.Type
const decodeShape = jsonReader(ShapeSchema)

/** A service other than SearXNG, as a request to it needs it. */
export interface Other {
  readonly address: string
  readonly shape: Shape
  readonly key: string
}

const FIELD = /^[\w.$:[\]-]{1,64}$/
const PLACE = /^[^.\s\p{C}]{1,64}(?:\.[^.\s\p{C}]{1,64}){0,4}$/u
export const MOST_PER_DAY = 1_000_000
export const PER_DAY_HELP = `Give the searches a day in digits, from 0 to ${MOST_PER_DAY}. 0 is any number.`

/** What is wrong with a shape: the field, and what to do. Places may be empty while they are still to be found. */
export const wrongIn = (s: Shape): readonly [field: keyof Shape, help: string] | undefined => {
  if (!FIELD.test(s.query_field))
    return ["query_field", "Give the name of the field the search words go in, such as q."]
  if (s.key_in === "header" && s.key_name !== "" && !validHeader(s.key_name))
    return ["key_name", "The key can’t go in a header of that name."]
  if (s.key_in === "field" && (!FIELD.test(s.key_name) || s.key_name === s.query_field))
    return ["key_name", "Give the name of the field the key goes in, such as api_key."]
  if (s.results_at !== "" && s.results_at !== "." && !PLACE.test(s.results_at))
    return ["results_at", "Say where the results are with names joined by dots, such as web.results."]
  for (const f of ["url_field", "title_field", "text_field"] as const)
    if (s[f] !== "" && !PLACE.test(s[f])) return [f, "Give a field’s name, such as title."]
  if (s.per_day < 0 || s.per_day > MOST_PER_DAY) return ["per_day", PER_DAY_HELP]
  return undefined
}

/** A kept shape, or undefined for one that this version can't use. */
export const readShape = (kept: string): Shape | undefined => {
  const s = Result.getOrUndefined(decodeShape(kept))
  return s === undefined || wrongIn(s) !== undefined || s.results_at === "" || s.url_field === "" ? undefined : s
}

/** A service's address as it is kept, with the fixed fields it may hold. Undefined for what isn't one. */
export const otherAddress = (given: string): string | undefined => {
  const u = URL.parse(given.trim())
  if (u === null || (u.protocol !== "http:" && u.protocol !== "https:") || u.username !== "" || u.password !== "")
    return undefined
  u.hash = ""
  return u.href.length <= MAX_URL ? u.href : undefined
}

export const OTHER_ADDRESS_HELP =
  "Give the address the search service takes requests at, such as https://search.example/api/search, without a name or password in it."

/** Names that only a network of one's own gives: one word, or an ending set aside for that. */
const HOME_NAME = /^[^.]+$|\.(?:local|lan|home|internal|home\.arpa|ts\.net)$/

/** Whether a key may go to an address: over the internet only where nobody on the way can read it. */
export const keyMayGo = (address: string): boolean => {
  const u = URL.parse(address)
  if (u === null) return false
  if (u.protocol === "https:" || netguard.checkUrl({}, u)?.class === netguard.Private) return true
  // An IPv6 address has no dot either, but it is no name.
  return !u.hostname.startsWith("[") && HOME_NAME.test(u.hostname.replace(/\.$/, ""))
}

export const validKey = validSecret

/** What stands at a place in an answer. Only what the answer itself holds counts. */
const at = (v: unknown, place: string): unknown => {
  if (place === ".") return v
  let here = v
  for (const name of place.split(".")) {
    if (!isObject(here) || !Object.hasOwn(here, name)) return undefined
    here = here[name]
  }
  return here
}

const isAddress = (v: unknown) => typeof v === "string" && /^https?:\/\//i.test(v)

const URLS = ["url", "link", "href", "uri", "address"]
const TITLES = ["title", "name", "heading", "headline"]
const TEXTS = ["snippet", "description", "content", "text", "summary", "desc", "excerpt", "abstract", "body"]
/** How much of an answer is looked at to work out its form. */
const LOOKED_AT = { depth: 4, names: 100, items: 10 }

/** The names in an object that a place can be made of: a dot in one would be taken for a step. */
const names = (v: Record<string, unknown>) =>
  Object.keys(v)
    .slice(0, LOOKED_AT.names)
    .filter((n) => !n.includes("."))

/** What a place goes through before its last name, with the dot. */
const before = (place: string) => place.slice(0, place.lastIndexOf(".") + 1)

/** The places of an item's texts: its own, and those one step in. */
const textsIn = (item: unknown): Array<string> =>
  !isObject(item)
    ? []
    : names(item).flatMap((n) => {
        const v = item[n]
        if (typeof v === "string") return [n]
        return isObject(v) ? names(v).flatMap((m) => (typeof v[m] === "string" ? [`${n}.${m}`] : [])) : []
      })

type Places = Pick<Shape, "results_at" | "url_field" | "title_field" | "text_field">

/**
 * Fills the places a shape leaves open, from an answer: the longest list whose items hold web addresses, and the
 * names that fields mostly have. An item's own fields come before those one step in, and its title and text are
 * never taken from a part that its address isn't in: that would be an author's name or a site's. Undefined when there is no such list. `usable` refuses a name that can't be kept.
 */
export const workedOut = (answer: unknown, given: Places, usable: (name: string) => boolean): Places | undefined => {
  let best: { readonly places: Places; readonly count: number } | undefined
  const consider = (place: string, list: ReadonlyArray<unknown>) => {
    const items = list.slice(0, LOOKED_AT.items)
    const count = new Map<string, number>()
    for (const item of items)
      for (const p of textsIn(item)) if (PLACE.test(p) && usable(p)) count.set(p, (count.get(p) ?? 0) + 1)
    const named = (places: ReadonlyArray<string>, wanted: ReadonlyArray<string>) =>
      wanted.flatMap((w) => places.filter((p) => p.slice(before(p).length).toLowerCase() === w))[0]
    const addresses = [...count.keys()].filter(
      (p) => items.filter((i) => isAddress(at(i, p))).length * 2 > items.length
    )
    const own = addresses.filter((p) => before(p) === "")
    const url = given.url_field || (named(own, URLS) ?? own[0] ?? named(addresses, URLS) ?? addresses[0])
    if (url === undefined) return
    const known = (wanted: ReadonlyArray<string>) => {
      const beside = (part: string) => [...count.keys()].filter((p) => before(p) === part)
      return named(beside(before(url)), wanted) ?? named(beside(""), wanted) ?? ""
    }
    const places: Places = {
      results_at: place,
      url_field: url,
      title_field: given.title_field || known(TITLES),
      text_field: given.text_field || known(TEXTS)
    }
    const good = list.filter((i) => isAddress(at(i, url))).length
    if (good > (best?.count ?? 0)) best = { places, count: good }
  }
  const look = (v: unknown, place: string, depth: number) => {
    if (Array.isArray(v)) consider(place || ".", v)
    else if (isObject(v) && depth > 0)
      for (const n of names(v)) {
        const next = place === "" ? n : `${place}.${n}`
        if (PLACE.test(next) && usable(n)) look(v[n], next, depth - 1)
      }
  }
  const list = given.results_at === "" ? undefined : at(answer, given.results_at)
  if (given.results_at === "") look(answer, "", LOOKED_AT.depth)
  else if (Array.isArray(list)) consider(given.results_at, list)
  return best?.places
}

const request = ({ address, shape, key }: Other, words: string): readonly [URL, RequestInit] => {
  const url = new URL(address)
  const fields = new Map([[shape.query_field, words]])
  const headers: Record<string, string> = { Accept: "application/json" }
  if (shape.key_in === "field") fields.set(shape.key_name, key)
  if (shape.key_in === "header")
    headers[shape.key_name || "Authorization"] = shape.key_name === "" ? `Bearer ${key}` : key
  if (shape.method === "get") {
    for (const [name, value] of fields) url.searchParams.set(name, value)
    return [url, { headers }]
  }
  const json = shape.method === "json"
  headers["Content-Type"] = json ? "application/json" : "application/x-www-form-urlencoded"
  const body = json ? JSON.stringify(Object.fromEntries(fields)) : new URLSearchParams([...fields]).toString()
  return [url, { method: "POST", headers, body }]
}

const refusal = (status: number, keyed: boolean) => {
  if (status === 401 || status === 403)
    return webError(
      "web_search_key",
      keyed
        ? `The search service refused the key (${status}). Check the key and where it goes in Settings.`
        : `The search service refused (${status}). It may want a key.`
    )
  if (status === 402) return failed("The search service wants to be paid first (402). Look at your account there.")
  if (status === 400 || status === 404 || status === 405 || status === 415 || status === 422)
    return failed(
      `The search service didn’t understand the request (${status}). Check its address and how it is asked.`
    )
  return anyRefusal(status)
}

/** Tells whether an address holds a secret, as it is or escaped: reading such a page would send it there. */
const secretFinder = (secret: string): ((address: string) => boolean) => {
  if (secret.length < SHORTEST) return () => false
  const forms = [secret, encodeURIComponent(secret), new URLSearchParams({ k: secret }).toString().slice(2)]
  return (address) => forms.some((f) => address.includes(f))
}

/** Whether a service's key is the one its documents give to everyone, sent to where they say. Anywhere else it is a secret. */
const isOpen = ({ address, shape, key }: Other) => {
  const known = knownService(shape.service)
  return known !== undefined && key === known.openKey && URL.parse(address)?.origin === new URL(known.address).origin
}

/** Refuses a service whose key is missing, which needn't be asked. */
export const needsKey = ({ shape, key }: Other) =>
  shape.key_in === "none" || key !== ""
    ? Effect.void
    : Effect.fail(
        webError(
          "web_search_key",
          "The search service’s key is missing. Whoever runs this LocalBase can enter it again in Settings."
        )
      )

export interface Answered {
  readonly found: ReadonlyArray<Found>
  /** The shape with its places filled in. */
  readonly shape: Shape
}

/**
 * One search. With `learn`, places left open are worked out from the answer, and an answer that doesn't fit is
 * an error. Without, one that lacks the list altogether found nothing: several services leave it out then.
 */
export const ask = (
  o: Other,
  words: string,
  most: number,
  learn: boolean,
  fetch: Fetch = ownFetch,
  timeoutMs = SEARCH_TIMEOUT_MS
): Effect.Effect<Answered, ReturnType<typeof failed>> =>
  inTime(
    Effect.gen(function* () {
      yield* needsKey(o)
      const [url, init] = request(o, words)
      const res = yield* send(fetch, url, init)
      if (res.status !== 200) {
        yield* drop(res)
        return yield* refusal(res.status, o.shape.key_in !== "none")
      }
      const { bytes, cut } = yield* firstBytes(res, MAX_ANSWER)
      if (cut) return yield* failed("The search service’s answer is too long to read.")
      const answer = Result.getOrUndefined(parse(bytes))
      if (!isObject(answer) && !Array.isArray(answer))
        return yield* failed("The search service didn’t answer in JSON. Check its address.")
      const secret = isOpen(o) ? "" : o.key
      const clean = withoutSecret(secret)
      const holdsSecret = secretFinder(secret)
      let { shape } = o
      if (learn) {
        const places = workedOut(answer, shape, (name) => clean(name) === name)
        if (places === undefined)
          return yield* failed(
            shape.results_at === "" && shape.url_field === ""
              ? "The search service answered, but no list of web addresses was found in it. Say where the results are, or check the address."
              : "The search service answered, but there are no web addresses where you said the results are. Leave those boxes empty to have them found."
          )
        shape = { ...shape, ...places }
      }
      const list = at(answer, shape.results_at)
      if (list === undefined) return { found: [], shape }
      if (!Array.isArray(list) || (list.length > 0 && !list.some((v) => typeof at(v, shape.url_field) === "string")))
        return yield* failed(
          "The search service’s answer isn’t in the form that was set up. Whoever runs this LocalBase can test it in Settings."
        )
      const found = new Map<string, Found>()
      const say = (v: unknown, place: string) => {
        const said = place === "" ? undefined : at(v, place)
        // What can't be seen goes first: it could stand inside the key.
        return typeof said === "string" ? clean(visible(said)) : undefined
      }
      for (const v of list) {
        const r = cleaned(at(v, shape.url_field), say(v, shape.title_field), say(v, shape.text_field))
        if (r !== undefined && !holdsSecret(r.url) && !found.has(r.url)) found.set(r.url, r)
        if (found.size === most) break
      }
      return { found: [...found.values()], shape }
    }),
    timeoutMs
  )
