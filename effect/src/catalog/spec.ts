// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One catalog model (internal/catalog: Spec and its runtime profiles), decoded strictly.
 *
 * Go decodes a spec with encoding/json and DisallowUnknownFields into structs. This module
 * reproduces that from a field table: the same accepted shapes, Go's zero values for what is
 * missing, the first error in document order with Go's own text, and json.Marshal's output
 * ({@link marshalSpec}: field order, omitempty, HTML escaping).
 */
import { Data, Result } from "effect"
import { marshal, marshalSorted } from "../obs/json.ts"
import { goQuote } from "../termsafe/termsafe.ts"

// ---- the shapes

export interface Artifact {
  readonly sourcePath: string
  readonly filename: string
  readonly expectedSizeBytes: number
  readonly sha256: string
  /** primary | supplementary */
  readonly role: string
  /** The artifact's own `{repositoryUrl, revision}`, kept as given (Go json.RawMessage). */
  readonly source?: unknown
}

export interface LLMRuntime {
  /** embedding-only | decision-only */
  readonly capability: string
  readonly pooling: string
  readonly dimensions?: unknown
}

/** The catalog's two input forms, "id" or {"id","source"}, read as one. */
export interface Capability {
  readonly id: string
  readonly source: string
}

export interface Unsupported {
  readonly id: string
  readonly supported: boolean
  readonly source: string
  readonly verified: boolean
  readonly reason: string
}

export interface ReferenceVoice {
  readonly name: string
  readonly artifactFilename: string
  readonly license: string
  readonly provenanceUrl: string
}

export interface KokoroFiles {
  readonly model: string
  readonly config: string
  readonly tokenizer: string
  readonly tokenizerConfig: string
}

export interface TTSRuntime {
  /** llama-tts | kokoro-onnx */
  readonly kind: string
  readonly projectorArtifactFilename: string
  readonly referenceVoices: ReadonlyArray<ReferenceVoice>
  readonly artifacts?: KokoroFiles
  readonly voices: ReadonlyArray<{ readonly name: string }>
  readonly defaultVoice: string
}

export interface Generation {
  readonly sampler: string
  readonly scheduler: string
  readonly steps: number
  readonly cfgScale: number
  readonly flowShift: number
  readonly seed?: number
}

export interface ImageRuntime {
  /** diffusion-qwen3 | diffusion-flux1 | checkpoint */
  readonly kind: string
  readonly artifacts: {
    readonly diffusionModel: string
    readonly vae: string
    readonly textEncoder: string
    readonly clipL: string
    readonly t5xxl: string
  }
  readonly generation: Generation
}

export interface ImageLora {
  readonly artifactFilename: string
  readonly defaultStrength: number
  readonly trigger: string
}

export interface ImageLaunchOptions {
  readonly diffusionFlashAttention: boolean
  readonly prediction: string
  readonly lora?: ImageLora
}

export interface VideoTarget {
  readonly platform: string
  readonly architecture: string
  readonly accelerator: string
}

export interface VideoRuntime {
  /** t2v | ti2v | s2v */
  readonly mode: string
  readonly qualification: {
    readonly maxWidth: number
    readonly maxHeight: number
    readonly maxFrames: number
    readonly fps: number
    readonly jobDeadlineMs: number
    readonly generation: Generation
    readonly launchOptions: {
      readonly cpuOffload: boolean
      readonly diffusionFlashAttention: boolean
      readonly vaeConvDirect: boolean
    }
  }
  readonly supportedTargets: ReadonlyArray<VideoTarget>
  readonly artifacts: {
    readonly diffusionModel: string
    readonly textEncoder: string
    /** kind: vae | tae */
    readonly decoder: { readonly kind: string; readonly artifactFilename: string }
    readonly audioEncoder: string
  }
}

/** Where an entry came from: Go's Trust/Origin/Tier/LayerPath/PatchedFields (not part of the JSON). */
export interface Provenance {
  /** qualified (built-in), community (remote feed), user (new user entry) or modified (a patch changed how it launches). */
  readonly trust: string
  /** The tier the entry came from: built-in | remote | user. */
  readonly origin: string
  /** The highest tier that contributed. */
  readonly tier: string
  /** That tier's file, or its feed position. */
  readonly layerPath: string
  /** The top-level fields a higher tier changed, in schema order. */
  readonly patchedFields: ReadonlyArray<string>
}

