// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Feed annotations: what the project verified about a Hugging Face repository at a pinned revision
 * (status, capability marks, measured memory peaks and multi-file recipes), published in the v2
 * feed. Readers are tolerant: a bad annotation is skipped and counted, a bad field inside a good one
 * is dropped.
 */
import { isIPv6 } from "node:net"
import { type ParsedUrl, parse as splitUrl } from "../obs/url.ts"
import type { Unsupported } from "./spec.ts"
import { isObject } from "../shared/guards.ts"

export const MAX_FEED_ANNOTATIONS = 5_000

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
const REVISION_RE = /^[a-fA-F0-9]{40}$/
const SHA256_ANY_RE = /^[a-fA-F0-9]{64}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** A measured peak at a named launch shape. */
export interface MemoryPeak {
  readonly variant: string
  readonly launchShape: string
  readonly peakBytes: number
  readonly backendAcceleratorBytes: number
  readonly hostBufferBytes: number
  readonly peakRssBytes: number
  readonly systemDeltaBytes?: number
  readonly measuredAt: string
  readonly hardware: string
}

export interface RecipeFile {
  readonly repositoryUrl: string
  readonly revision: string
  readonly path: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly role: string
}

export interface Recipe {
  readonly modelId: string
  readonly files: ReadonlyArray<RecipeFile>
  readonly totalBytes: number
}

/** One published annotation, with invalid optional fields dropped. */
export interface Annotation {
  readonly repo: string
  readonly revision: string
  readonly file: string
  readonly modelId: string
  readonly kind: string
  readonly status: string
  readonly unsupportedCapabilities: ReadonlyArray<Unsupported>
  readonly memoryPeaks: ReadonlyArray<MemoryPeak>
  readonly recipe?: Recipe
}

/** An annotation as json.Marshal writes it (omitempty fields left out). */
export const annotationJson = (a: Annotation): Record<string, unknown> => {
  const out: Record<string, unknown> = { repo: a.repo, revision: a.revision }
  if (a.file !== "") out["file"] = a.file
  if (a.modelId !== "") out["modelId"] = a.modelId
  if (a.kind !== "") out["kind"] = a.kind
  if (a.status !== "") out["status"] = a.status
  if (a.unsupportedCapabilities.length > 0) out["unsupportedCapabilities"] = a.unsupportedCapabilities
  if (a.memoryPeaks.length > 0) out["memoryPeaks"] = a.memoryPeaks
  if (a.recipe !== undefined) out["recipe"] = a.recipe
  return out
}

/** The catalog capability ids. */
export const CAPABILITY_IDS: ReadonlyArray<string> = [
  "text-generation",
  "tool-calling",
  "reasoning",
  "embeddings",
  "decision",
  "code-generation",
  "code-editing",
  "code-retrieval",
  "agentic-coding",
  "long-context",
  "multilingual",
  "translation",
  "speech-to-text",
  "text-to-speech",
  "text-to-image",
  "image-to-image",
  "text-to-video",
  "image-to-video",
  "speech-to-video",
  "mixture-of-experts"
]

/** Each capability's name. */
export const CAPABILITY_LABELS: { readonly [id: string]: string } = {
  "text-generation": "Text generation",
  "tool-calling": "Tool calling",
  reasoning: "Reasoning",
  embeddings: "Embeddings",
  decision: "Decisions",
  "code-generation": "Code generation",
  "code-editing": "Code editing",
  "code-retrieval": "Code retrieval",
  "agentic-coding": "Agentic coding",
  "long-context": "Long context",
  multilingual: "Multilingual",
  translation: "Translation",
  "speech-to-text": "Speech to text",
  "text-to-speech": "Text to speech",
  "text-to-image": "Text to image",
  "image-to-image": "Image editing",
  "text-to-video": "Text to video",
  "image-to-video": "Image to video",
  "speech-to-video": "Speech to video",
  "mixture-of-experts": "Mixture of experts"
}

