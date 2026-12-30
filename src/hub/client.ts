// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Hub client for one root: responses are cached under
 * <root>/cache/hf/ for ten minutes, and a failed request falls back to the cached copy when one
 * exists. Model information and search.
 */
import { Effect, Result } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import * as netguard from "../netguard/netguard.ts"
import { warnRefusedWrite, writePrivateChecked } from "../safefile/safefile.ts"
import { likelyKind, PUBLIC_ENDPOINT } from "./classify.ts"
import { type Hit, type ModelInfo, parseHits, parseModelInfo } from "./info.ts"
import { endpointOf, hfEndpoint, hfToken } from "./settings.ts"
import { BodyTooLargeError, readBounded } from "../shared/body.ts"
import { HubError, InvalidRepoError, validRepoId } from "./reference.ts"
import { isObject } from "../shared/guards.ts"
import { compareBytes } from "../shared/order.ts"

const CACHE_TTL_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000
const MAX_BODY = 64 << 20

export interface ClientOptions {
  readonly root: string
  /** Sent only to the Hub endpoint, for gated repositories. */
  readonly token?: string
  /** The Hub API origin (default HF_ENDPOINT, else the public Hub); tests point it at a local server. */
  readonly endpoint?: string
  /** The HTTP client (default: a guarded one per Hub host). */
  readonly fetch?: typeof globalThis.fetch
  /** The clock, in Unix milliseconds. */
  readonly now?: () => number
}

/** The guarded clients, one per Hub host, kept for their connections. */
const defaultClients = new Map<string, typeof globalThis.fetch>()

/**
 * The default client reaches public addresses, and the Hub endpoint itself, which may be a private
 * mirror named by the person running LocalBase.
 */
const defaultClient = (endpoint: string): typeof globalThis.fetch => {
  let host = ""
  try {
    host = new URL(endpoint).hostname.replace(/^\[|\]$/g, "")
  } catch {
    host = ""
  }
  let f = defaultClients.get(host)
  if (f === undefined) {
    f = netguard.makeFetch({ allowHosts: [host] })
    defaultClients.set(host, f)
  }
  return f
}

/** The cache file of a URL: sha256 of the URL, first 32 hex digits. */
export const cachePath = (root: string, u: string): string =>
  join(root, "cache", "hf", createHash("sha256").update(u).digest("hex").slice(0, 32) + ".json")

interface Fetched {
  readonly body: unknown
  readonly cached: boolean
}

/** scheme://host of a URL as written. */
const schemeHost = (u: string): string => {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(u)
  return m === null ? "" : (m[1] ?? "").toLowerCase() + "://" + (m[2] ?? "")
}

const reasonOf = (e: unknown): string => {
  if (e instanceof netguard.UrlError) return e.cause.message
  if (e instanceof Error && e.name === "TimeoutError") return "context deadline exceeded"
  return e instanceof Error ? e.message : String(e)
}

export class Client {
  constructor(readonly options: ClientOptions) {}

  get root(): string {
    return this.options.root
  }

  /** The Hub API origin: the client's endpoint, else HF_ENDPOINT, else the public Hub. */
  get endpoint(): Effect.Effect<string> {
    const own = this.options.endpoint ?? ""
    return own !== "" ? Effect.succeed(endpointOf(own)) : hfEndpoint
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private readCache(u: string): { readonly fetchedAt: number; readonly body: unknown } | undefined {
    try {
      const e: unknown = JSON.parse(fs.readFileSync(cachePath(this.root, u), "utf8"))
      if (!isObject(e) || e["url"] !== u || !Object.hasOwn(e, "body")) return undefined
      const fetchedAt = typeof e["fetchedAt"] === "number" ? e["fetchedAt"] : 0
      if (e["fetchedAt"] !== undefined && e["fetchedAt"] !== null && typeof e["fetchedAt"] !== "number") {
        return undefined
      }
      return { fetchedAt, body: e["body"] }
    } catch {
      return undefined
    }
  }

  /** Saves a response; a refused write is logged, any other failure costs only a refetch. */
  writeCache(u: string, body: string, now: number): Effect.Effect<void> {
    const root = this.root
    return Effect.gen(function* () {
      // Never create files in a directory that is not a LocalBase root yet.
      if (!fs.existsSync(join(root, ".localbase-root.json"))) return
      const dir = join(root, "cache", "hf")
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      } catch {
        return
      }
      const entry = `{"url":${JSON.stringify(u)},"fetchedAt":${now},"body":${body}}`
      yield* writePrivateChecked(cachePath(root, u), entry).pipe(Effect.catch((e) => warnRefusedWrite(e)))
    })
  }

