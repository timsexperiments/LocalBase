// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** One catalog model and its runtime profiles. Entries are decoded strictly: an unknown field is an error. */
import { Data, Effect, Result, Schema } from "effect"
import { badName, NEW_NAMES, type NameRules } from "../shared/fileName.ts"
import { isObject } from "../shared/guards.ts"
import { describeSchemaError } from "../shared/schema.ts"
import { quoted } from "../termsafe/termsafe.ts"

const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")))
const flag = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)))
const number = Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)))
const integer = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)))
const list = <S extends Schema.Constraint>(item: S) =>
  Schema.Array(item).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))

const Artifact = Schema.Struct({
  sourcePath: text,
  filename: text,
  expectedSizeBytes: integer,
  sha256: text,
  /** primary | supplementary, and projector in an entry made from an import */
  role: text,
  /** Where this file comes from, when not the entry's own repository. */
  source: Schema.optionalKey(Schema.Struct({ repositoryUrl: text, revision: text }))
})
export type Artifact = typeof Artifact.Type

const LLMRuntime = Schema.Struct({
  /** embedding-only | decision-only */
  capability: text,
  pooling: text,
  dimensions: Schema.optionalKey(Schema.Unknown)
})
export type LLMRuntime = typeof LLMRuntime.Type

/** Written as "id" or {"id","source"}, read as the second. */
const Capability = Schema.Union([Schema.String, Schema.Struct({ id: text, source: text })])
export interface Capability {
  readonly id: string
  readonly source: string
}

const Unsupported = Schema.Struct({ id: text, supported: flag, source: text, verified: flag, reason: text })
export type Unsupported = typeof Unsupported.Type

const ReferenceVoice = Schema.Struct({ name: text, artifactFilename: text, license: text, provenanceUrl: text })
export type ReferenceVoice = typeof ReferenceVoice.Type

const TTSRuntime = Schema.Struct({
  /** llama-tts | kokoro */
  kind: text,
  projectorArtifactFilename: text,
  referenceVoices: list(ReferenceVoice),
  voices: list(Schema.Struct({ name: text, artifactFilename: text })),
  defaultVoice: text
})
export type TTSRuntime = typeof TTSRuntime.Type

const Generation = Schema.Struct({
  sampler: text,
  scheduler: text,
  steps: integer,
  cfgScale: number,
  flowShift: number,
  seed: Schema.optionalKey(Schema.Int)
})
export type Generation = typeof Generation.Type

const ImageRuntime = Schema.Struct({
  /** diffusion-qwen3 | diffusion-flux1 | checkpoint */
  kind: text,
  artifacts: Schema.Struct({ diffusionModel: text, vae: text, textEncoder: text, clipL: text, t5xxl: text }),
  generation: Generation
})
export type ImageRuntime = typeof ImageRuntime.Type

const ImageLora = Schema.Struct({ artifactFilename: text, defaultStrength: number, trigger: text })
export type ImageLora = typeof ImageLora.Type

const ImageLaunchOptions = Schema.Struct({
  diffusionFlashAttention: flag,
  prediction: text,
  lora: Schema.optionalKey(ImageLora)
})
export type ImageLaunchOptions = typeof ImageLaunchOptions.Type

const VideoTarget = Schema.Struct({ platform: text, architecture: text, accelerator: text })
export type VideoTarget = typeof VideoTarget.Type

const VideoRuntime = Schema.Struct({
  /** t2v | ti2v | s2v */
  mode: text,
  qualification: Schema.Struct({
    maxWidth: integer,
    maxHeight: integer,
    maxFrames: integer,
    fps: integer,
    jobDeadlineMs: integer,
    generation: Generation,
    launchOptions: Schema.Struct({ cpuOffload: flag, diffusionFlashAttention: flag, vaeConvDirect: flag })
  }),
  supportedTargets: list(VideoTarget),
  artifacts: Schema.Struct({
    diffusionModel: text,
    textEncoder: text,
    /** kind: vae | tae */
    decoder: Schema.Struct({ kind: text, artifactFilename: text }),
    audioEncoder: text
  })
})
export type VideoRuntime = typeof VideoRuntime.Type

