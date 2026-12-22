// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Logical models: one identity with one or more
 * executable variants, each a set of artifacts plus facts about them. Every fact names where it
 * came from; a fact nobody established stays unknown. Records here describe models only: which
 * backend runs a model is decided per device by the backends.
 */
import { Result, Schema } from "effect"
import { isObject } from "../shared/guards.ts"
import { marshal, marshalIndent } from "../shared/json.ts"
import {
  flag,
  jsonReader,
  orEmpty,
  sparse,
  sparseText,
  sparseTexts,
  text,
  texts,
  valueReader,
  whole
} from "../shared/schema.ts"
import { quoted } from "../termsafe/termsafe.ts"

// ---- facts --------------------------------------------------------------------------------------

/** Fact sources, strongest last. */
export const SOURCE_PINNED = "pinned-metadata" // a pinned upstream record (catalog entry, HF API at a commit)
export const SOURCE_DECLARED = "declared" // stated by the model's author or the person importing it
export const SOURCE_INSPECT = "inspected" // read from the artifact's own header
export const SOURCE_VERIFIED = "verified-runtime" // reported by a backend that loaded it

const SOURCE_RANK: Readonly<Record<string, number>> = {
  [SOURCE_PINNED]: 1,
  [SOURCE_DECLARED]: 1,
  [SOURCE_INSPECT]: 2,
  [SOURCE_VERIFIED]: 3
}
const rank = (source: string): number => SOURCE_RANK[source] ?? 0

/** A value with its evidence. The zero Fact is unknown. */
export interface Fact<T extends string | number> {
  readonly value: T
  readonly source: string
  /** A disagreeing value from another source; the fact is then unknown. */
  readonly conflict: string
}

export type StringFact = Fact<string>
export type IntFact = Fact<number>

/** The unknown string fact. */
export const unknownString: StringFact = { value: "", source: "", conflict: "" }
/** The unknown int fact. */
export const unknownInt: IntFact = { value: 0, source: "", conflict: "" }

/** Whether the fact has a value. */
export const known = <T extends string | number>(f: Fact<T>): boolean => f.source !== "" && f.conflict === ""

/** A known fact. */
export function of(value: string, source: string): StringFact
export function of(value: number, source: string): IntFact
export function of(value: string | number, source: string): StringFact | IntFact {
  return typeof value === "string" ? { value, source, conflict: "" } : { value, source, conflict: "" }
}

/**
 * Combines evidence: equal values keep the stronger source; different values from the same
 * strength make the fact unknown (both recorded); a stronger source (inspection or runtime evidence
 * about the actual file) replaces a weaker one.
 */
export const merge = <T extends string | number>(a: Fact<T>, b: Fact<T>): Fact<T> => {
  if (b.source === "") return a
  if (a.source === "") return b
  if (a.value === b.value) return rank(b.source) > rank(a.source) ? b : a
  if (rank(b.source) > rank(a.source)) return b // the file itself says something else than the record: the file wins
  return {
    value: (typeof a.value === "number" ? 0 : "") as T,
    source: a.source,
    conflict: `${a.value} (${a.source}) vs ${b.value} (${b.source})`
  }
}

// ---- records ------------------------------------------------------------------------------------

/** Artifact roles. */
export const ROLE_WEIGHTS = "weights"
export const ROLE_PROJECTOR = "projector" // vision/audio encoder for a chat model
export const ROLE_TOKENIZER = "tokenizer"
export const ROLE_CONFIG = "config"
export const ROLE_VAE = "vae"
export const ROLE_TEXT_ENCODER = "text-encoder"
export const ROLE_VOICE = "voice"
export const ROLE_COMPANION = "companion" // other required data file

/** Hash trust: how much a sha256 says. */
export const HASH_AUTHORITATIVE = "authoritative" // from the publisher's pinned record (catalog, HF LFS pointer)
export const HASH_USER = "user" // typed by the person importing; identity against their value
export const HASH_OBSERVED = "observed" // computed after download; identity only, not publisher verification

const StringFactSchema = Schema.Struct({ value: text, source: text, conflict: sparseText })
const IntFactSchema = Schema.Struct({ value: whole, source: text, conflict: sparseText })