type JsonObject = { readonly [k: string]: unknown }
const str = (o: JsonObject, k: string): string | undefined => {
  const v = o[k]
  return typeof v === "string" ? v : undefined
}

/** A string whose length (in UTF-16 units, as zod counts) is within bounds. */
const strIn = (o: JsonObject, k: string, min: number, max: number): string | undefined => {
  const s = str(o, k)
  return s !== undefined && s.length >= min && s.length <= max ? s : undefined
}

/** A JSON number zod's int() accepts (a safe integer). */
const safeInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined)

const nonNeg = (o: JsonObject, k: string): number | undefined => {
  const n = safeInt(o[k])
  return n !== undefined && n >= 0 ? n : undefined
}

/** An object whose keys are all in allowed. */
const strict = (o: JsonObject, allowed: ReadonlyArray<string>): boolean =>
  Object.keys(o).every((k) => allowed.includes(k))

const parseUnsupported = (v: unknown): Unsupported | undefined => {
  if (!isObject(v) || !strict(v, ["id", "supported", "source", "verified", "reason"])) return undefined
  const id = str(v, "id") ?? ""
  const reason = strIn(v, "reason", 1, Number.MAX_SAFE_INTEGER)
  if (
    !CAPABILITY_IDS.includes(id) ||
    v["supported"] !== false ||
    str(v, "source") !== "declared" ||
    v["verified"] !== true ||
    reason === undefined
  ) {
    return undefined
  }
  return { id, supported: false, source: "declared", verified: true, reason }
}

const PEAK_KEYS = [
  "variant",
  "launchShape",
  "peakBytes",
  "backendAcceleratorBytes",
  "hostBufferBytes",
  "peakRssBytes",
  "systemDeltaBytes",
  "measuredAt",
  "hardware"
]

const parsePeak = (v: unknown): MemoryPeak | undefined => {
  if (!isObject(v) || !strict(v, PEAK_KEYS)) return undefined
  const variant = strIn(v, "variant", 1, 100)
  const launchShape = strIn(v, "launchShape", 1, 200)
  const peakBytes = nonNeg(v, "peakBytes")
  const backendAcceleratorBytes = nonNeg(v, "backendAcceleratorBytes")
  const hostBufferBytes = nonNeg(v, "hostBufferBytes")
  const peakRssBytes = nonNeg(v, "peakRssBytes")
  const measuredAt = str(v, "measuredAt")
  const hardware = strIn(v, "hardware", 1, 200)
  if (
    variant === undefined ||
    launchShape === undefined ||
    peakBytes === undefined ||
    backendAcceleratorBytes === undefined ||
    hostBufferBytes === undefined ||
    peakRssBytes === undefined ||
    measuredAt === undefined ||
    !DATE_RE.test(measuredAt) ||
    hardware === undefined
  ) {
    return undefined
  }
  let systemDeltaBytes: number | undefined
  if (Object.hasOwn(v, "systemDeltaBytes")) {
    systemDeltaBytes = nonNeg(v, "systemDeltaBytes")
    if (systemDeltaBytes === undefined) return undefined
  }
  return {
    variant,
    launchShape,
    peakBytes,
    backendAcceleratorBytes,
    hostBufferBytes,
    peakRssBytes,
    ...(systemDeltaBytes !== undefined ? { systemDeltaBytes } : {}),
    measuredAt,
    hardware
  }
}

const SPECIAL_SCHEMES = ["http", "https", "ftp", "ws", "wss"]

/**
 * Adds the host rules parseURL leaves out: a `[` only at the start, a bracketed host must be an IPv6
 * address, and an http(s) host may hold only one colon.
 */
