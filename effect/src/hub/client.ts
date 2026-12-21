// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Hub client for one root (internal/hub/client.go): responses are cached under
 * <root>/cache/hf/ for ten minutes, and a failed request falls back to the cached copy when one
 * exists. Model information and search.
 */
import { Config, Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import * as netguard from "../netguard/netguard.ts"
import { warnRefusedWrite, writePrivateChecked } from "../safefile/safefile.ts"
import { license, type Likely, likelyKind, PUBLIC_ENDPOINT } from "./classify.ts"
import { HubError, InvalidRepoError, SHA256_RE, SHA_RE, type Sibling, validRepoId } from "./reference.ts"

const CACHE_TTL_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000
const MAX_BODY = 64 << 20

/** What a Client is built with. */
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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** scheme://host of a URL as written, the way Go compares Scheme+"://"+Host. */
const schemeHost = (u: string): string => {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(u)
  return m === null ? "" : (m[1] ?? "").toLowerCase() + "://" + (m[2] ?? "")
}

const reasonOf = (e: unknown): string => {
  if (e instanceof netguard.UrlError) return e.cause.message
  if (e instanceof Error && e.name === "TimeoutError") return "context deadline exceeded"
  return e instanceof Error ? e.message : String(e)
}

/**
 * Reads at most limit bytes of a response body, the way Go reads io.LimitReader(resp.Body, limit) with
 * io.ReadAll: reading stops at the limit, so memory use has a fixed ceiling, and a read that fails partway
 * (connection reset, timeout) is not an error; the bytes read so far are the body.
 */
export const readLimited = async (r: Response, limit: number): Promise<Uint8Array> => {
  const reader = r.body?.getReader()
  if (reader === undefined) return new Uint8Array(0)
  const chunks: Array<Uint8Array> = []
  let size = 0
  try {
    while (size < limit) {
      const { done, value } = await reader.read()
      if (done) break
      const take = value.length > limit - size ? value.subarray(0, limit - size) : value
      chunks.push(take)
      size += take.length
    }
  } catch {
    // Go ignores io.ReadAll's error and checks the partial body.
  } finally {
    reader.cancel().catch(() => undefined)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

/** The Hub client for one root. */
export class Client {
  constructor(readonly options: ClientOptions) {}

  get root(): string {
    return this.options.root
  }

  /** The Hub API origin: the client's endpoint, else HF_ENDPOINT, else the public Hub. */
  get endpoint(): Effect.Effect<string> {
    const own = this.options.endpoint ?? ""
    if (own !== "") return Effect.succeed(own.endsWith("/") ? own.slice(0, -1) : own)
    return Config.String("HF_ENDPOINT").pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((e) => (e === "" ? PUBLIC_ENDPOINT : e.endsWith("/") ? e.slice(0, -1) : e))
    )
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
      const token = self.options.token ?? ""
      if (token !== "" && schemeHost(u) === endpoint) headers["Authorization"] = "Bearer " + token
      const doFetch = self.options.fetch ?? defaultClient(endpoint)
      const res = yield* Effect.tryPromise({
        try: async (signal) => {
          const r = await doFetch(u, {
            headers,
            signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
          })
          return { status: r.status, body: await readLimited(r, MAX_BODY) }
        },
        catch: (e) => e
      }).pipe(Effect.result)
      if (res._tag === "Failure") {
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

  /** ModelInfo fetches a repository's information (with the scheduler prediction of single-file image repositories). */
  modelInfo(repo: string): Effect.Effect<ModelInfo, HubError | InvalidRepoError> {
    const self = this
    return Effect.gen(function* () {
      if (!validRepoId(repo)) return yield* new InvalidRepoError()
      const endpoint = yield* self.endpoint
      const { body } = yield* self.getJSON(`${endpoint}/api/models/${repo}?blobs=true`, "look up " + repo)
      const info = parseModelInfo(body)
      // The id the Hub answers with is built into entries and addresses, so it has to be a repository id too.
      // It can differ from the one asked for: a renamed repository answers with its new name.
      if (info === undefined || !validRepoId(info.id)) {
        return yield* HubError.of(
          `Hugging Face returned model information for ${repo} that LocalBase does not understand.`
        )
      }
      return { ...info, schedulerPrediction: yield* self.schedulerPrediction(endpoint, info) }
    }).pipe(Effect.withSpan("hub.modelInfo"))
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
    optional: boolean
  ): Effect.Effect<{ readonly hits: Array<Hit>; readonly cached: boolean }, HubError> {
    const self = this
    return Effect.gen(function* () {
      const pairs: Array<[string, string]> = [
        ["sort", "downloads"],
        ["direction", "-1"],
        ["limit", String(limit)]
      ]
      if (filter !== "") pairs.push(["filter", filter])
      if (pipelineTag !== "") pairs.push(["pipeline_tag", pipelineTag])
      if (search !== "") pairs.push(["search", search])
      for (const f of SEARCH_FIELDS) pairs.push(["expand[]", f])
      const endpoint = yield* self.endpoint
      const page = yield* self
        .getJSON(`${endpoint}/api/models?${urlSearchParams(pairs)}`, "search models")
        .pipe(Effect.result)
      if (page._tag === "Failure") {
        if (optional) return { hits: [], cached: true }
        return yield* page.failure
      }
      const hits = parseHits(page.success.body)
      if (hits === undefined) {
        if (optional) return { hits: [], cached: true }
        return yield* HubError.of("Hugging Face returned search results LocalBase does not understand.")
      }
      return { hits, cached: page.success.cached }
    })
  }

  /**
   * Search searches the Hub, most downloaded first: GGUF repositories for language models,
   * recognition repositories for speech, text-to-image ones for images (plus image-to-image and
   * GGUF repositories of a pipeline LocalBase can launch).
   */
  search(
    kindIn: string,
    query: string,
    limitIn: number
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
    return Effect.forEach(queries, (q, i) => this.searchPage(limit, search, q.filter, q.pipeline, i > 0), {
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
        if (pages.length > 1) hits.sort((a, b) => b.downloads - a.downloads)
        if (hits.length > limit) hits = hits.slice(0, limit)
        return { hits, cached: allCached }
      }),
      Effect.withSpan("hub.search")
    )
  }
}

// ---- model information ------------------------------------------------------------------------

/** The Hub's model information (the fields LocalBase reads). Absent strings are "". */
export interface ModelInfo {
  readonly id: string
  readonly sha: string
  readonly pipelineTag: string
  readonly tags: ReadonlyArray<string>
  readonly library: string
  readonly gated: boolean
  /** The card's license: a string or a list of strings, undefined when absent. */
  readonly cardLicense: unknown
  readonly cardData: Readonly<Record<string, unknown>> | undefined
  readonly gguf: { readonly architecture: string; readonly contextLength: number; readonly chatTemplate: string }
  readonly siblings: ReadonlyArray<Sibling>
  /** Set by LocalBase: eps or v, from the diffusers scheduler config ("" when unknown). */
  readonly schedulerPrediction: string
}

/** A whole JSON number at least min within float64's exact integers. */
const isInt = (v: unknown, min: number): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= min && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? v : undefined

/** IsGated: the Hub reports false, "auto" or "manual". */
export const isGated = (v: unknown): boolean => {
  if (v === null || v === undefined) return false
  if (typeof v === "boolean") return v
  if (typeof v === "string") return v !== "false"
  return true
}

const SCHEDULER_CONFIG = "scheduler/scheduler_config.json"

const NOT_UNDERSTOOD = Symbol("not understood")

/** parseModelInfo validates like the TS modelInfoSchema; undefined when LocalBase doesn't understand it. */
export const parseModelInfo = (raw: unknown): ModelInfo | undefined => {
  if (!isObject(raw)) return undefined
  const str = (o: Record<string, unknown>, k: string): string | typeof NOT_UNDERSTOOD => {
    if (!Object.hasOwn(o, k)) return ""
    const v = o[k]
    return typeof v === "string" ? v : NOT_UNDERSTOOD
  }
  const id = raw["id"]
  if (typeof id !== "string" || id === "") return undefined
  const sha = raw["sha"]
  if (typeof sha !== "string" || !SHA_RE.test(sha)) return undefined
  const pipelineTag = str(raw, "pipeline_tag")
  const library = str(raw, "library_name")
  if (pipelineTag === NOT_UNDERSTOOD || library === NOT_UNDERSTOOD) return undefined
  const tags: Array<string> = []
  if (Object.hasOwn(raw, "tags")) {
    const t = raw["tags"]
    if (!Array.isArray(t)) return undefined
    for (const x of t) {
      if (typeof x !== "string") return undefined
      tags.push(x)
    }
  }
  let gated = false
  if (Object.hasOwn(raw, "gated")) {
    const g = raw["gated"]
    if (typeof g !== "boolean" && typeof g !== "string") return undefined
    gated = isGated(g)
  }
  let cardData: Record<string, unknown> | undefined
  let cardLicense: unknown
  if (Object.hasOwn(raw, "cardData")) {
    const cd = raw["cardData"]
    if (!isObject(cd)) return undefined
    cardData = cd
    if (Object.hasOwn(cd, "license")) {
      const l = cd["license"]
      if (Array.isArray(l)) {
        if (!l.every((e) => typeof e === "string")) return undefined
      } else if (typeof l !== "string") return undefined
      cardLicense = l
    }
  }
  const gguf = { architecture: "", contextLength: 0, chatTemplate: "" }
  if (Object.hasOwn(raw, "gguf")) {
    const g = raw["gguf"]
    if (!isObject(g)) return undefined
    if (Object.hasOwn(g, "architecture")) {
      if (typeof g["architecture"] !== "string") return undefined
      gguf.architecture = g["architecture"]
    }
    if (Object.hasOwn(g, "context_length")) {
      const n = isInt(g["context_length"], 1)
      if (n === undefined) return undefined
      gguf.contextLength = n
    }
    if (Object.hasOwn(g, "chat_template")) {
      if (typeof g["chat_template"] !== "string") return undefined
      gguf.chatTemplate = g["chat_template"]
    }
  }
  const siblings: Array<Sibling> = []
  if (Object.hasOwn(raw, "siblings")) {
    const s = raw["siblings"]
    if (!Array.isArray(s)) return undefined
    for (const x of s) {
      if (!isObject(x)) return undefined
      const rfilename = x["rfilename"]
      if (typeof rfilename !== "string" || rfilename === "") return undefined
      if (Object.hasOwn(x, "size") && isInt(x["size"], 0) === undefined) return undefined
      if (Object.hasOwn(x, "lfs")) {
        const l = x["lfs"]
        if (!isObject(l)) return undefined
        const sha256 = l["sha256"]
        const size = isInt(l["size"], 1)
        if (typeof sha256 !== "string" || !SHA256_RE.test(sha256) || size === undefined) return undefined
        siblings.push({ rfilename, lfs: { sha256, size } })
      } else siblings.push({ rfilename })
    }
  }
  return {
    id,
    sha,
    pipelineTag,
    tags,
    library,
    gated,
    cardLicense,
    cardData,
    gguf,
    siblings,
    schedulerPrediction: ""
  }
}

// ---- search -------------------------------------------------------------------------------------

/** One search result, in Go's JSON shape (likes and sha only when known). */
export interface Hit {
  readonly repo: string
  readonly downloads: number
  readonly likes?: number
  readonly license: string | null
  readonly pipelineTag: string | null
  readonly libraryName: string | null
  readonly gated: boolean
  readonly sha?: string
  readonly likely: Likely
}

const strOrNull = (s: string): string | null => (s === "" ? null : s)

const SEARCH_FIELDS = ["downloads", "likes", "pipeline_tag", "tags", "gated", "library_name", "sha"]

/** application/x-www-form-urlencoded as URLSearchParams writes it (spaces as +). */
const formEncode = (s: string): string => {
  let out = ""
  for (const c of new TextEncoder().encode(s)) {
    const ch = String.fromCharCode(c)
    if (/[a-zA-Z0-9*\-._]/.test(ch)) out += ch
    else if (c === 0x20) out += "+"
    else out += "%" + c.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** Pairs encoded like URLSearchParams. */
export const urlSearchParams = (pairs: ReadonlyArray<readonly [string, string]>): string =>
  pairs.map(([k, v]) => formEncode(k) + "=" + formEncode(v)).join("&")

/** The hits of a search page; undefined when LocalBase doesn't understand it. */
export const parseHits = (raw: unknown): Array<Hit> | undefined => {
  if (!Array.isArray(raw)) return raw === null ? [] : undefined
  const hits: Array<Hit> = []
  for (const m of raw) {
    if (!isObject(m)) return undefined
    const id = m["id"]
    if (typeof id !== "string" || id === "") return undefined
    let downloads = 0
    if (Object.hasOwn(m, "downloads")) {
      const d = isInt(m["downloads"], 0)
      if (d === undefined) return undefined
      downloads = d
    }
    let likes: number | undefined
    if (Object.hasOwn(m, "likes")) {
      likes = isInt(m["likes"], 0)
      if (likes === undefined) return undefined
    }
    const str = (k: string): string | undefined => {
      if (!Object.hasOwn(m, k)) return ""
      const v = m[k]
      return typeof v === "string" ? v : undefined
    }
    const pipeline = str("pipeline_tag")
    const library = str("library_name")
    const sha = str("sha")
    if (pipeline === undefined || library === undefined || sha === undefined) return undefined
    const tags: Array<string> = []
    if (Object.hasOwn(m, "tags")) {
      const t = m["tags"]
      if (!Array.isArray(t)) return undefined
      for (const x of t) {
        if (typeof x !== "string") return undefined
        tags.push(x)
      }
    }
    let gated = false
    if (Object.hasOwn(m, "gated")) {
      const g = m["gated"]
      if (typeof g !== "boolean" && typeof g !== "string") return undefined
      gated = isGated(g)
    }
    hits.push({
      repo: id,
      downloads,
      ...(likes !== undefined ? { likes } : {}),
      license: strOrNull(license(tags, undefined)),
      pipelineTag: strOrNull(pipeline),
      libraryName: strOrNull(library),
      gated,
      ...(SHA_RE.test(sha) ? { sha: sha.toLowerCase() } : {}),
      likely: likelyKind(pipeline, tags, id, library)
    })
  }
  return hits
}

/** RepoURL: where a person accepts a gated repository's terms. */
export const repoUrl = (repo: string): string => PUBLIC_ENDPOINT + "/" + repo