  /** Fetches JSON with caching and offline-safe errors. */
  getJSON(u: string, what: string): Effect.Effect<Fetched, HubError> {
    const self = this
    return Effect.gen(function* () {
      const now = self.now()
      const cached = self.readCache(u)
      if (cached !== undefined && now - cached.fetchedAt < CACHE_TTL_MS) return { body: cached.body, cached: true }
      const endpoint = yield* self.endpoint
      const headers: Record<string, string> = { Accept: "application/json" }
      const token = yield* hfToken(self.options.token)
      if (token !== "" && schemeHost(u) === endpoint) headers["Authorization"] = "Bearer " + token
      const doFetch = self.options.fetch ?? defaultClient(endpoint)
      const res = yield* Effect.tryPromise({
        try: async (signal) => {
          const r = await doFetch(u, {
            headers,
            signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
          })
          return r
        },
        catch: (e) => e
      }).pipe(
        Effect.flatMap((r) => Effect.map(readBounded(r, MAX_BODY), (body) => ({ status: r.status, body }))),
        Effect.result
      )
      if (res._tag === "Failure") {
        if (res.failure instanceof BodyTooLargeError) {
          return yield* HubError.of(`Hugging Face sent too large a response while trying to ${what}.`)
        }
        if (cached !== undefined) return { body: cached.body, cached: true }
        return yield* HubError.of(
          `Could not reach Hugging Face to ${what} (${reasonOf(res.failure)}). Check the network connection and try again; nothing was changed.`
        )
      }
      const { status, body } = res.success
      if (status < 200 || status > 299) {
        if (status >= 500 && cached !== undefined) return { body: cached.body, cached: true }
        if (status === 404) return yield* HubError.of(`Hugging Face has no public repository for that name (${what}).`)
        if (status === 401 || status === 403) {
          return yield* HubError.of(
            `Hugging Face refused access (${status}) while trying to ${what}. The repository may be gated: accept its terms on huggingface.co and save a token with \`local-base configure --hf-token\`.`,
            "hub_auth_required"
          )
        }
        if (status === 429) {
          return yield* HubError.of(
            `Hugging Face answered 429 (rate limited) while trying to ${what}. Wait a minute, or save a Hugging Face token for a higher limit; nothing was changed.`,
            "hub_rate_limited"
          )
        }
        return yield* HubError.of(
          `Hugging Face answered ${status} while trying to ${what}. Try again later; nothing was changed.`
        )
      }
      let text: string
      let parsed: unknown
      try {
        text = new TextDecoder("utf-8", { fatal: false }).decode(body)
        parsed = JSON.parse(text)
      } catch {
        return yield* HubError.of(`Hugging Face sent a response that is not JSON while trying to ${what}.`)
      }
      yield* self.writeCache(u, text, now)
      return { body: parsed, cached: false }
    })
  }

  /** Fetches a repository's information (with the scheduler prediction of single-file image repositories). */
  modelInfo(repo: string): Effect.Effect<ModelInfo, HubError | InvalidRepoError> {
    const self = this
    return Effect.gen(function* () {
      if (!validRepoId(repo)) return yield* new InvalidRepoError()
      const endpoint = yield* self.endpoint
      const { body } = yield* self.getJSON(`${endpoint}/api/models/${repo}?blobs=true`, "look up " + repo)
      const parsed = parseModelInfo(body)
      // The id the Hub answers with is built into entries and addresses, so it has to be a repository id too.
      // It can differ from the one asked for: a renamed repository answers with its new name.
      if (Result.isFailure(parsed) || !validRepoId(parsed.success.id)) {
        const problem = Result.isFailure(parsed) ? ` (${parsed.failure})` : ""
        return yield* HubError.of(
          `Hugging Face returned model information for ${repo} that LocalBase does not understand${problem}.`
        )
      }
      const info = parsed.success
      return { ...info, schedulerPrediction: yield* self.schedulerPrediction(endpoint, info) }
    }).pipe(Effect.withSpan("hub.modelInfo"))
  }

  /** Up to the first limit bytes of a repository's file; undefined when they can't be had. */
  fileStart(repo: string, revision: string, path: string, limit: number): Effect.Effect<Uint8Array | undefined> {
    const self = this
    return Effect.gen(function* () {
      const endpoint = yield* self.endpoint
      const headers: Record<string, string> = { Range: `bytes=0-${limit - 1}` }
      const token = yield* hfToken(self.options.token)
      if (token !== "") headers["Authorization"] = "Bearer " + token
      const file = path.split("/").map(encodeURIComponent).join("/")
      const res = yield* Effect.tryPromise((signal) =>
        (self.options.fetch ?? defaultClient(endpoint))(`${endpoint}/${repo}/resolve/${revision}/${file}`, {
          headers,
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        })
      )
      const start = yield* readBounded(res, limit)
      return res.ok ? start : undefined
    }).pipe(Effect.orElseSucceed(() => undefined))
  }