/** One catalog model. Missing fields hold Go's zero values ("" , 0, false, []). */
export interface SpecFields {
  readonly modelId: string
  readonly qualificationState: string
  readonly kind: string
  readonly provider: string
  readonly displayName: string
  readonly family: string
  readonly version: string
  readonly size: string
  readonly quant: string
  readonly codingScore?: number
  readonly storageGb: number
  readonly source: string
  readonly repositoryRevision: string
  readonly artifacts: ReadonlyArray<Artifact>
  readonly llmRuntime?: LLMRuntime
  readonly ttsRuntime?: TTSRuntime
  readonly imageRuntime?: ImageRuntime
  readonly imageLaunchOptions?: ImageLaunchOptions
  readonly videoRuntime?: VideoRuntime
  readonly videoCatalogOnly: boolean
  readonly inputModalities: ReadonlyArray<string>
  readonly outputModalities: ReadonlyArray<string>
  readonly contextWindowTokens?: number
  readonly capabilities: ReadonlyArray<Capability>
  readonly unsupportedCapabilities: ReadonlyArray<Unsupported>
  readonly outputFormat: string
  readonly experimentalRuntime: boolean
  readonly diffusionWeightsOnly: boolean
  readonly commercialStatus: string
  readonly catch: string
  readonly notes: string
}

export interface Spec extends SpecFields, Provenance {}

// ---- the field table

type T =
  | { readonly k: "string" | "bool" | "float" | "raw" | "capability" }
  | { readonly k: "int"; readonly go: "int" | "int64" }
  | { readonly k: "struct"; readonly name: string; readonly go: string; readonly fields: ReadonlyArray<F> }
  | { readonly k: "slice"; readonly elem: T }
  | { readonly k: "ptr"; readonly elem: T }

interface F {
  readonly name: string
  readonly type: T
  readonly omitempty?: boolean
}

const STRING: T = { k: "string" }
const BOOL: T = { k: "bool" }
const FLOAT: T = { k: "float" }
const RAW: T = { k: "raw" }
const INT: T = { k: "int", go: "int" }
const INT64: T = { k: "int", go: "int64" }
const slice = (elem: T): T => ({ k: "slice", elem })
const ptr = (elem: T): T => ({ k: "ptr", elem })
type StructT = Extract<T, { readonly k: "struct" }>
const struct = (name: string, go: string, fields: ReadonlyArray<F>): StructT => ({ k: "struct", name, go, fields })
const f = (name: string, type: T, omitempty = false): F => ({ name, type, omitempty })
const ANON = "struct {...}"

const UNSUPPORTED = struct("Unsupported", "catalog.Unsupported", [
  f("id", STRING),
  f("supported", BOOL),
  f("source", STRING),
  f("verified", BOOL),
  f("reason", STRING)
])

const GENERATION = struct("Generation", "catalog.Generation", [
  f("sampler", STRING),
  f("scheduler", STRING, true),
  f("steps", INT),
  f("cfgScale", FLOAT),
  f("flowShift", FLOAT, true),
  f("seed", ptr(INT64), true)
])

