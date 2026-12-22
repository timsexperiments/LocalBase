// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Logical models: one identity with one or more
 * executable variants, each a set of artifacts plus facts about them. Every fact names where it
 * came from; a fact nobody established stays unknown. Records here describe models only: which
 * backend runs a model is decided per device by the backends.
 */
import { Effect, Result, Schema } from "effect"
import { errorText } from "../shared/errors.ts"
import { isObject } from "../shared/guards.ts"
import { describeSchemaError } from "../shared/schema.ts"
import { quoted } from "../termsafe/termsafe.ts"
import * as J from "./json.ts"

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

/** Where an artifact is acquired. */
export interface Source {
  /** huggingface | url | local */
  readonly kind: string
  readonly repo: string
  /** HF: immutable commit */
  readonly revision: string
  /** HF file path, local path */
  readonly path: string
  /** direct URL; never contains credentials */
  readonly url: string
  readonly authProfile: string
}

/** One file of a variant. */
export interface Artifact {
  readonly filename: string
  readonly role: string
  readonly required: boolean
  /** expected, 0 = unknown */
  readonly sizeBytes: number
  readonly sha256: string
  readonly hashTrust: string
  readonly source: Source
}

/** One executable form of a model. */
export interface Variant {
  readonly id: string
  /** gguf | safetensors | onnx | ggml | mlx */
  readonly format: StringFact
  /** e.g. qwen3, llama, whisper, flux */
  readonly architecture: StringFact
  /** e.g. Q4_K_M, F16, BF16 */
  readonly precision: StringFact
  readonly contextLength: IntFact
  readonly dimensions: IntFact
  readonly artifacts: ReadonlyArray<Artifact>
  /** Backends the publisher of this record qualified the variant on. */
  readonly qualifiedOn: ReadonlyArray<string>
  /** A backend id -> minimum version this variant needs. */
  readonly minBackendVersion: Readonly<Record<string, string>>
}

/** A logical model. */
export interface Model {
  readonly id: string
  readonly name: string
  /** Tasks the model is for: chat, embeddings, decision, image, video, speech (TTS), transcription (ASR). */
  readonly tasks: ReadonlyArray<string>
  /** Capabilities beyond the task, which a backend must keep: vision, audio-input, tools, long-context, ... */
  readonly capabilities: ReadonlyArray<string>
  readonly variants: ReadonlyArray<Variant>
  /** catalog | user-catalog | import */
  readonly origin: string
  readonly license: string
  readonly sourceUrl: string
  readonly createdAt: string
}

/** A list that marshals as null rather than []. */
export const nil = J.nil

/** Whether a source is a direct URL, which never gains curated status. */
export const custom = (s: Source): boolean => s.kind === "url"

// ---- codecs ---------------------------------------------

const factCodec = <T extends string | number>(name: string, value: J.Codec<T>): J.Codec<Fact<T>> =>
  J.struct<Fact<T>>(name, "models." + name, {
    value: J.field(value),
    source: J.field(J.string),
    conflict: J.field(J.string, true)
  })

export const sourceCodec: J.Codec<Source> = J.struct<Source>("Source", "models.Source", {
  kind: J.field(J.string),
  repo: J.field(J.string, true),
  revision: J.field(J.string, true),
  path: J.field(J.string, true),
  url: J.field(J.string, true),
  authProfile: J.field(J.string, true)
})

export const artifactCodec: J.Codec<Artifact> = J.struct<Artifact>("Artifact", "models.Artifact", {
  filename: J.field(J.string),
  role: J.field(J.string),
  required: J.field(J.bool),
  sizeBytes: J.field(J.int("int64"), true),
  sha256: J.field(J.string, true),
  hashTrust: J.field(J.string, true),
  source: J.field(sourceCodec)
})

const stringFact = factCodec("Fact[string]", J.string)
const intFact = factCodec("Fact[int]", J.int("int"))

export const variantCodec: J.Codec<Variant> = J.struct<Variant>("Variant", "models.Variant", {
  id: J.field(J.string),
  format: J.field(stringFact),
  architecture: J.field(stringFact),
  precision: J.field(stringFact),
  contextLength: J.field(intFact),
  dimensions: J.field(intFact),
  artifacts: J.field(J.slice(artifactCodec)),
  qualifiedOn: J.field(J.slice(J.string), true),
  minBackendVersion: J.field(J.stringMap(J.string), true)
})