  private schedulerPrediction(endpoint: string, info: ModelInfo): Effect.Effect<string> {
    if (!info.siblings.some((s) => s.rfilename === SCHEDULER_CONFIG)) return Effect.succeed("")
    const likely = likelyKind(info.pipelineTag, info.tags, info.id, info.library)
    if (likely.kind !== "image" || (likely.pipeline ?? "") !== "") return Effect.succeed("")
    return this.getJSON(
      `${endpoint}/${info.id}/resolve/${info.sha}/${SCHEDULER_CONFIG}`,
      "read the scheduler config of " + info.id
    ).pipe(
      Effect.map(({ body }) => {
        const p = isObject(body) ? body["prediction_type"] : undefined
        return p === "v_prediction" ? "v" : p === "epsilon" ? "eps" : ""
      }),
      Effect.orElseSucceed(() => "")
    )
  }

  private searchPage(
    limit: number,
    search: string,
    filter: string,
    pipelineTag: string,
    optional: boolean,
    sort: SearchSort
  ): Effect.Effect<{ readonly hits: Array<Hit>; readonly cached: boolean }, HubError> {
    const self = this
    return Effect.gen(function* () {
      const pairs: Array<[string, string]> = [
        ["sort", sort === "updated" ? "lastModified" : "downloads"],
        ["direction", "-1"],
        ["limit", String(limit)]
      ]
      if (filter !== "") pairs.push(["filter", filter])
      if (pipelineTag !== "") pairs.push(["pipeline_tag", pipelineTag])
      if (search !== "") pairs.push(["search", search])
      for (const f of SEARCH_FIELDS) pairs.push(["expand[]", f])
      if (sort === "updated") pairs.push(["expand[]", "lastModified"])
      const endpoint = yield* self.endpoint
      const page = yield* self
        .getJSON(`${endpoint}/api/models?${new URLSearchParams(pairs)}`, "search models")
        .pipe(Effect.result)
      if (page._tag === "Failure") {
        if (optional) return { hits: [], cached: true }
        return yield* page.failure
      }
      const hits = parseHits(page.success.body)
      if (Result.isFailure(hits)) {
        if (optional) return { hits: [], cached: true }
        return yield* HubError.of(
          `Hugging Face returned search results LocalBase does not understand (${hits.failure}).`
        )
      }
      return { hits: hits.success, cached: page.success.cached }
    })
  }

  /**
   * Searches the Hub, the most downloaded or most recently updated first: GGUF repositories for language models,
   * recognition repositories for speech, text-to-image ones for images (plus image-to-image and
   * GGUF repositories of a pipeline LocalBase can launch).
   */
  search(
    kindIn: string,
    query: string,
    limitIn: number,
    sort: SearchSort = "downloads"
  ): Effect.Effect<{ readonly hits: Array<Hit>; readonly cached: boolean }, HubError> {
    const kind = kindIn === "" ? "llm" : kindIn
    const limit = limitIn <= 0 ? 20 : limitIn
    const words = query
      .split(/\s+/)
      .filter((w) => w !== "")
      .filter((w) => !(kind === "llm" && w.toLowerCase() === "gguf"))
    let search = words.join(" ")
    if (search === "" && kind === "stt") search = "whisper"
    const queries: Array<{ readonly filter: string; readonly pipeline: string }> =
      kind === "llm"
        ? [{ filter: "gguf", pipeline: "" }]
        : kind === "stt"
          ? [{ filter: "", pipeline: "automatic-speech-recognition" }]
          : [
              { filter: "", pipeline: "text-to-image" },
              { filter: "", pipeline: "image-to-image" },
              ...(search !== "" ? [{ filter: "gguf", pipeline: "" }] : [])
            ]
    return Effect.forEach(queries, (q, i) => this.searchPage(limit, search, q.filter, q.pipeline, i > 0, sort), {
      concurrency: "unbounded"
    }).pipe(
      Effect.map((pages) => {
        const seen = new Set<string>()
        let hits: Array<Hit> = []
        let allCached = true
        pages.forEach((p, i) => {
          allCached = allCached && p.cached
          for (const h of p.hits) {
            // Extra image searches only add repositories of a launchable pipeline.
            if (i > 0 && (h.likely.pipeline ?? "") === "") continue
            if (!seen.has(h.repo)) {
              seen.add(h.repo)
              hits.push(h)
            }
          }
        })
        if (pages.length > 1) {
          hits.sort((a, b) =>
            sort === "updated" ? compareBytes(b.updatedAt ?? "", a.updatedAt ?? "") : b.downloads - a.downloads
          )
        }
        if (hits.length > limit) hits = hits.slice(0, limit)
        return { hits, cached: allCached }
      }),
      Effect.withSpan("hub.search")
    )
  }
}

const SCHEDULER_CONFIG = "scheduler/scheduler_config.json"

export const SEARCH_SORTS = ["downloads", "updated"] as const
export type SearchSort = (typeof SEARCH_SORTS)[number]

const SEARCH_FIELDS = ["downloads", "likes", "pipeline_tag", "tags", "gated", "library_name", "sha"]

/** Where a person accepts a gated repository's terms. */
export const repoUrl = (repo: string): string => PUBLIC_ENDPOINT + "/" + repo