const SpecSchema = Schema.Struct({
  modelId: text,
  qualificationState: text,
  kind: text,
  provider: text,
  displayName: text,
  family: text,
  version: text,
  size: text,
  quant: text,
  codingScore: Schema.optionalKey(Schema.Finite),
  storageGb: number,
  source: text,
  repositoryRevision: text,
  artifacts: list(Artifact),
  llmRuntime: Schema.optionalKey(LLMRuntime),
  ttsRuntime: Schema.optionalKey(TTSRuntime),
  imageRuntime: Schema.optionalKey(ImageRuntime),
  imageLaunchOptions: Schema.optionalKey(ImageLaunchOptions),
  videoRuntime: Schema.optionalKey(VideoRuntime),
  videoCatalogOnly: flag,
  inputModalities: list(Schema.String),
  outputModalities: list(Schema.String),
  contextWindowTokens: Schema.optionalKey(Schema.Int),
  capabilities: list(Capability),
  unsupportedCapabilities: list(Unsupported),
  outputFormat: text,
  experimentalRuntime: flag,
  diffusionWeightsOnly: flag,
  commercialStatus: text,
  catch: text,
  notes: text
})

/** Where an entry came from; not part of its JSON. */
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

/** One catalog model's own fields. */
export type SpecFields = Omit<typeof SpecSchema.Type, "capabilities"> & {
  readonly capabilities: ReadonlyArray<Capability>
}

export interface Spec extends SpecFields, Provenance {}

/** The top-level fields a catalog entry may set, in schema order. */
export const SPEC_KEY_ORDER: ReadonlyArray<string> = Object.keys(SpecSchema.fields)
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

export class SpecDecodeError extends Data.TaggedError("SpecDecodeError")<{ readonly message: string }> {}

/** The files that an entry's settings name, beside its artifacts. */
const namedFiles = ({ ttsRuntime: tts, imageRuntime, imageLaunchOptions, videoRuntime }: SpecFields) => {
  const video = videoRuntime?.artifacts
  return [
    ...[tts?.projectorArtifactFilename, imageLaunchOptions?.lora?.artifactFilename],
    ...[...(tts?.referenceVoices ?? []), ...(tts?.voices ?? [])].map((v) => v.artifactFilename),
    ...Object.values(imageRuntime?.artifacts ?? {}),
    ...[video?.diffusionModel, video?.textEncoder, video?.decoder.artifactFilename, video?.audioEncoder]
  ].filter((name): name is string => name !== undefined && name !== "")
}

const KINDS = new Set(["llm", "stt", "tts", "image", "video"])

/** The rules a well-typed entry must also keep. */
const problem = (s: SpecFields, rules: NameRules): string | undefined => {
  if (s.modelId === "") return "modelId is required"
  if (!KINDS.has(s.kind)) return `kind ${quoted(s.kind)} is invalid`
  if (s.artifacts.length === 0) return "artifacts must not be empty"
  if (s.inputModalities.length === 0 || s.outputModalities.length === 0) return "modalities must not be empty"
  let primaries = 0
  const unsafe = [...s.artifacts.map((a) => a.filename), ...namedFiles(s)].find((name) => !rules.allows(name))
  if (unsafe !== undefined) return `artifact filename ${quoted(unsafe)} is unsafe`
  const names = s.artifacts.map((a) => a.filename)
  if (badName(names, rules) !== undefined) return "artifact filenames must be unique"
  for (const a of s.artifacts) {
    if (a.role === "primary") primaries++
  }
  if (primaries !== 1) return "exactly one primary artifact is required"
  return undefined
}

const NO_PROVENANCE: Provenance = { trust: "", origin: "", tier: "", layerPath: "", patchedFields: [] }

const decodeFields = Schema.decodeUnknownResult(SpecSchema, { onExcessProperty: "error" })

/** An entry's top-level fields as a validated spec. A model that is already here is held to NAMES_HERE. */
export const decodeStrict = (raw: unknown, rules: NameRules = NEW_NAMES): Result.Result<Spec, SpecDecodeError> => {
  const fail = (message: string) => Result.fail(new SpecDecodeError({ message }))
  const decoded = decodeFields(raw)
  if (Result.isFailure(decoded)) return fail(describeSchemaError(decoded.failure))
  const fields: SpecFields = {
    ...decoded.success,
    qualificationState: decoded.success.qualificationState || "qualified",
    capabilities: decoded.success.capabilities.map((c) => (typeof c === "string" ? { id: c, source: "declared" } : c))
  }
  const why = problem(fields, rules)
  return why === undefined ? Result.succeed({ ...fields, ...NO_PROVENANCE }) : fail(why)
}

