// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The remote catalog feed: the project publishes its catalog, which a gateway downloads about once a
 * day, so new models arrive without a release. The document is checked as a whole (format, version,
 * a sha256 of its body), then each entry like any catalog entry. The last good download under
 * `<root>/cache/catalog-feed/` is what every process loads; a failed refresh keeps it.
 *
 * The feed URL is `LOCALBASE_CATALOG_FEED_URL`, then `<root>/catalog-feed.json`, then
 * {@link DEFAULT_FEED_URL}.
 */
import { Config, Data, Effect, Option, Result, Schema } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { parse as parseJson } from "../jsjson/jsjson.ts"
import { parseRFC3339 } from "../lease/record.ts"
import * as netguard from "../netguard/netguard.ts"
import { BodyTooLargeError, readBounded } from "../shared/body.ts"
import { describeSchemaError } from "../shared/schema.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { marshal } from "../obs/json.ts"
import { MARKER_NAME } from "../root/files.ts"
import { writePrivateChecked } from "../safefile/safefile.ts"
import { hostnameOf, MAX_FEED_ANNOTATIONS, parseUrl, parseAnnotations, whatwgUrl } from "./annotations.ts"
import { builtInEntries, formerEntriesRaw } from "./builtin.ts"
import { type Catalog, loadLayers, type RemoteLayer } from "./catalog.ts"
import { isObject } from "../shared/guards.ts"

export const FEED_FORMAT = "localbase-catalog-feed"
export const FEED_SCHEMA_VERSION = 2
export const DEFAULT_FEED_URL = "https://raw.githubusercontent.com/timsexperiments/LocalBase/main/catalog/feed-v2.json"
/** How old the cached feed may get before a check downloads it again (ms). */
export const FEED_TTL = 24 * 60 * 60 * 1000
export const FEED_URL_ENV = "LOCALBASE_CATALOG_FEED_URL"
/** How often the gateway checks the feed (ms). */
export const FEED_CHECK_INTERVAL = 60 * 60 * 1000
export const MAX_FEED_BYTES = 8 * 1024 * 1024
const MAX_FEED_MODELS = 5_000
const FEED_REQUEST_TIMEOUT = 20_000

type JsonObject = { readonly [k: string]: unknown }
/**
 * Why a feed URL is unacceptable ("" when fine): feeds are HTTPS; plain HTTP only on the loopback
 * interface.
 */
export const feedUrlProblem = (raw: string): string => {
  const u = parseUrl(raw)
  if (u === undefined || u.scheme === "" || !whatwgUrl(raw)) return "is not a URL"
  if (u.hasUser) {
    // Both are empty only for `@` and `:@`.
    const authority = raw.slice(raw.indexOf("//") + 2).split(/[/?#]/)[0] ?? ""
    const userinfo = authority.slice(0, authority.lastIndexOf("@"))
    if (userinfo !== "" && userinfo !== ":") return "must not contain credentials"
  }
  if (u.scheme === "https") return ""
  if (u.scheme === "http") {
    const host = hostnameOf(u).toLowerCase()
    if (host === "localhost" || host === "127.0.0.1" || (host === "::1" && u.host.startsWith("["))) return ""
  }
  return "must use https:// (plain http:// is allowed only for localhost)"
}

/** A parsed, verified feed document. */
export interface Feed {
  readonly schemaVersion: number
  readonly sha256: string
  readonly models: ReadonlyArray<unknown>
  /** Undefined without the key. */
  readonly annotationItems: ReadonlyArray<unknown> | undefined
  /** The document, for the cache. */
  readonly raw: JsonObject
}

/** A rejected download or document. */
export class FeedError extends Data.TaggedError("FeedError")<{ readonly message: string }> {}

const HEADER_KEYS = new Set(["format", "schemaVersion", "minReaderVersion", "sha256"])

/** The sha256 of JSON.stringify of the document's keys outside the header, sorted. */
export const feedChecksum = (doc: JsonObject): string => {
  const body: Record<string, unknown> = {}
  for (const k of Object.keys(doc).sort()) if (!HEADER_KEYS.has(k)) body[k] = doc[k]
  return createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex")
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))

/** What says whether this version can read a document. */
const Header = Schema.Struct({
  format: Schema.Literal(FEED_FORMAT),
  schemaVersion: PositiveInt,
  minReaderVersion: Schema.optionalKey(PositiveInt)
})

const Body = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  models: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_FEED_MODELS)),
  annotations: Schema.optionalKey(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_FEED_ANNOTATIONS)))
})