const SPEC_FIELDS: ReadonlyArray<F> = [
  f("modelId", STRING),
  f("qualificationState", STRING, true),
  f("kind", STRING),
  f("provider", STRING),
  f("displayName", STRING, true),
  f("family", STRING),
  f("version", STRING),
  f("size", STRING),
  f("quant", STRING),
  f("codingScore", ptr(FLOAT), true),
  f("storageGb", FLOAT),
  f("source", STRING),
  f("repositoryRevision", STRING),
  f(
    "artifacts",
    slice(
      struct("Artifact", "catalog.Artifact", [
        f("sourcePath", STRING),
        f("filename", STRING),
        f("expectedSizeBytes", INT64, true),
        f("sha256", STRING, true),
        f("role", STRING),
        f("source", RAW, true)
      ])
    )
  ),
  f(
    "llmRuntime",
    ptr(
      struct("LLMRuntime", "catalog.LLMRuntime", [
        f("capability", STRING),
        f("pooling", STRING, true),
        f("dimensions", RAW, true)
      ])
    ),
    true
  ),
  f(
    "ttsRuntime",
    ptr(
      struct("TTSRuntime", "catalog.TTSRuntime", [
        f("kind", STRING),
        f("projectorArtifactFilename", STRING, true),
        f(
          "referenceVoices",
          slice(
            struct("ReferenceVoice", "catalog.ReferenceVoice", [
              f("name", STRING),
              f("artifactFilename", STRING),
              f("license", STRING),
              f("provenanceUrl", STRING)
            ])
          ),
          true
        ),
        f(
          "artifacts",
          ptr(
            struct("KokoroFiles", "catalog.KokoroFiles", [
              f("model", STRING),
              f("config", STRING),
              f("tokenizer", STRING),
              f("tokenizerConfig", STRING)
            ])
          ),
          true
        ),
        f("voices", slice(struct("", ANON, [f("name", STRING)])), true),
        f("defaultVoice", STRING, true)
      ])
    ),
    true
  ),
  f(
    "imageRuntime",
    ptr(
      struct("ImageRuntime", "catalog.ImageRuntime", [
        f("kind", STRING),
        f(
          "artifacts",
          struct("", ANON, [
            f("diffusionModel", STRING),
            f("vae", STRING, true),
            f("textEncoder", STRING, true),
            f("clipL", STRING, true),
            f("t5xxl", STRING, true)
          ])
        ),
        f("generation", GENERATION)
      ])
    ),
    true
  ),
  f(
    "imageLaunchOptions",
    ptr(
      struct("ImageLaunchOptions", "catalog.ImageLaunchOptions", [
        f("diffusionFlashAttention", BOOL),
        f("prediction", STRING, true),
        f(
          "lora",
          ptr(
            struct("ImageLora", "catalog.ImageLora", [
              f("artifactFilename", STRING),
              f("defaultStrength", FLOAT),
              f("trigger", STRING, true)
            ])
          ),
          true
        )
      ])
    ),
    true
  ),
  f(
    "videoRuntime",
    ptr(
      struct("VideoRuntime", "catalog.VideoRuntime", [
        f("mode", STRING),
        f(
          "qualification",
          struct("", ANON, [
            f("maxWidth", INT),
            f("maxHeight", INT),
            f("maxFrames", INT),
            f("fps", INT),
            f("jobDeadlineMs", INT),
            f("generation", GENERATION),
            f(
              "launchOptions",
              struct("", ANON, [f("cpuOffload", BOOL), f("diffusionFlashAttention", BOOL), f("vaeConvDirect", BOOL)])
            )
          ])
        ),
        f(
          "supportedTargets",
          slice(struct("", ANON, [f("platform", STRING), f("architecture", STRING), f("accelerator", STRING)]))
        ),
        f(
          "artifacts",
          struct("", ANON, [
            f("diffusionModel", STRING),
            f("textEncoder", STRING),
            f("decoder", struct("", ANON, [f("kind", STRING), f("artifactFilename", STRING)])),
            f("audioEncoder", STRING, true)
          ])
        )
      ])
    ),
    true
  ),
  f("videoCatalogOnly", BOOL, true),
  f("inputModalities", slice(STRING)),
  f("outputModalities", slice(STRING)),
  f("contextWindowTokens", ptr(INT), true),
  f("capabilities", slice({ k: "capability" })),
  f("unsupportedCapabilities", slice(UNSUPPORTED), true),
  f("outputFormat", STRING, true),
  f("experimentalRuntime", BOOL, true),
  f("diffusionWeightsOnly", BOOL, true),
  f("commercialStatus", STRING),
  f("catch", STRING),
  f("notes", STRING)
]

const SPEC = struct("Spec", "catalog.Spec", SPEC_FIELDS)

/** The top-level fields a catalog entry may set, in schema order (TS SPEC_KEYS). */
export const SPEC_KEY_ORDER: ReadonlyArray<string> = SPEC_FIELDS.map((x) => x.name)
export const SPEC_KEYS: ReadonlySet<string> = new Set(SPEC_KEY_ORDER)

