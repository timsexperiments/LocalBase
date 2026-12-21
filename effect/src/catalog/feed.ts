// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The remote catalog feed (internal/catalog/feed.go, TS catalog/remote-feed.ts): the project
 * publishes its catalog as a feed a gateway downloads about once a day, so new models arrive
 * without a release. The document is checked as a whole (format, version, a sha256 of its body),
 * then each entry like any catalog entry. The last good download under
 * `<root>/cache/catalog-feed/` is what every process loads; a failed refresh keeps it.
 *
 * The feed URL is `LOCALBASE_CATALOG_FEED_URL` (read through Config), then
 * `<root>/catalog-feed.json`, then {@link DEFAULT_FEED_URL}.
 */
import { Config, Data, Effect, Option, Result } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { parse as parseJson } from "../jsjson/jsjson.ts"
import { parseRFC3339 } from "../lease/record.ts"
import * as netguard from "../netguard/netguard.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import { marshal } from "../obs/json.ts"
import { MARKER_NAME } from "../root/files.ts"
import { writePrivateChecked } from "../safefile/safefile.ts"
import { goHostname, MAX_FEED_ANNOTATIONS, parseUrl, parseAnnotations, whatwgUrl } from "./annotations.ts"
import { builtInEntries } from "./builtin.ts"
import { type Catalog, loadLayers, type RemoteLayer } from "./catalog.ts"
import { adoptFormerEntries, formerIds } from "./former.ts"

export const FEED_FORMAT = "localbase-catalog-feed"
export const FEED_SCHEMA_VERSION = 2
export const FEED_LEGACY_VERSION = 1
export const DEFAULT_FEED_URL = "https://raw.githubusercontent.com/timsexperiments/LocalBase/main/catalog/feed-v2.json"
/** How old the cached feed may get before a check downloads it again (ms). */
export const FEED_TTL = 24 * 60 * 60 * 1000
export const FEED_URL_ENV = "LOCALBASE_CATALOG_FEED_URL"
/** How often the gateway checks the feed (ms). */
export const FEED_CHECK_INTERVAL = 60 * 60 * 1000
export const MAX_FEED_BYTES = 8 * 1024 * 1024
const MAX_FEED_MODELS = 5_000
const FEED_REQUEST_TIMEOUT = 20_000

const FEED_SHA_RE = /^[0-9a-f]{64}$/

type JsonObject = { readonly [k: string]: unknown }
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * Why a feed URL is unacceptable ("" when fine): feeds are HTTPS; plain HTTP only on the loopback
 * interface.
 */