const decodeHeader = Schema.decodeUnknownResult(Header)
const decodeBody = Schema.decodeUnknownResult(Body)

/** A document's envelope, everything but the checksum. */
const readFeed = (doc: unknown): Result.Result<Feed, FeedError> => {
  const fail = (message: string) => Result.fail(new FeedError({ message }))
  const header = decodeHeader(doc)
  if (!isObject(doc) || Result.isFailure(header)) {
    return fail(`The document is not a LocalBase catalog feed (expected "format": "${FEED_FORMAT}").`)
  }
  const { schemaVersion, minReaderVersion } = header.success
  const readable =
    schemaVersion === FEED_SCHEMA_VERSION ||
    (schemaVersion > FEED_SCHEMA_VERSION && (minReaderVersion ?? Infinity) <= FEED_SCHEMA_VERSION)
  if (!readable) {
    return fail(
      `The feed uses schema version ${schemaVersion}; this LocalBase reads version ${FEED_SCHEMA_VERSION}. Upgrade LocalBase to use it.`
    )
  }
  const body = decodeBody(doc)
  if (Result.isFailure(body)) return fail(`The feed is malformed (${describeSchemaError(body.failure)}).`)
  const { sha256, models, annotations } = body.success
  return Result.succeed({ schemaVersion, sha256, models, annotationItems: annotations, raw: doc })
}

/** A downloaded feed document parsed and checked. */
export const parseFeed = (text: string | Uint8Array): Result.Result<Feed, FeedError> => {
  const fail = (message: string) => Result.fail(new FeedError({ message }))
  const parsed = parseJson(text)
  if (Result.isFailure(parsed)) return fail("The feed is not JSON.")
  return Result.flatMap(readFeed(parsed.success), (feed) =>
    feedChecksum(feed.raw) === feed.sha256
      ? Result.succeed(feed)
      : fail("The feed's sha256 does not match its contents; it was truncated or altered.")
  )
}

// ---- settings

/** The feed URL in force: environment, then the root's settings, then the default. url "" means off. */
export interface FeedSettings {
  readonly url: string
  /** default | settings | environment */
  readonly source: string
  readonly problem: string
}

export const feedSettingsPath = (rootDir: string) => join(rootDir, "catalog-feed.json")

const decodeSettings = Schema.decodeUnknownResult(Schema.Struct({ url: Schema.NullOr(Schema.String) }), {
  onExcessProperty: "error"
})

/** The feed URL for a root, given the environment variable's value. */
export const feedSettings = (rootDir: string, env: string | undefined): FeedSettings => {
  const fromEnv = (env ?? "").trim()
  if (fromEnv !== "") {
    if (fromEnv === "off") return { url: "", source: "environment", problem: "" }
    const p = feedUrlProblem(fromEnv)
    if (p !== "") return { url: "", source: "environment", problem: `${FEED_URL_ENV} ${p}; the feed is off.` }
    return { url: fromEnv, source: "environment", problem: "" }
  }
  const path = feedSettingsPath(rootDir)
  let bytes: Uint8Array
  try {
    bytes = fs.readFileSync(path)
  } catch {
    return { url: DEFAULT_FEED_URL, source: "default", problem: "" }
  }
  const invalid = (why: string): FeedSettings => ({
    url: DEFAULT_FEED_URL,
    source: "default",
    problem: `${path} is invalid (${why}); using the default feed.`
  })
  const parsed = parseJson(bytes)
  if (Result.isFailure(parsed)) return invalid("not JSON")
  const settings = decodeSettings(parsed.success)
  if (Result.isFailure(settings)) return invalid(describeSchemaError(settings.failure))
  const url = settings.success.url
  if (url === null) return { url: "", source: "settings", problem: "" }
  const p = feedUrlProblem(url)
  return p !== "" ? invalid(`url ${p}`) : { url, source: "settings", problem: "" }
}

const feedEnv = Config.option(Config.String(FEED_URL_ENV)).pipe(Config.map(Option.getOrUndefined))

/** The feed URL for a root, reading LOCALBASE_CATALOG_FEED_URL. */
export const readFeedSettings = Effect.fn("catalog.readFeedSettings")(function* (rootDir: string) {
  const env = yield* feedEnv.pipe(Effect.orElseSucceed(() => undefined))
  return feedSettings(rootDir, env)
})