/** Fields that change how a model launches: a user patch to one makes a qualified entry "modified". */
export const LAUNCH_SHAPED: ReadonlySet<string> = new Set([
  "kind",
  "source",
  "repositoryRevision",
  "artifacts",
  "llmRuntime",
  "ttsRuntime",
  "imageRuntime",
  "imageLaunchOptions",
  "videoRuntime",
  "contextWindowTokens"
])

// ---- decoding

/** A decoding failure, with encoding/json's text. */
export interface TypeErrorDetail {
  readonly field: string
  /** The received kind as Go names it: string, number, number 1.5, bool, array, object. */
  readonly value: string
  /** The expected kind: string, boolean, number, array, object. */
  readonly expected: string
}

export class SpecDecodeError extends Data.TaggedError("SpecDecodeError")<{
  readonly message: string
  /** Set for a field of the wrong JSON type (Go's *json.UnmarshalTypeError). */
  readonly typeError: TypeErrorDetail | undefined
}> {
  static make(message: string, typeError?: TypeErrorDetail): SpecDecodeError {
    return new SpecDecodeError({ message, typeError })
  }
}

type JsonObject = { readonly [k: string]: unknown }
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

const jsonKind = (v: unknown): string =>
  v === null
    ? "null"
    : Array.isArray(v)
      ? "array"
      : typeof v === "object"
        ? "object"
        : typeof v === "boolean"
          ? "bool"
          : typeof v === "number"
            ? "number"
            : "string"

const goTypeName = (t: T): string => {
  switch (t.k) {
    case "string":
      return "string"
    case "bool":
      return "bool"
    case "float":
      return "float64"
    case "int":
      return t.go
    case "raw":
      return "json.RawMessage"
    case "capability":
      return "catalog.plain"
    case "struct":
      return t.go
    case "slice":
      return "[]" + goTypeName(t.elem)
    case "ptr":
      return goTypeName(t.elem)
  }
}

const expectedKind = (t: T): string => {
  switch (t.k) {
    case "string":
      return "string"
    case "bool":
      return "boolean"
    case "float":
    case "int":
      return "number"
    case "slice":
      return "array"
    case "ptr":
      return expectedKind(t.elem)
    default:
      return "object"
  }
}

interface Ctx {
  struct: string
  /** The struct an outer decoder reports instead (Go's addErrorContext around a custom unmarshaler). */
  outer?: string
  fields: Array<string>
  error: SpecDecodeError | undefined
}

const typeError = (ctx: Ctx, t: T, value: string) => {
  if (ctx.error !== undefined) return
  const field = ctx.fields.join(".")
  const where = ctx.fields.length > 0 ? `Go struct field ${ctx.outer ?? ctx.struct}.${field}` : "Go value"
  ctx.error = SpecDecodeError.make(`json: cannot unmarshal ${value} into ${where} of type ${goTypeName(t)}`, {
    field,
    value,
    expected: expectedKind(t)
  })
}

const fail = (ctx: Ctx, message: string) => {
  if (ctx.error === undefined) ctx.error = SpecDecodeError.make(message)
}

const zero = (t: T): unknown => {
  switch (t.k) {
    case "string":
      return ""
    case "bool":
      return false
    case "float":
    case "int":
      return 0
    case "slice":
      return []
    case "struct":
      return zeroStruct(t.fields)
    default:
      return undefined
  }
}

const zeroStruct = (fields: ReadonlyArray<F>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const x of fields) {
    const z = zero(x.type)
    if (z !== undefined) out[x.name] = z
  }
  return out
}

const INT64_LIMIT = 2 ** 63