export const feedUrlProblem = (raw: string): string => {
  const u = parseUrl(raw)
  if (u === undefined || u.scheme === "" || !whatwgUrl(raw)) return "is not a URL"
  if (u.hasUser) {
    // Go's user name and password are both empty only for `@` and `:@` (an escape decodes to a byte).
    const authority = raw.slice(raw.indexOf("//") + 2).split(/[/?#]/)[0] ?? ""
    const userinfo = authority.slice(0, authority.lastIndexOf("@"))
    if (userinfo !== "" && userinfo !== ":") return "must not contain credentials"
  }
  if (u.scheme === "https") return ""
  if (u.scheme === "http") {
    const host = goHostname(u).toLowerCase()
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

/** JavaScript's default string order (UTF-16 code units). */
const utf16Compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The sha256 of JSON.stringify of the models (v1) or of the body keys, sorted (v2 and later).
 */
export const feedChecksum = (version: number, doc: JsonObject): string => {
  let payload: string
  if (version === FEED_LEGACY_VERSION) {
    payload = JSON.stringify(doc["models"]) ?? "null"
  } else {
    const body: Record<string, unknown> = {}
    for (const k of Object.keys(doc)
      .filter((k) => !HEADER_KEYS.has(k))
      .sort(utf16Compare)) {
      body[k] = doc[k]
    }
    payload = JSON.stringify(body)
  }
  return createHash("sha256").update(payload, "utf8").digest("hex")
}

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= Number.MAX_SAFE_INTEGER ? v : undefined

const readableVersion = (schema: number, minReader: number | undefined, hasMin: boolean) =>
  schema <= FEED_SCHEMA_VERSION || (hasMin && minReader !== undefined && minReader <= FEED_SCHEMA_VERSION)

const kindOf = (v: unknown): string =>
  v === null
    ? "null"
    : Array.isArray(v)
      ? "array"
      : typeof v === "object"
        ? "object"
        : typeof v === "string" || typeof v === "boolean" || typeof v === "number"
          ? typeof v
          : "undefined"

/** A downloaded feed document parsed and checked (TS parseCatalogFeed, with its messages). */
export const parseFeed = (text: string | Uint8Array): Result.Result<Feed, FeedError> => {
  const fail = (message: string) => Result.fail(new FeedError({ message }))
  const parsed = parseJson(text)
  if (Result.isFailure(parsed)) return fail("The feed is not JSON.")
  const doc = parsed.success
  const notFeed = `The document is not a LocalBase catalog feed (expected "format": "${FEED_FORMAT}").`
  if (!isObject(doc)) return fail(notFeed)
  const schema = positiveInt(doc["schemaVersion"])
  const hasMin = Object.hasOwn(doc, "minReaderVersion")
  const minReader = positiveInt(doc["minReaderVersion"])
  if (doc["format"] !== FEED_FORMAT || schema === undefined || (hasMin && minReader === undefined)) return fail(notFeed)
  if (!readableVersion(schema, minReader, hasMin)) {
    return fail(
      `The feed uses schema version ${schema}; this LocalBase reads up to version ${FEED_SCHEMA_VERSION}. Upgrade LocalBase to use it.`
    )
  }
  const malformed = (path: string, msg: string) => fail(`The feed is malformed (${path}: ${msg}).`)
  const sha = doc["sha256"]
  if (typeof sha !== "string") return malformed("sha256", "Invalid input: expected string, received " + kindOf(sha))
  if (!FEED_SHA_RE.test(sha)) return malformed("sha256", "Invalid string: must match pattern /^[0-9a-f]{64}$/")
  const models = doc["models"]
  if (!Array.isArray(models)) return malformed("models", "Invalid input: expected array, received " + kindOf(models))
  if (models.length > MAX_FEED_MODELS) {
    return malformed("models", `Too big: expected array to have <=${MAX_FEED_MODELS} items`)
  }
  let annotationItems: ReadonlyArray<unknown> | undefined
  if (Object.hasOwn(doc, "annotations")) {
    const av = doc["annotations"]
    if (!Array.isArray(av)) return malformed("annotations", "Invalid input: expected array, received " + kindOf(av))
    if (av.length > MAX_FEED_ANNOTATIONS) {
      return malformed("annotations", `Too big: expected array to have <=${MAX_FEED_ANNOTATIONS} items`)
    }
    annotationItems = av
  }
  if (feedChecksum(schema, doc) !== sha) {
    return fail("The feed's sha256 does not match its contents; it was truncated or altered.")
  }
  return Result.succeed({ schemaVersion: schema, sha256: sha, models, annotationItems, raw: doc })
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
  if (Result.isFailure(parsed)) return invalid("JSON Parse error: Unable to parse JSON string")
  const o = parsed.success
  if (!isObject(o)) return invalid("Invalid input: expected object, received " + kindOf(o))
  const extra = Object.keys(o).find((k) => k !== "url")
  if (extra !== undefined) return invalid(`Unrecognized key: "${extra}"`)
  const u = o["url"]
  if (u === null) return { url: "", source: "settings", problem: "" }
  if (typeof u === "string") {
    if (u === "") return invalid("Too small: expected string to have >=1 characters")
    const p = feedUrlProblem(u)
    if (p !== "") return invalid(p)
    return { url: u, source: "settings", problem: "" }
  }
  return invalid("Invalid input: expected string, received " + kindOf(u))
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

interface CachedFeed {
  readonly url: string
  readonly fetchedAt: string
  readonly etag: string | null
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** A JSON file as a Go struct would read it: fields of the wrong type refuse the whole file. */
const readRecord = (path: string): JsonObject | undefined => {
  let bytes: Uint8Array
  try {
    bytes = fs.readFileSync(path)
  } catch {
    return undefined
  }
  const parsed = parseJson(bytes)
  return Result.isSuccess(parsed) && isObject(parsed.success) ? parsed.success : undefined
}

const stringField = (o: JsonObject, k: string): string | undefined => {
  const v = o[k]
  return v === undefined || v === null ? "" : typeof v === "string" ? v : undefined
}

/**
 * A cached document: the same checks as a download except the checksum, which was verified when
 * it was stored.
 */
const parseCachedFeed = (doc: unknown): Feed | undefined => {
  if (!isObject(doc)) return undefined
  const schema = positiveInt(doc["schemaVersion"])
  const hasMin = Object.hasOwn(doc, "minReaderVersion")
  if (schema === undefined || !readableVersion(schema, positiveInt(doc["minReaderVersion"]), hasMin)) return undefined
  const sha = typeof doc["sha256"] === "string" ? doc["sha256"] : ""
  const models = doc["models"]
  if (!Array.isArray(models) || !FEED_SHA_RE.test(sha)) return undefined
  const av = doc["annotations"]
  return {
    schemaVersion: schema,
    sha256: sha,
    models,
    annotationItems: Object.hasOwn(doc, "annotations") ? (Array.isArray(av) ? av : undefined) : undefined,
    raw: doc
  }
}

/** The cached feed for url, re-parsed and still readable by this version. */
const readCached = (rootDir: string, url: string): { readonly cached: CachedFeed; readonly feed: Feed } | undefined => {
  const o = readRecord(join(feedCacheDir(rootDir), "feed.json"))
  if (o === undefined) return undefined
  const cachedUrl = stringField(o, "url")
  const fetchedAt = stringField(o, "fetchedAt")
  const etag = o["etag"]
  if (cachedUrl !== url || fetchedAt === undefined || !ISO_RE.test(fetchedAt)) return undefined
  if (etag !== undefined && etag !== null && typeof etag !== "string") return undefined
  const feed = parseCachedFeed(o["feed"])
  if (feed === undefined) return undefined
  return { cached: { url: cachedUrl, fetchedAt, etag: typeof etag === "string" ? etag : null }, feed }
}

interface FeedState {
  readonly url: string
  readonly checkedAt: string
  readonly lastError: string | null
}

const readState = (rootDir: string, url: string): FeedState | undefined => {
  const o = readRecord(join(feedCacheDir(rootDir), "state.json"))
  if (o === undefined) return undefined
  const stateUrl = stringField(o, "url")
  const checkedAt = stringField(o, "checkedAt")
  const lastError = o["lastError"]
  if (stateUrl !== url || checkedAt === undefined || !ISO_RE.test(checkedAt)) return undefined
  if (lastError !== undefined && lastError !== null && typeof lastError !== "string") return undefined
  return { url: stateUrl, checkedAt, lastError: typeof lastError === "string" ? lastError : null }
}

const isoNow = (ms: number) => new Date(ms).toISOString()

const writeJsonLine = (path: string, v: unknown) => writePrivateChecked(path, marshal(v) + "\n")

const modelIdOf = (raw: unknown): string => {
  if (!isObject(raw)) return ""
  const id = raw["modelId"]
  return typeof id === "string" ? id : ""
}

let builtInIdSet: ReadonlySet<string> | undefined

/**
 * The model ids this binary ships or an earlier release shipped (former entries); a feed never
 * provides them. The published feed keeps former entries for older binaries.
 */
export const builtInIds = (): ReadonlySet<string> => {
  builtInIdSet ??= new Set([...formerIds(), ...builtInEntries().map(modelIdOf)])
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

/**
 * The effective catalog of a root: built-in, the cached remote feed and catalog.d. Installed former
 * entries are kept as user entries first (TS loadCatalogSources).
 */
export const loadRoot = Effect.fn("catalog.loadRoot")(function* (rootDir: string) {
  yield* adoptFormerEntries(rootDir, [])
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
/** Reading the body failed after the response arrived (Go: "The feed download failed"). */
class BodyError extends Data.TaggedError("BodyError")<{ readonly cause: unknown }> {}

/** The reason of a failed request, as Go's errMessage takes it out of a *url.Error. */
const reasonOf = (e: unknown): string => {
  if (e instanceof netguard.UrlError) return e.cause.message
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return "context deadline exceeded"
  return e instanceof Error ? e.message : String(e)
}

/** Reads a body up to limit + 1 bytes. */
const readLimited = async (res: Response, limit: number): Promise<Uint8Array> => {
  const reader = res.body?.getReader()
  if (reader === undefined) return new Uint8Array()
  const chunks: Array<Uint8Array> = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      break
    }
  }
  return Buffer.concat(chunks)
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
  // Go ignores a failed MkdirAll; the write that follows says what went wrong.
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
          const length = Number(res.headers.get("content-length") ?? "-1")
          if (length > MAX_FEED_BYTES) {
            await res.body?.cancel()
            return { status: res.status, body: "too-large" as const, etag: null }
          }
          const body = await readLimited(res, MAX_FEED_BYTES).catch((cause: unknown) => {
            throw new BodyError({ cause })
          })
          return { status: res.status, body, etag: res.headers.get("etag") }
        }
        await res.body?.cancel()
        if (hop + 1 >= MAX_REDIRECTS) throw new Error(`stopped after ${MAX_REDIRECTS} redirects`)
        // Go resolves the Location against the request URL and judges the result as written
        // (r.URL.String()), so a host like 127.1 or 0x7f000001 is not taken for 127.0.0.1.
        const ref = parseUrl(location)
        if (ref === undefined) throw new Error(`failed to parse Location header ${goQuote(location)}`)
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
    if (e instanceof BodyError) return yield* fail(`The feed download failed (${reasonOf(e.cause)}).`)
    return yield* fail(`Could not reach the feed (${reasonOf(e)}).`)
  }
  const { status, body, etag } = answer.success
  if (status === 304 && found !== undefined) {
    yield* record("")
    return { outcome: "unchanged", url, error: "" } satisfies RefreshResult
  }
  if (status < 200 || status > 299) return yield* fail(`The feed server answered ${status}.`)
  if (body === "too-large" || body === undefined || body.byteLength > MAX_FEED_BYTES) {
    return yield* fail("The feed is larger than 8 MiB.")
  }
  const parsed = parseFeed(body)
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

/** The feed for a root (TS CatalogFeedStatus), as the API returns it. */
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