/** Saves a URL, "" to turn the feed off, or "default". */
export const writeFeedSettings = Effect.fn("catalog.writeFeedSettings")(function* (rootDir: string, url: string) {
  const path = feedSettingsPath(rootDir)
  if (url === "default") {
    yield* Effect.try({
      try: () => fs.rmSync(path),
      catch: (e) => e
    }).pipe(
      Effect.catch((e) =>
        typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT"
          ? Effect.void
          : Effect.fail(new FeedError({ message: e instanceof Error ? e.message : String(e) }))
      )
    )
    return
  }
  if (url !== "") {
    const p = feedUrlProblem(url)
    if (p !== "") return yield* new FeedError({ message: p })
  }
  yield* writePrivateChecked(path, `{\n  "url": ${marshal(url === "" ? null : url)}\n}\n`)
})

// ---- cache

export const feedCacheDir = (rootDir: string) => join(rootDir, "cache", "catalog-feed")

const Timestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/)
)

const CacheRecord = Schema.Struct({
  url: Schema.String,
  fetchedAt: Timestamp,
  etag: Schema.NullOr(Schema.String),
  feed: Schema.Unknown
})

const StateRecord = Schema.Struct({
  url: Schema.String,
  checkedAt: Timestamp,
  lastError: Schema.NullOr(Schema.String)
})

/** A record in the cache directory, or undefined when it is absent or unreadable. */
const readRecord = <S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S): S["Type"] | undefined => {
  let bytes: Uint8Array
  try {
    bytes = fs.readFileSync(path)
  } catch {
    return undefined
  }
  const parsed = parseJson(bytes)
  if (Result.isFailure(parsed)) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(schema)(parsed.success))
}

/** The cached feed for url. Its checksum was verified when it was stored. */
const readCached = (rootDir: string, url: string) => {
  const cached = readRecord(join(feedCacheDir(rootDir), "feed.json"), CacheRecord)
  if (cached === undefined || cached.url !== url) return undefined
  const feed = Result.getOrUndefined(readFeed(cached.feed))
  return feed === undefined ? undefined : { cached, feed }
}

const readState = (rootDir: string, url: string) => {
  const state = readRecord(join(feedCacheDir(rootDir), "state.json"), StateRecord)
  return state?.url === url ? state : undefined
}

const isoNow = (ms: number) => new Date(ms).toISOString()

const writeJsonLine = (path: string, v: unknown) => writePrivateChecked(path, marshal(v) + "\n")

const modelIdOf = (raw: unknown): string => {
  if (!isObject(raw)) return ""
  const id = raw["modelId"]
  return typeof id === "string" ? id : ""
}

let builtInIdSet: ReadonlySet<string> | undefined

/** The model ids this binary ships, offered or not; a feed never provides them. */
export const builtInIds = (): ReadonlySet<string> => {
  builtInIdSet ??= new Set([...builtInEntries(), ...formerEntriesRaw()].map(modelIdOf))
  return builtInIdSet
}

/** The remote layer from the last good download, or undefined when the feed is off or nothing was downloaded. */
export const remoteLayerFor = (rootDir: string, settings: FeedSettings): RemoteLayer | undefined => {
  if (settings.url === "") return undefined
  const found = readCached(rootDir, settings.url)
  if (found === undefined) return undefined
  const ids = builtInIds()
  const entries = found.feed.models.filter((m) => {
    const id = modelIdOf(m)
    return id === "" || !ids.has(id)
  })
  return { url: settings.url, entries, annotations: parseAnnotations(found.feed.annotationItems).annotations }
}

/** The remote layer from the last good download. It never uses the network. */
export const readRemoteLayer = Effect.fn("catalog.readRemoteLayer")(function* (rootDir: string) {
  return remoteLayerFor(rootDir, yield* readFeedSettings(rootDir))
})

/** The effective catalog of a root: built-in, the cached remote feed and catalog.d. */
export const loadRoot = Effect.fn("catalog.loadRoot")(function* (rootDir: string) {
  const remote = yield* readRemoteLayer(rootDir)
  return yield* loadLayers(join(rootDir, "catalog.d"), remote)
})

// ---- refresh

export interface RefreshOptions {
  readonly force?: boolean
  /** The fetch to use; a netguard fetch allowing the feed's host by default. */
  readonly fetch?: typeof globalThis.fetch
  /** The time now (ms); Date.now by default. */
  readonly now?: () => number
}

export interface RefreshResult {
  /** disabled | fresh | unchanged | updated | failed */
  readonly outcome: string
  readonly url: string
  readonly error: string
}