const SourceSchema = Schema.Struct({
  /** huggingface | url | local */
  kind: text,
  repo: sparseText,
  /** HF: immutable commit */
  revision: sparseText,
  /** HF file path, local path */
  path: sparseText,
  /** direct URL; never contains credentials */
  url: sparseText,
  authProfile: sparseText
})
/** Where an artifact is acquired. */
export type Source = typeof SourceSchema.Type

const ArtifactSchema = Schema.Struct({
  filename: text,
  role: text,
  required: flag,
  /** expected, 0 = unknown */
  sizeBytes: sparse(Schema.Int, 0),
  sha256: sparseText,
  hashTrust: sparseText,
  source: orEmpty(SourceSchema, {})
})
/** One file of a variant. */
export type Artifact = typeof ArtifactSchema.Type

export const VariantSchema = Schema.Struct({
  id: text,
  /** gguf | safetensors | onnx | ggml | mlx */
  format: orEmpty(StringFactSchema, {}),
  /** e.g. qwen3, llama, whisper, flux */
  architecture: orEmpty(StringFactSchema, {}),
  /** e.g. Q4_K_M, F16, BF16 */
  precision: orEmpty(StringFactSchema, {}),
  contextLength: orEmpty(IntFactSchema, {}),
  dimensions: orEmpty(IntFactSchema, {}),
  artifacts: orEmpty(Schema.Array(ArtifactSchema), []),
  /** Backends the publisher of this record qualified the variant on. */
  qualifiedOn: sparseTexts,
  /** A backend id -> minimum version this variant needs. */
  minBackendVersion: sparse(Schema.Record(Schema.String, Schema.String), {})
})
/** One executable form of a model. */
export type Variant = typeof VariantSchema.Type

const ModelSchema = Schema.Struct({
  id: text,
  name: text,
  /** Tasks the model is for: chat, embeddings, decision, image, video, speech (TTS), transcription (ASR). */
  tasks: texts,
  /** Capabilities beyond the task, which a backend must keep: vision, audio-input, tools, long-context, ... */
  capabilities: texts,
  variants: orEmpty(Schema.Array(VariantSchema), []),
  /** catalog | user-catalog | import */
  origin: text,
  license: sparseText,
  sourceUrl: sparseText,
  createdAt: sparseText
})
/** A logical model. */
export type Model = typeof ModelSchema.Type

/** Whether a source is a direct URL, which never gains curated status. */
export const custom = (s: Source): boolean => s.kind === "url"

const emptySource = Schema.decodeSync(SourceSchema)({})
const emptyArtifact = Schema.decodeSync(ArtifactSchema)({})
const emptyVariant = Schema.decodeSync(VariantSchema)({})
const emptyModel = Schema.decodeSync(ModelSchema)({})

/** A Source with empty values for what is not given. */
export const source = (s: Partial<Source> = {}): Source => ({ ...emptySource, ...s })

/** An Artifact with empty values for what is not given. */
export const artifact = (a: Partial<Artifact> = {}): Artifact => ({ ...emptyArtifact, ...a })

/** A Variant with empty values for what is not given. */
export const variant = (v: Partial<Variant> = {}): Variant => ({ ...emptyVariant, ...v })

/** A Model with empty values for what is not given. */
export const model = (m: Partial<Model> = {}): Model => ({ ...emptyModel, ...m })

// ---- rules --------------------------------------------------------------------------------------

/** The tasks a model may be for. */
export const TASKS: ReadonlyArray<string> = [
  "chat",
  "embeddings",
  "decision",
  "image",
  "video",
  "speech",
  "transcription"
]

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/

/** Whether s is a valid model or variant id. */
export const validId = (s: string): boolean => ID_RE.test(s)