/** An entry's JSON text, validated like a built-in one. */
export const decodeSpec = (json: string): Result.Result<Spec, SpecDecodeError> => {
  try {
    return decodeStrict(JSON.parse(json))
  } catch (e) {
    return Result.fail(new SpecDecodeError({ message: e instanceof Error ? e.message : String(e) }))
  }
}

/** Fields an entry's JSON leaves out when they hold nothing. */
const OMITTED_WHEN_EMPTY: ReadonlySet<string> = new Set(
  (
    "qualificationState displayName expectedSizeBytes sha256 pooling projectorArtifactFilename referenceVoices " +
    "voices defaultVoice scheduler flowShift vae textEncoder clipL t5xxl prediction trigger audioEncoder " +
    "videoCatalogOnly unsupportedCapabilities outputFormat experimentalRuntime diffusionWeightsOnly"
  ).split(" ")
)

const compact = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(compact)
  if (!isObject(v)) return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    const empty = x === "" || x === 0 || x === false || (Array.isArray(x) && x.length === 0)
    if (!(empty && OMITTED_WHEN_EMPTY.has(k))) out[k] = compact(x)
  }
  return out
}

/** A spec's own fields as its JSON: schema order, empty optional fields left out. */
export const specJson = (s: SpecFields): Record<string, unknown> => {
  const fields: Record<string, unknown> = { ...s }
  const out: Record<string, unknown> = {}
  for (const k of SPEC_KEY_ORDER) if (fields[k] !== undefined) out[k] = fields[k]
  return compact(out) as Record<string, unknown>
}

// ---- what a spec says about itself

/** The family of a picture model whose own file names none that LocalBase knows. No rule goes by this name. */
export const UNKNOWN_FAMILY = "Unknown"

/** The family as a name to show, or for an unknown one the model's own. */
export const familyName = (s: SpecFields): string =>
  s.family !== UNKNOWN_FAMILY ? s.family : s.displayName !== "" ? s.displayName : s.modelId

/** The name shown: displayName, else family. */
export const name = (s: SpecFields): string => (s.displayName !== "" ? s.displayName : familyName(s))

/** Whether an image model is one file with everything in it. */
export const isImageCheckpoint = (s: Spec): boolean =>
  s.kind === "image" && (s.imageRuntime === undefined || s.imageRuntime.kind === "checkpoint")

/** The primary artifact (the first one when none says so). */
export const primary = (s: SpecFields): Artifact | undefined =>
  s.artifacts.find((a) => a.role === "primary") ?? s.artifacts[0]

export const totalArtifactBytes = (s: SpecFields): number => s.artifacts.reduce((n, a) => n + a.expectedSizeBytes, 0)

/** Whether it is a chat model that is given pictures. An image model that edits them is another matter. */
export const readsPictures = (s: SpecFields): boolean => s.kind === "llm" && s.inputModalities.includes("image")

/** Whether a has the weights of b and takes input that b doesn't, such as pictures. */
export const doesMoreThan = (a: SpecFields, b: SpecFields): boolean => {
  const weights = primary(a)?.sha256
  return (
    weights !== undefined &&
    weights === primary(b)?.sha256 &&
    a.inputModalities.length > b.inputModalities.length &&
    b.inputModalities.every((m) => a.inputModalities.includes(m))
  )
}

export const isDecision = (s: SpecFields): boolean => s.llmRuntime?.capability === "decision-only"
export const isEmbedding = (s: SpecFields): boolean => s.llmRuntime?.capability === "embedding-only"

export const hasCapability = (s: SpecFields, id: string): boolean => s.capabilities.some((c) => c.id === id)

/** A built-in entry as shipped. */
export const qualified = (s: Provenance): boolean => s.trust === "qualified"

/** The checked-in memory measurements apply. */
export const usesReferenceMeasurements = qualified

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
    : s.artifacts.find(
        (a) => a.role === "projector" || (a.role === "supplementary" && a.filename.toLowerCase().includes("mmproj"))
      )

/** An artifact's own repository and revision, "" where the entry's apply. */
export const artifactSource = (a: Artifact): { readonly repositoryUrl: string; readonly revision: string } =>
  a.source ?? { repositoryUrl: "", revision: "" }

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