const MAX_REDIRECTS = 20
const REDIRECT_STATUSES = [301, 302, 303, 307, 308]

class Refused extends Data.TaggedError("Refused")<{ readonly message: string }> {}

/** The reason of a failed request. */
const reasonOf = (e: unknown): string => {
  if (e instanceof netguard.UrlError) return e.cause.message
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return "the request timed out"
  return e instanceof Error ? e.message : String(e)
}

const exists = (path: string) => {
  try {
    fs.statSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Downloads the feed when the cached copy is older than the TTL (or always with force), validates
 * it and replaces the cache. On failure the last good copy stays and the error is recorded. Never
 * fails: the outcome says what happened.
 */
export const refreshFeed = Effect.fn("catalog.refreshFeed")(function* (rootDir: string, o: RefreshOptions = {}) {
  const now = o.now?.() ?? Date.now()
  const s = yield* readFeedSettings(rootDir)
  if (s.url === "") return { outcome: "disabled", url: "", error: "" } satisfies RefreshResult
  const url = s.url
  const found = readCached(rootDir, url)
  const state = readState(rootDir, url)
  const lastCheck = state?.checkedAt ?? found?.cached.fetchedAt ?? ""
  const lastMs = parseRFC3339(lastCheck)
  if (o.force !== true && found !== undefined && lastMs !== undefined && now - lastMs < FEED_TTL) {
    return { outcome: "fresh", url, error: "" } satisfies RefreshResult
  }
  // Never create files in a directory that is not a LocalBase root yet.
  const writable = exists(join(rootDir, MARKER_NAME))
  const dir = feedCacheDir(rootDir)
  // A failure here shows up in the write that follows.
  const makeDir = Effect.try(() => fs.mkdirSync(dir, { recursive: true, mode: 0o700 })).pipe(Effect.ignore)
  const record = (lastError: string) =>
    writable
      ? makeDir.pipe(
          Effect.andThen(
            writeJsonLine(join(dir, "state.json"), {
              url,
              checkedAt: isoNow(now),
              lastError: lastError === "" ? null : lastError
            })
          ),
          Effect.ignore
        )
      : Effect.void
  const fail = (msg: string) =>
    record(msg).pipe(Effect.as({ outcome: "failed", url, error: msg } satisfies RefreshResult))

  // The feed may be on a private host the person named; its redirects may not.
  const host = (() => {
    try {
      return new URL(url).hostname.replace(/^\[(.*)\]$/, "$1")
    } catch {
      return ""
    }
  })()
  const doFetch = o.fetch ?? netguard.makeFetch({ allowHosts: [host] })
  const headers: Record<string, string> = { Accept: "application/json" }
  if (found?.cached.etag != null) headers["If-None-Match"] = found.cached.etag

  const download = Effect.tryPromise({
    try: async (signal) => {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(FEED_REQUEST_TIMEOUT)])
      let current = new URL(url)
      let currentWritten = url
      let currentScheme = parseUrl(url)?.scheme ?? ""
      for (let hop = 0; ; hop++) {
        const res = await doFetch(current, { headers, redirect: "manual", signal: timeout })
        const location = res.headers.get("location")
        if (location === null || !REDIRECT_STATUSES.includes(res.status)) {
          if (res.status === 304 && found !== undefined) return { status: 304, body: undefined, etag: null }
          if (res.status < 200 || res.status > 299) return { status: res.status, body: undefined, etag: null }
          return { status: res.status, body: res, etag: res.headers.get("etag") }
        }
        await res.body?.cancel()
        if (hop + 1 >= MAX_REDIRECTS) throw new Error(`stopped after ${MAX_REDIRECTS} redirects`)
        // Judged as written, so a host like 127.1 or 0x7f000001 is not taken for 127.0.0.1.
        const ref = parseUrl(location)
        if (ref === undefined) throw new Error(`failed to parse Location header ${quoted(location)}`)
        const written =
          ref.scheme !== ""
            ? location
            : ref.host !== "" || ref.hasUser
              ? `${currentScheme}:${location}`
              : currentWritten
        const problem = feedUrlProblem(written)
        if (problem !== "") throw new Refused({ message: problem })
        if (ref.scheme !== "") currentScheme = ref.scheme
        currentWritten = written
        current = new URL(location, current)
      }
    },
    catch: (e) => e
  })
  const answer = yield* Effect.result(download)
  if (Result.isFailure(answer)) {
    const e = answer.failure
    if (e instanceof Refused) return yield* fail(`The feed redirected to a URL that ${e.message}.`)
    return yield* fail(`Could not reach the feed (${reasonOf(e)}).`)
  }
  const { status, etag } = answer.success
  if (status === 304 && found !== undefined) {
    yield* record("")
    return { outcome: "unchanged", url, error: "" } satisfies RefreshResult
  }
  if (status < 200 || status > 299) return yield* fail(`The feed server answered ${status}.`)
  if (answer.success.body === undefined) return yield* fail(`The feed server answered ${status}.`)
  const body = yield* Effect.result(readBounded(answer.success.body, MAX_FEED_BYTES))
  if (Result.isFailure(body)) {
    return yield* fail(
      body.failure instanceof BodyTooLargeError
        ? "The feed is larger than 8 MiB."
        : `The feed download failed (${reasonOf(body.failure.cause)}).`
    )
  }
  const parsed = parseFeed(body.success)
  if (Result.isFailure(parsed)) return yield* fail(parsed.failure.message)
  const feed = parsed.success
  const prev = readCached(rootDir, url)
  const unchanged = prev !== undefined && prev.feed.sha256 === feed.sha256
  if (writable) {
    const written = yield* Effect.result(
      makeDir.pipe(
        Effect.andThen(
          writeJsonLine(join(dir, "feed.json"), {
            url,
            fetchedAt: isoNow(now),
            etag: etag === null || etag === "" ? null : etag,
            feed: feed.raw
          })
        )
      )
    )
    if (Result.isFailure(written)) return yield* fail(`The feed could not be cached (${written.failure.message}).`)
  }
  yield* record("")
  return { outcome: unchanged ? "unchanged" : "updated", url, error: "" } satisfies RefreshResult
})