/** Decodes v into t on top of current (Go keeps a field it cannot set). */
const decode = (t: T, v: unknown, current: unknown, ctx: Ctx): unknown => {
  switch (t.k) {
    case "raw":
      return v
    case "ptr":
      if (v === null) return undefined
      return decode(t.elem, v, current === undefined ? zero(t.elem) : current, ctx)
    case "capability":
      return decodeCapability(v, ctx)
  }
  if (v === null) return current
  switch (t.k) {
    case "string":
      if (typeof v === "string") return v
      break
    case "bool":
      if (typeof v === "boolean") return v
      break
    case "float":
      if (typeof v === "number") return v
      break
    case "int":
      if (typeof v === "number") {
        if (Number.isInteger(v) && Math.abs(v) < INT64_LIMIT) return v
        typeError(ctx, t, `number ${String(v)}`)
        return current
      }
      break
    case "slice":
      if (Array.isArray(v)) return v.map((item) => decode(t.elem, item, zero(t.elem), ctx))
      break
    case "struct":
      if (isObject(v)) return decodeStruct(t, v, current, ctx)
      break
  }
  typeError(ctx, t, jsonKind(v))
  return current
}

const fold = (s: string) => s.toLowerCase()

const decodeStruct = (
  t: StructT,
  v: JsonObject,
  current: unknown,
  ctx: Ctx,
  keys: ReadonlyArray<string> = Object.keys(v)
): Record<string, unknown> => {
  const out: Record<string, unknown> = isObject(current) ? { ...current } : zeroStruct(t.fields)
  for (const key of keys) {
    const field = t.fields.find((x) => x.name === key) ?? t.fields.find((x) => fold(x.name) === fold(key))
    if (field === undefined) {
      fail(ctx, `json: unknown field ${goQuote(key)}`)
      continue
    }
    const saved = ctx.struct
    ctx.struct = t.name
    ctx.fields.push(field.name)
    const value = decode(field.type, v[key], out[field.name], ctx)
    ctx.fields.pop()
    ctx.struct = saved
    if (value === undefined) delete out[field.name]
    else out[field.name] = value
  }
  return out
}

const CAPABILITY = struct("plain", "catalog.plain", [f("id", STRING), f("source", STRING)])

/** Capability.UnmarshalJSON: a string (or null) is a declared id, else a strict {id, source}. */
const decodeCapability = (v: unknown, ctx: Ctx): Capability => {
  if (typeof v === "string") return { id: v, source: "declared" }
  if (v === null) return { id: "", source: "declared" }
  if (!isObject(v)) {
    typeError(ctx, CAPABILITY, jsonKind(v))
    return { id: "", source: "" }
  }
  // Its own decoder: its errors carry the outer field path, as addErrorContext gives them.
  const inner: Ctx = { struct: ctx.struct, outer: ctx.struct, fields: [...ctx.fields], error: undefined }
  const out = decodeStruct(CAPABILITY, v, undefined, inner)
  if (inner.error !== undefined && ctx.error === undefined) ctx.error = inner.error
  return { id: String(out["id"] ?? ""), source: String(out["source"] ?? "") }
}

/** Go's string compare (bytes), for the sorted keys json.Marshal gives a map. */
const compareBytes = (a: string, b: string): number => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return Buffer.compare(x, y)
}

const isUnsafeFilename = (name: string) =>
  name === "" || name.includes("/") || name.includes("\\") || name === "." || name === ".."

const KINDS = new Set(["llm", "stt", "tts", "image", "video"])

/** Spec.validate: the checks a decoded spec must pass. qualificationState defaults to "qualified". */
const validate = (s: Record<string, unknown> & SpecFields): string | undefined => {
  if (s.modelId === "") return "modelId is required"
  if (!KINDS.has(s.kind)) return `kind ${goQuote(s.kind)} is invalid`
  if (s.artifacts.length === 0) return "artifacts must not be empty"
  if (s.inputModalities.length === 0 || s.outputModalities.length === 0) return "modalities must not be empty"
  let primaries = 0
  const names = new Set<string>()
  for (const a of s.artifacts) {
    if (isUnsafeFilename(a.filename)) return `artifact filename ${goQuote(a.filename)} is unsafe`
    if (names.has(a.filename)) return "artifact filenames must be unique"
    names.add(a.filename)
    if (a.role === "primary") primaries++
  }
  if (primaries !== 1) return "exactly one primary artifact is required"
  if (s.qualificationState === "") (s as Record<string, unknown>)["qualificationState"] = "qualified" // the decoded record, still being built
  return undefined
}