export const parseUrl = (raw: string): ParsedUrl | undefined => {
  const u = splitUrl(raw)
  if (u === undefined || u.opaque !== "") return u
  const hash = raw.indexOf("#")
  const noFrag = hash === -1 ? raw : raw.slice(0, hash)
  const slashes = noFrag.indexOf("//")
  // No authority: there is no host to check (a scheme-less `///x` is a path too).
  if (slashes === -1 || (u.host === "" && !u.hasUser)) return u
  const authority = noFrag.slice(slashes + 2).split(/[/?]/)[0] ?? ""
  const host = authority.slice(authority.lastIndexOf("@") + 1)
  const bracket = host.lastIndexOf("[")
  if (bracket > 0) return undefined
  if (bracket === 0) {
    const literal = host.slice(1, host.lastIndexOf("]"))
    let addr: string
    try {
      addr = decodeURIComponent(literal)
    } catch {
      return undefined
    }
    if (!isIPv6(addr)) return undefined
    return u
  }
  const first = host.indexOf(":")
  if ((u.scheme === "http" || u.scheme === "https") && first !== -1 && first !== host.lastIndexOf(":")) return undefined
  return u
}

/** The host without its port and IPv6 brackets. */
export const hostnameOf = (u: ParsedUrl): string => {
  let host = u.host
  const colon = host.lastIndexOf(":")
  if (colon !== -1 && /^:\d*$/.test(host.slice(colon))) host = host.slice(0, colon)
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  return host
}

/**
 * A URL with a scheme; the special schemes need a host. WHATWG's own parser is not used: it accepts
 * `%zz` and escaped ASCII in hosts, refuses ports above 65535 and rewrites hosts like `127.1`.
 */
export const whatwgUrl = (s: string): boolean => {
  const u = parseUrl(s)
  if (u === undefined || u.scheme === "") return false
  if (SPECIAL_SCHEMES.includes(u.scheme)) return u.host !== ""
  return true
}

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

const RECIPE_FILE_KEYS = ["repositoryUrl", "revision", "path", "sizeBytes", "sha256", "role"]

const parseRecipeFile = (item: unknown): RecipeFile | undefined => {
  if (!isObject(item) || !strict(item, RECIPE_FILE_KEYS)) return undefined
  const repositoryUrl = str(item, "repositoryUrl")
  const revision = str(item, "revision")
  const path = strIn(item, "path", 1, 500)
  const sizeBytes = safeInt(item["sizeBytes"])
  const sha256 = str(item, "sha256")
  const role = str(item, "role")
  if (
    repositoryUrl === undefined ||
    !whatwgUrl(repositoryUrl) ||
    revision === undefined ||
    !REVISION_RE.test(revision) ||
    path === undefined ||
    sizeBytes === undefined ||
    sizeBytes <= 0 ||
    sha256 === undefined ||
    !SHA256_ANY_RE.test(sha256) ||
    (role !== "primary" && role !== "supplementary")
  ) {
    return undefined
  }
  return { repositoryUrl, revision, path, sizeBytes, sha256, role }
}

const parseRecipe = (v: unknown): Recipe | undefined => {
  if (!isObject(v) || !strict(v, ["modelId", "files", "totalBytes"])) return undefined
  const modelId = strIn(v, "modelId", 1, 200)
  if (modelId === undefined) return undefined
  const items = v["files"]
  if (!Array.isArray(items) || items.length < 1 || items.length > 64) return undefined
  const files: Array<RecipeFile> = []
  for (const item of items) {
    const file = parseRecipeFile(item)
    if (file === undefined) return undefined
    files.push(file)
  }
  const totalBytes = safeInt(v["totalBytes"])
  if (totalBytes === undefined || totalBytes <= 0) return undefined
  return { modelId, files, totalBytes }
}

/** An array of at most 64 (else nothing), keeping the items that validate. */
const validItems = <A>(o: JsonObject, k: string, parse: (v: unknown) => A | undefined): Array<A> => {
  const arr = o[k]
  if (!Array.isArray(arr) || arr.length > 64) return []
  const out: Array<A> = []
  for (const item of arr) {
    const p = parse(item)
    if (p !== undefined) out.push(p)
  }
  return out
}

const ANNOTATION_KINDS = ["llm", "stt", "tts", "image", "video"]