// ---- status

/** The feed for a root, as the API returns it. */
export interface FeedStatus {
  readonly enabled: boolean
  readonly url: string | null
  readonly source: string
  readonly problem: string | null
  readonly fetchedAt: string | null
  readonly checkedAt: string | null
  readonly revision: string | null
  readonly stale: boolean
  readonly lastError: string | null
  readonly entries: number
  readonly builtIn: number
  readonly added: ReadonlyArray<string>
  readonly skipped: number
  readonly schemaVersion: number | null
  readonly annotations: number
  readonly annotationsSkipped: number
}

/** The feed's status; cat is the effective catalog for the root. now is in ms. */
export const status = Effect.fn("catalog.feedStatus")(function* (
  rootDir: string,
  cat: Catalog | undefined,
  now: number
) {
  const s = yield* readFeedSettings(rootDir)
  const base: FeedStatus = {
    enabled: false,
    url: null,
    source: s.source,
    problem: s.problem === "" ? null : s.problem,
    fetchedAt: null,
    checkedAt: null,
    revision: null,
    stale: false,
    lastError: null,
    entries: 0,
    builtIn: 0,
    added: [],
    skipped: 0,
    schemaVersion: null,
    annotations: 0,
    annotationsSkipped: 0
  }
  if (s.url === "") return base
  const found = readCached(rootDir, s.url)
  const state = readState(rootDir, s.url)
  const checked = state?.checkedAt ?? found?.cached.fetchedAt ?? ""
  const ids = builtInIds()
  const annotations = found === undefined ? undefined : parseAnnotations(found.feed.annotationItems)
  const checkedMs = parseRFC3339(checked)
  return {
    ...base,
    enabled: true,
    url: s.url,
    fetchedAt: found?.cached.fetchedAt ?? null,
    checkedAt: checked === "" ? null : checked,
    revision: found?.feed.sha256 ?? null,
    stale: found === undefined || checkedMs === undefined || now - checkedMs >= FEED_TTL,
    lastError: state?.lastError ?? null,
    entries: found?.feed.models.length ?? 0,
    builtIn:
      found?.feed.models.filter((m) => {
        const id = modelIdOf(m)
        return id !== "" && ids.has(id)
      }).length ?? 0,
    added: cat?.all().flatMap((m) => (m.origin === "remote" ? [m.modelId] : [])) ?? [],
    skipped: cat?.diagnostics.filter((d) => d.tier === "remote").length ?? 0,
    schemaVersion: found?.feed.schemaVersion ?? null,
    annotations: annotations?.annotations.length ?? 0,
    annotationsSkipped: annotations?.skipped ?? 0
  } satisfies FeedStatus
})