export const modelCodec: J.Codec<Model> = J.struct<Model>("Model", "models.Model", {
  id: J.field(J.string),
  name: J.field(J.string),
  tasks: J.field(J.slice(J.string)),
  capabilities: J.field(J.slice(J.string)),
  variants: J.field(J.slice(variantCodec)),
  origin: J.field(J.string),
  license: J.field(J.string, true),
  sourceUrl: J.field(J.string, true),
  createdAt: J.field(J.string, true)
})

/** A Source with empty values for what is not given. */
export const source = (s: Partial<Source> = {}): Source => ({ ...sourceCodec.zero(), ...s })

/** An Artifact with empty values for what is not given. */
export const artifact = (a: Partial<Artifact> = {}): Artifact => ({ ...artifactCodec.zero(), ...a })

/** A Variant with empty values for what is not given. */
export const variant = (v: Partial<Variant> = {}): Variant => ({ ...variantCodec.zero(), ...v })

/** A Model with empty values for what is not given. */
export const model = (m: Partial<Model> = {}): Model => ({ ...modelCodec.zero(), ...m })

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

/** The LLM task an imported model serves, chat, embeddings or decision, or "" for none. */
export const importTask = (m: Model): string => ["chat", "embeddings", "decision"].find((t) => hasTask(m, t)) ?? ""

// ---- JSON ---------------------------------------------------------------------------------------

export const marshalModel = (m: Model): string => J.marshal(m, modelCodec)

/** The model record for sharing: device-local state never lives in a Model. */
export const exportModel = (m: Model): string => J.marshalIndent(m, modelCodec)

const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")))
const texts = Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))
const count = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)))
const emptyFact = Effect.succeed({})
const StringFactSchema = Schema.Struct({ value: text, source: text, conflict: text }).pipe(
  Schema.withDecodingDefaultKey(emptyFact)
)
const IntFactSchema = Schema.Struct({ value: count, source: text, conflict: text }).pipe(
  Schema.withDecodingDefaultKey(emptyFact)
)
const SourceSchema = Schema.Struct({
  kind: text,
  repo: text,
  revision: text,
  path: text,
  url: text,
  authProfile: text
}).pipe(Schema.withDecodingDefaultKey(emptyFact))
const ArtifactSchema = Schema.Struct({
  filename: text,
  role: text,
  required: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  sizeBytes: count,
  sha256: text,
  hashTrust: text,
  source: SourceSchema
})
export const VariantSchema = Schema.Struct({
  id: text,
  format: StringFactSchema,
  architecture: StringFactSchema,
  precision: StringFactSchema,
  contextLength: IntFactSchema,
  dimensions: IntFactSchema,
  artifacts: Schema.Array(ArtifactSchema).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  qualifiedOn: texts,
  minBackendVersion: Schema.Record(Schema.String, Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})))
})
const ModelSchema = Schema.Struct({
  id: text,
  name: text,
  tasks: texts,
  capabilities: texts,
  variants: Schema.Array(VariantSchema).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  origin: text,
  license: text,
  sourceUrl: text,
  createdAt: text
})
const decodeRecord = Schema.decodeUnknownResult(ModelSchema)

type Parsed = { readonly model: Model } | { readonly error: string }

const parseWith = (input: string | Uint8Array, unwrap: (value: unknown) => unknown): Parsed => {
  let value: unknown
  try {
    // A null field reads as an absent one.
    value = JSON.parse(typeof input === "string" ? input : new TextDecoder().decode(input), (_, v) => v ?? undefined)
  } catch (error) {
    return { error: `not valid JSON: ${errorText(error)}` }
  }
  const decoded = decodeRecord(unwrap(value))
  return Result.isSuccess(decoded) ? { model: decoded.success } : { error: describeSchemaError(decoded.failure) }
}

/** A stored model record, or what is wrong with it. */
export const decodeModel = (input: string | Uint8Array): Parsed => parseWith(input, (value) => value)

/**
 * Reads a model definition as `models export` writes it: the model on its own, or wrapped in
 * {"model": …} or in the command line's {"data": {"model": …}}.
 */
export const parseDefinition = (input: string | Uint8Array): Parsed =>
  parseWith(input, (value) => {
    if (!isObject(value)) return value
    const data = isObject(value.data) ? value.data.model : undefined
    return data ?? value.model ?? value
  })