const NO_PROVENANCE: Provenance = { trust: "", origin: "", tier: "", layerPath: "", patchedFields: [] }

/**
 * decodeStrict: an entry's top-level fields (a JSON object) as a validated spec. Like Go, the
 * object is first re-encoded as a map, so its top-level keys are read in sorted order and the
 * first error is the first in that order.
 */
export const decodeStrict = (raw: JsonObject): Result.Result<Spec, SpecDecodeError> => {
  const ctx: Ctx = { struct: "Spec", fields: [], error: undefined }
  const keys = Object.keys(raw).sort(compareBytes)
  const out = decodeStruct(SPEC, raw, undefined, ctx, keys)
  if (ctx.error !== undefined) return Result.fail(ctx.error)
  const s = Object.assign(out, NO_PROVENANCE) as Record<string, unknown> & Spec // filled from the field table
  const problem = validate(s)
  if (problem !== undefined) return Result.fail(SpecDecodeError.make(problem))
  return Result.succeed(s)
}

/** DecodeSpec: an entry's JSON text, validated like a built-in one. */
export const decodeSpec = (text: string): Result.Result<Spec, SpecDecodeError> => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch (e) {
    return Result.fail(SpecDecodeError.make(e instanceof Error ? e.message : String(e)))
  }
  if (!isObject(v)) {
    return Result.fail(
      SpecDecodeError.make(`json: cannot unmarshal ${jsonKind(v)} into Go value of type map[string]json.RawMessage`)
    )
  }
  return decodeStrict(v)
}

/** describeDecodeError: a decoding failure worded as TS words a zod issue for a field of the wrong type. */
export const describeDecodeError = (e: SpecDecodeError): string => {
  if (e.typeError === undefined) return e.message
  const received = e.typeError.value === "bool" ? "boolean" : e.typeError.value
  return `${e.typeError.field}: Invalid input: expected ${e.typeError.expected}, received ${received}`
}

// ---- encoding

const isEmpty = (t: T, v: unknown): boolean => {
  if (v === undefined) return true
  switch (t.k) {
    case "string":
      return v === ""
    case "bool":
      return v === false
    case "float":
    case "int":
      return v === 0
    case "slice":
      return Array.isArray(v) && v.length === 0
    default:
      return false
  }
}

const encode = (t: T, v: unknown): unknown => {
  switch (t.k) {
    case "ptr":
      return v === undefined ? null : encode(t.elem, v)
    case "slice":
      return Array.isArray(v) ? v.map((x) => encode(t.elem, x)) : null
    case "capability":
      return isObject(v) ? { id: v["id"], source: v["source"] } : null
    case "struct": {
      const o = isObject(v) ? v : {}
      const out: Record<string, unknown> = {}
      for (const x of t.fields) {
        const fv = o[x.name]
        if (x.omitempty === true && isEmpty(x.type, fv)) continue
        out[x.name] = fv === undefined ? encode(x.type, zero(x.type)) : encode(x.type, fv)
      }
      return out
    }
    case "raw":
      return v === undefined ? null : v
    default:
      return v
  }
}

/** A spec's JSON fields as Go's json.Marshal writes them: an ordered plain object. */
export const specJson = (s: SpecFields): Record<string, unknown> => {
  const out = encode(SPEC, s)
  return isObject(out) ? { ...out } : {}
}

/** json.Marshal(spec): field order, omitempty and HTML escaping as Go writes them. */
export const marshalSpec = (s: SpecFields): string => marshal(specJson(s))

// ---- what a spec says about itself

/** The name shown: displayName, else family. */
export const name = (s: SpecFields): string => (s.displayName !== "" ? s.displayName : s.family)

/** The primary artifact (the first one when none says so). */
export const primary = (s: SpecFields): Artifact | undefined =>
  s.artifacts.find((a) => a.role === "primary") ?? s.artifacts[0]

export const totalArtifactBytes = (s: SpecFields): number => s.artifacts.reduce((n, a) => n + a.expectedSizeBytes, 0)

export const isDecision = (s: SpecFields): boolean => s.llmRuntime?.capability === "decision-only"
export const isEmbedding = (s: SpecFields): boolean => s.llmRuntime?.capability === "embedding-only"