/** Checks the structure, not the facts: the problem, or undefined when the model is valid. */
export const validate = (m: Model): string | undefined => {
  if (!validId(m.id)) return `model id ${quoted(m.id)} must be lowercase letters, digits, '.', '_' or '-'`
  if (m.tasks.length === 0) return "a model needs at least one task"
  for (const t of m.tasks) if (!TASKS.includes(t)) return `unknown task ${quoted(t)}`
  if (m.variants.length === 0) return "a model needs at least one variant"
  const seen = new Set<string>()
  for (const v of m.variants) {
    if (!validId(v.id) || seen.has(v.id)) return `variant id ${quoted(v.id)} is invalid or repeated`
    seen.add(v.id)
    if (v.artifacts.length === 0) return `variant ${v.id} has no artifacts`
    const names = new Set<string>()
    for (const a of v.artifacts) {
      if (
        a.filename === "" ||
        /[/\\]/.test(a.filename) ||
        a.filename === "." ||
        a.filename === ".." ||
        names.has(a.filename)
      ) {
        return `variant ${v.id}: artifact filename ${quoted(a.filename)} is invalid or repeated`
      }
      names.add(a.filename)
      if (a.source.url !== "" && a.source.url.includes("@")) {
        return `variant ${v.id}: URLs must not embed credentials; use an auth profile`
      }
    }
  }
  return undefined
}

/** A variant by id. */
export const variantById = (m: Model, id: string): Variant | undefined => m.variants.find((v) => v.id === id)

/** Whether the model is for task t. */
export const hasTask = (m: Model, t: string): boolean => m.tasks.includes(t)

/** The capabilities a backend must keep: tasks plus capabilities. */
export const required = (m: Model): Array<string> => [...m.tasks, ...m.capabilities]

/** The sum of the known artifact sizes, and whether any size is unknown. */
export const totalBytes = (v: Variant): { readonly total: number; readonly unknown: boolean } => {
  let total = 0
  let unknown = false
  for (const a of v.artifacts) {
    if (a.sizeBytes <= 0) unknown = true
    total += a.sizeBytes
  }
  return { total, unknown }
}

const TASK_KINDS: Readonly<Record<string, string>> = {
  chat: "llm",
  embeddings: "llm",
  decision: "llm",
  image: "image",
  video: "video",
  speech: "tts",
  transcription: "stt"
}

/** The catalog kind of a model's first task. */
export const modelKind = (m: Model): string => TASK_KINDS[m.tasks[0] ?? ""] ?? "llm"

/** Where a model was acquired: the source of its first file. */
export const modelSource = (m: Model): Source => m.variants[0]?.artifacts[0]?.source ?? source()

/** The LLM task an imported model serves, chat, embeddings or decision, or "" for none. */
export const importTask = (m: Model): string => ["chat", "embeddings", "decision"].find((t) => hasTask(m, t)) ?? ""

// ---- JSON ---------------------------------------------------------------------------------------

// A fact read from a file may be past what a definition may say, and still has to be shown.
const written = { disableChecks: true } as const

/** The records as JSON values, their empty optional fields left out. */
export const sourceValue = Schema.encodeSync(SourceSchema, written)
export const variantValue = Schema.encodeSync(VariantSchema, written)
export const modelValue = Schema.encodeSync(ModelSchema, written)

export const marshalModel = (m: Model): string => marshal(modelValue(m))

/** The model record for sharing: device-local state never lives in a Model. */
export const exportModel = (m: Model): string => marshalIndent(modelValue(m))

type Parsed = { readonly model: Model } | { readonly error: string }

const parsed = Result.match({
  onSuccess: (m: Model): Parsed => ({ model: m }),
  onFailure: (e: { readonly message: string }): Parsed => ({ error: e.message })
})

const readJSON = jsonReader(Schema.Unknown)
const readModel = valueReader(ModelSchema)

/** A stored model record, or what is wrong with it. */
export const decodeModel = (input: string | Uint8Array): Parsed => parsed(Result.flatMap(readJSON(input), readModel))

/**
 * Reads a model definition as `models export` writes it: the model on its own, or wrapped in
 * {"model": …} or in the command line's {"data": {"model": …}}.
 */
export const parseDefinition = (input: string | Uint8Array): Parsed => {
  const unwrap = (value: unknown): unknown => {
    if (!isObject(value)) return value
    const data = isObject(value.data) ? value.data.model : undefined
    return data ?? value.model ?? value
  }
  return parsed(Result.flatMap(readJSON(input), (value) => readModel(unwrap(value))))
}