/** A feed's annotations, skipping the ones that do not validate. */
export const parseAnnotations = (
  items: ReadonlyArray<unknown> | undefined
): { readonly annotations: Array<Annotation>; readonly skipped: number } => {
  const annotations: Array<Annotation> = []
  let skipped = 0
  const list = items ?? []
  for (let i = 0; i < list.length; i++) {
    if (i >= MAX_FEED_ANNOTATIONS) {
      skipped += list.length - MAX_FEED_ANNOTATIONS
      break
    }
    const o = list[i]
    const repo = isObject(o) ? str(o, "repo") : undefined
    const revision = isObject(o) ? str(o, "revision") : undefined
    if (
      !isObject(o) ||
      repo === undefined ||
      !REPO_RE.test(repo) ||
      revision === undefined ||
      !REVISION_RE.test(revision)
    ) {
      skipped++
      continue
    }
    const kind = str(o, "kind")
    const status = str(o, "status")
    const recipe = Object.hasOwn(o, "recipe") ? parseRecipe(o["recipe"]) : undefined
    annotations.push({
      repo,
      revision,
      file: strIn(o, "file", 1, 500) ?? "",
      modelId: strIn(o, "modelId", 1, 200) ?? "",
      kind: kind !== undefined && ANNOTATION_KINDS.includes(kind) ? kind : "",
      status: status === "qualified" || status === "verified" ? status : "",
      unsupportedCapabilities: validItems(o, "unsupportedCapabilities", parseUnsupported),
      memoryPeaks: validItems(o, "memoryPeaks", parsePeak),
      ...(recipe !== undefined ? { recipe } : {})
    })
  }
  return { annotations, skipped }
}

/** `org/name` for a Hugging Face model URL, "" otherwise. */
export const huggingFaceRepoOf = (raw: string): string => {
  const u = parseUrl(raw)
  if (u === undefined || hostnameOf(u).toLowerCase() !== "huggingface.co") return ""
  if (u.scheme !== "https" && u.scheme !== "http") return ""
  const segments = u.path.split("/").filter((p) => p !== "")
  if (segments.length < 2) return ""
  const repo = `${segments[0]}/${segments[1]}`
  return REPO_RE.test(repo) ? repo : ""
}

// ---- what the API and UI show

export interface SummaryMark {
  readonly id: string
  readonly label: string
  readonly reason: string
  readonly applied: boolean
}

export interface RecipeSummary {
  readonly modelId: string
  readonly fileCount: number
  readonly totalBytes: number
  readonly files: ReadonlyArray<{ readonly path: string; readonly sizeBytes: number }>
}

/** What the API and UI show about an annotation. */
export interface AnnotationSummary {
  readonly repo: string
  readonly revision: string
  readonly file: string | null
  readonly modelId: string | null
  readonly status: string | null
  readonly revisionMatch: boolean
  readonly unsupportedCapabilities: ReadonlyArray<SummaryMark>
  readonly memoryPeaks: ReadonlyArray<MemoryPeak>
  readonly recipe: RecipeSummary | null
}

const optional = (s: string): string | null => (s === "" ? null : s)

/** What the API and UI show about one annotation. */
export const summarizeAnnotation = (
  a: Annotation,
  exact: boolean,
  applied: ReadonlySet<string>
): AnnotationSummary => ({
  repo: a.repo,
  revision: a.revision,
  file: optional(a.file),
  modelId: optional(a.modelId),
  status: optional(a.status),
  revisionMatch: exact,
  unsupportedCapabilities: a.unsupportedCapabilities.map((m) => ({
    id: m.id,
    label: CAPABILITY_LABELS[m.id] ?? m.id,
    reason: m.reason,
    applied: applied.has(m.id)
  })),
  memoryPeaks: a.memoryPeaks,
  recipe:
    a.recipe === undefined
      ? null
      : {
          modelId: a.recipe.modelId,
          fileCount: a.recipe.files.length,
          totalBytes: a.recipe.totalBytes,
          files: a.recipe.files.map((f) => ({ path: f.path, sizeBytes: f.sizeBytes }))
        }
})