export const hasCapability = (s: SpecFields, id: string): boolean => s.capabilities.some((c) => c.id === id)

/** The checked-in memory measurements apply. */
export const qualified = (s: Provenance): boolean => s.trust === "qualified"

/** A user file added or patched the entry. */
export const userControlled = (s: Provenance): boolean =>
  s.tier === "user" || s.origin === "user" || s.trust === "user" || s.trust === "modified"

/** The expected size of the named artifact (0 if unknown). */
export const artifactSize = (s: SpecFields, filename: string): number =>
  s.artifacts.find((a) => a.filename === filename)?.expectedSizeBytes ?? 0

/** An LLM's vision/audio projector artifact, if it ships one. */
export const projector = (s: SpecFields): Artifact | undefined =>
  s.kind !== "llm"
    ? undefined
    : s.artifacts.find((a) => a.role === "supplementary" && a.filename.toLowerCase().includes("mmproj"))

/**
 * An artifact's own repository and revision, where it names them. Go unmarshals the source into
 * `struct{ RepositoryURL, Revision string }`: keys match case-insensitively (the last one wins), a
 * null leaves a field empty, and a value of another type (or a source that is not an object) makes
 * the whole source unusable, so neither field counts.
 */
export const artifactSource = (a: Artifact): { readonly repositoryUrl: string; readonly revision: string } => {
  const none = { repositoryUrl: "", revision: "" }
  const src = a.source
  if (!isObject(src)) return none
  let repositoryUrl = ""
  let revision = ""
  let bad = false
  for (const [k, v] of Object.entries(src)) {
    const field = fold(k) === "repositoryurl" ? "repositoryUrl" : fold(k) === "revision" ? "revision" : undefined
    if (field === undefined || v === null) continue
    if (typeof v !== "string") {
      bad = true
      continue
    }
    if (field === "repositoryUrl") repositoryUrl = v
    else revision = v
  }
  return bad ? none : { repositoryUrl, revision }
}

// ---- video

// Only the FastWan text/image workflow uses unmodified upstream sd-server on Windows.
// An explicit CUDA backend selection and the experimental opt-in are both required.
export const windowsVideoPreview = (s: SpecFields) =>
  process.platform === "win32" &&
  process.arch === "x64" &&
  s.modelId === "fastwan2.2-ti2v-5b-q6_k" &&
  s.videoRuntime?.mode === "ti2v" &&
  videoRunsOn(s, ["linux/x64/nvidia"])

/** The hosts LocalBase can run video on today. Adding one means VIDEO_HOST_REFUSAL has to change too. */
export const supportedVideoTargets = (): Array<string> => ["darwin/arm64/apple-unified"]

/** For a host that isn't a supported one. */
export const VIDEO_HOST_REFUSAL = "Video generation runs only on Apple Silicon Macs today."
/** For a model with no target on any supported host. */
export const VIDEO_MODEL_REFUSAL =
  "This video model can't run on any computer LocalBase supports today. Choose another video model."

/** Whether a video model has a target among these. */
export const videoRunsOn = (s: SpecFields, targets: ReadonlyArray<string>): boolean =>
  s.videoRuntime?.supportedTargets.some((t) => targets.includes(`${t.platform}/${t.architecture}/${t.accelerator}`)) ??
  false

/** Whether a video model has a target LocalBase supports on any host. */
export const videoRunsAnywhere = (s: SpecFields): boolean => videoRunsOn(s, supportedVideoTargets())

export const videoRefusalOn = (s: SpecFields, targets: ReadonlyArray<string>): string =>
  videoRunsOn(s, targets) ? VIDEO_HOST_REFUSAL : VIDEO_MODEL_REFUSAL

/** Why a video model can't run on a host without a matching target. */
export const videoRefusal = (s: SpecFields): string => videoRefusalOn(s, supportedVideoTargets())

/** One top-level field of {@link specJson} in canonical form (keys sorted), "" when Go omits it. */
export const marshalSpecField = (s: SpecFields, k: string): string => {
  const j = specJson(s)
  return Object.hasOwn(j, k) ? marshalSorted(j[k]) : ""
}
