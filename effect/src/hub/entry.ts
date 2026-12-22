// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Generated user catalog entries (internal/hub/entry.go; TS generateEntry). */
import { Result } from "effect"
import { base } from "../acquire/resolveText.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { formerEntry } from "../catalog/former.ts"
import { type Artifact, type Spec, specJson } from "../catalog/spec.ts"
import { toFixed1 } from "../jsjson/jsjson.ts"
import { validId } from "../models/model.ts"
import { analyzeChatTemplate } from "../runtime/capabilities.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { selectFile, selectProjector, shardsOf, takenFilenames, entryChoices } from "./choices.ts"
import {
  commercialStatus,
  IMAGE_LORA_BASES,
  IMAGE_PIPELINES,
  isDecisionRepository,
  license,
  likelyKind,
  PUBLIC_ENDPOINT
} from "./classify.ts"
import type { ModelInfo } from "./client.ts"
import {
  CODER_RE,
  ENGLISH_RE,
  type File,
  GGML_PREFIX_RE,
  GGUF_SUFFIX_RE,
  HubError,
  lfsFiles,
  modelIdFor,
  quantOf,
  type Reference,
  trimWhitespace,
  SHARD_RE,
  sizeOf,
  slug,
  WEIGHT_EXT_RE,
  WHISPER_SIZE_RE
} from "./reference.ts"

/** A JSON object whose key order is its insertion order (Go's *jsjson.Object). */
export type JsonObject = Record<string, unknown>

/** A JSON object (not an array or null). */
export const isJsonObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

/** A generated user catalog entry (Go's hub.Entry; its JSON is {@link entryJson}). */
export interface Entry {
  readonly spec: JsonObject
  readonly modelId: string
  readonly kind: string
  readonly repo: string
  readonly revision: string
  readonly license: string | null
  readonly pipelineTag: string | null
  readonly weights: ReadonlyArray<File>
  projector: File | undefined
  detected: Array<string>
  contextLength: number | undefined
}

/** An entry in the TS GeneratedEntry shape. */
export const entryJson = (e: Entry): Record<string, unknown> => ({
  spec: e.spec,
  modelId: e.modelId,
  kind: e.kind,
  repo: e.repo,
  revision: e.revision,
  license: e.license,
  pipelineTag: e.pipelineTag,
  weights: e.weights,
  projector: e.projector ?? null,
  detected: e.detected,
  contextLength: e.contextLength ?? null
})

const storageGB = (bytes: number): number => Math.max(0.01, Math.round((bytes / 1e9) * 100) / 100)

const strOrNull = (s: string): string | null => (s === "" ? null : s)

/** The artifact as Go's json.Marshal writes it. */
const artifactJson = (a: Artifact): JsonObject => {
  const out = specJson({ ...EMPTY_FIELDS, artifacts: [a] })["artifacts"]
  const first: unknown = Array.isArray(out) ? out[0] : undefined
  return isJsonObject(first) ? { ...first } : {}
}

// The zero spec, for marshalling one part of a spec.
const EMPTY_FIELDS: Spec = {
  modelId: "",
  qualificationState: "",
  kind: "",
  provider: "",
  displayName: "",
  family: "",
  version: "",
  size: "",
  quant: "",
  storageGb: 0,
  source: "",
  repositoryRevision: "",
  artifacts: [],
  videoCatalogOnly: false,
  inputModalities: [],
  outputModalities: [],
  capabilities: [],
  unsupportedCapabilities: [],
  outputFormat: "",
  experimentalRuntime: false,
  diffusionWeightsOnly: false,
  commercialStatus: "",
  catch: "",
  notes: "",
  trust: "",
  origin: "",
  tier: "",
  layerPath: "",
  patchedFields: []
}

/** One top-level field of a spec as Go's json.Marshal writes it, copied. */
const fieldJson = (s: Spec, k: string): JsonObject => {
  const v = specJson(s)[k]
  if (typeof v !== "object" || v === null) return {}
  const copy: unknown = JSON.parse(JSON.stringify(v))
  return isJsonObject(copy) ? copy : {}
}

/** GenerateEntry builds a user catalog entry for one weights file (TS generateEntry). */
export const generateEntry = (
  cat: Catalog,
  info: ModelInfo,
  ref: Reference,
  modelIdIn: string
): Result.Result<Entry, HubError> => {
  const repo = info.id
  const availableR = entryChoices(info)
  if (Result.isFailure(availableR)) return Result.fail(availableR.failure)
  const available = availableR.success
  const kind = available.kind
  const files = lfsFiles(info.siblings)
  const firstR = selectFile(repo, available, ref.selector)
  if (Result.isFailure(firstR)) return Result.fail(firstR.failure)
  const first = firstR.success
  let weights: ReadonlyArray<File> = [first]
  if (kind === "llm") {
    const s = shardsOf(files, first)
    if (Result.isFailure(s)) return Result.fail(s.failure)
    weights = s.success
  }
  const repoName = repo.slice(repo.indexOf("/") + 1)
  const provider = repo.slice(0, repo.indexOf("/"))
  let modelId = modelIdIn
  if (modelId === "") modelId = available.lora !== "" ? slug(repoName) : modelIdFor(first.path, kind)
  if (!validId(modelId)) {
    return Result.fail(
      HubError.of(
        `${quoted(modelId)} is not a usable model id; choose one with --id (lowercase letters, digits, ".", "_" and "-").`
      )
    )
  }
  const taken = takenFilenames(cat, modelId)
  const filenameFor = (f: File, sharded: boolean): string => {
    const name = base(f.path)
    const owner = taken.get(name)
    return owner !== undefined && owner !== f.sha256 && !sharded ? modelId + "-" + name : name
  }
  for (const f of weights) {
    const owner = taken.get(base(f.path))
    if (owner !== undefined && SHARD_RE.test(f.path) && owner !== f.sha256) {
      return Result.fail(HubError.of(base(f.path) + " is already installed for another catalog model."))
    }
  }
  const lic = license(info.tags, info.cardLicense)
  const stem = base(first.path).replace(WEIGHT_EXT_RE, "")
  const totalWeight = weights.reduce((n, f) => n + f.size, 0)
  const licenseText = lic === "" ? "not stated" : lic
  let notes = `Added with local-base models add hf:${repo}:${base(first.path)} at revision ${info.sha}`
  if (info.pipelineTag !== "") notes += " (pipeline " + info.pipelineTag + ")"
  notes += "."
  const spec: JsonObject = {
    modelId,
    provider,
    version: info.sha.slice(0, 7),
    source: PUBLIC_ENDPOINT + "/" + repo,
    repositoryRevision: info.sha,
    commercialStatus: commercialStatus(lic),
    catch: "License: " + licenseText + ". Added from Hugging Face; not qualified by LocalBase.",
    notes
  }
  const primary: JsonObject = {
    sourcePath: first.path,
    filename: filenameFor(first, false),
    expectedSizeBytes: first.size,
    sha256: first.sha256,
    role: "primary"
  }
  const e: Entry = {
    modelId,
    kind,
    repo,
    revision: info.sha,
    license: strOrNull(lic),
    pipelineTag: strOrNull(info.pipelineTag),
    weights,
    projector: undefined,
    detected: [],
    contextLength: undefined,
    spec
  }
  const set = (kv: JsonObject) => Object.assign(spec, kv)

  if (kind === "stt") {
    const variant = stem.replace(GGML_PREFIX_RE, "")
    const m = WHISPER_SIZE_RE.exec(variant)
    const size = m === null ? "unknown" : (m[1] ?? "").toLowerCase()
    const quant = quantOf(first.path) || "F16"
    const caps = ["speech-to-text"]
    if (!ENGLISH_RE.test(variant)) caps.push("multilingual")
    set({
      displayName: "Whisper " + variant,
      kind: "stt",
      family: "Whisper",
      size,
      quant,
      storageGb: storageGB(first.size),
      artifacts: [primary],
      inputModalities: ["audio"],
      outputModalities: ["text"],
      capabilities: caps
    })
    return Result.succeed(e)
  }
  if (kind === "image" && available.lora !== "") {
    const err = loraEntry(cat, e, available.lora, info, first, modelId, repoName, taken)
    return err === undefined ? Result.succeed(e) : Result.fail(err)
  }
  if (kind === "image" && available.pipeline !== "") {
    const err = pipelineEntry(cat, e, available.pipeline, primary, first, repoName, stem)
    return err === undefined ? Result.succeed(e) : Result.fail(err)
  }
  if (kind === "image") {
    const prediction = vPrediction(info, stem)
    const display = available.files.length > 1 ? `${repoName} (${stem})` : repoName
    const launch: JsonObject = { diffusionFlashAttention: false }
    if (prediction !== "") launch["prediction"] = "v"
    set({
      displayName: display,
      kind: "image",
      family: repoName,
      size: toFixed1(first.size / 1e9) + "GB",
      quant: imageQuant(first.path, stem),
      storageGb: storageGB(first.size),
      artifacts: [primary],
      inputModalities: ["text"],
      outputModalities: ["image"],
      imageLaunchOptions: launch,
      capabilities: ["text-to-image", "image-to-image"]
    })
    if (prediction !== "") spec["notes"] = notes + " Launches with --prediction v because " + prediction + "."
    return Result.succeed(e)
  }

  // A language model.
  const likely = likelyKind(info.pipelineTag, info.tags, repo, info.library)
  const projector = selectProjector(files)
  let projectorName = ""
  if (projector !== undefined) {
    projectorName = base(projector.path)
    // Projectors share generic names across repositories.
    if (!projectorName.toLowerCase().includes(modelId)) projectorName = modelId + "-" + projectorName
  }
  const family = repoName.replace(GGUF_SUFFIX_RE, "") || repoName
  const quant = quantOf(first.path) || "unknown"
  const decision = isDecisionRepository(info.tags, info.gguf.architecture)
  const vision =
    projector !== undefined &&
    (likely.label === "llm (vision)" ||
      (decision && info.pipelineTag === "image-text-to-text") ||
      info.tags.some((t) => t === "vision" || t === "multimodal" || t === "image-text-to-text"))
  const coder = CODER_RE.test(repo) || info.tags.includes("code")
  if (decision) e.detected = ["decision"]
  else if (info.gguf.chatTemplate !== "") {
    const op = analyzeChatTemplate(info.gguf.chatTemplate)
    for (const id of ["tool-calling", "reasoning"]) if (op.get(id) === true) e.detected.push(id)
  }
  let ctxLen: number | null = null
  if (info.gguf.contextLength > 0) {
    e.contextLength = info.gguf.contextLength
    ctxLen = info.gguf.contextLength
  }
  let total = totalWeight
  if (vision && projector !== undefined) total += projector.size
  let size = sizeOf(repoName)
  if (size === "unknown") size = sizeOf(first.path)
  const sharded = weights.length > 1
  const artifacts: Array<JsonObject> = weights.map((f, i) => ({
    sourcePath: f.path,
    filename: filenameFor(f, sharded),
    expectedSizeBytes: f.size,
    sha256: f.sha256,
    role: i === 0 ? "primary" : "supplementary"
  }))
  let inputs = ["text"]
  if (vision && projector !== undefined) {
    artifacts.push({
      sourcePath: projector.path,
      filename: projectorName,
      expectedSizeBytes: projector.size,
      sha256: projector.sha256,
      role: "supplementary"
    })
    inputs = ["text", "image"]
    e.projector = projector
  }
  set({
    displayName: family + " " + quant,
    kind: "llm",
    family,
    size,
    quant,
    storageGb: storageGB(total),
    artifacts,
    inputModalities: inputs,
    outputModalities: ["text"],
    contextWindowTokens: ctxLen
  })
  if (decision) {
    spec["llmRuntime"] = { capability: "decision-only" }
    spec["capabilities"] = ["decision"]
  } else {
    const caps = ["text-generation"]
    if (coder) caps.push("code-generation")
    spec["capabilities"] = caps
  }
  return Result.succeed(e)
}

const BF16_RE = /(^|[-_.])bf16($|[-_.])/i
const FP16_RE = /(^|[-_.])fp16($|[-_.])/i
const FP8_RE = /(^|[-_.])fp8/i
const FP32_RE = /(^|[-_.])fp32($|[-_.])/i
// TS V_PRED_NAME with its negative lookahead (?![a-z0-9]) written as a consumed non-alphanumeric or the end.
const V_PRED_RE = /v[-_]?pred|768[-_]v([^a-z0-9]|$)|v2[-_.]?1[-_]768/i
const V_PRED_TAG = /^v[-_]?pred(iction)?$/i
const SCHNELL_RE = /schnell/i

const imageQuant = (p: string, stem: string): string => {
  const q = quantOf(p)
  if (q !== "") return q
  if (BF16_RE.test(stem)) return "BF16"
  if (FP16_RE.test(stem)) return "F16"
  if (FP8_RE.test(stem)) return "FP8"
  if (FP32_RE.test(stem)) return "F32"
  return "unknown"
}

/**
 * VPrediction: why a single-file checkpoint needs --prediction v ("" for an ordinary epsilon
 * model). Names and tags win over the scheduler config.
 */
export const vPrediction = (info: ModelInfo, stem: string): string => {
  if (V_PRED_RE.test(info.id) || V_PRED_RE.test(stem)) return "the name marks a v-prediction checkpoint"
  if (info.tags.some((t) => V_PRED_TAG.test(t))) return "the repository is tagged v-prediction"
  if (info.schedulerPrediction === "v") return "scheduler_config.json sets prediction_type v_prediction"
  return ""
}

const COMMERCIAL_ORDER = ["open", "conditional", "prohibited"]

const stricterStatus = (a: string, b: string): string =>
  COMMERCIAL_ORDER.indexOf(a) >= COMMERCIAL_ORDER.indexOf(b) ? a : b

/** A built-in entry's artifacts with their source made explicit. */
const templateArtifacts = (
  t: Spec,
  keep?: (a: Artifact) => boolean
): { readonly artifacts: Array<JsonObject>; readonly bytes: number } => {
  const artifacts: Array<JsonObject> = []
  let bytes = 0
  for (const a of t.artifacts) {
    if (keep !== undefined && !keep(a)) continue
    const o = artifactJson(a)
    if (!Object.hasOwn(o, "source")) o["source"] = { repositoryUrl: t.source, revision: t.repositoryRevision }
    artifacts.push(o)
    bytes += a.expectedSizeBytes
  }
  return { artifacts, bytes }
}

const capabilityIds = (t: Spec): Array<string> => t.capabilities.map((c) => c.id)

const loraEntry = (
  cat: Catalog,
  e: Entry,
  baseId: string,
  info: ModelInfo,
  first: File,
  modelId: string,
  repoName: string,
  taken: ReadonlyMap<string, string>
): HubError | undefined => {
  const profile = IMAGE_LORA_BASES[baseId]
  const t = profile === undefined ? undefined : pipelineTemplate(cat, profile.template)
  if (profile === undefined || t === undefined) {
    return HubError.of(
      `The ${profile?.label ?? ""} base model (${profile?.template ?? ""}) is missing from this LocalBase build.`
    )
  }
  const name = base(first.path)
  const owner = taken.get(name)
  const filename =
    name.includes(modelId) && (owner === undefined || owner === first.sha256) ? name : modelId + "-" + name
  const { artifacts: baseArtifacts, bytes: baseBytes } = templateArtifacts(t)
  const lora: JsonObject = {
    sourcePath: first.path,
    filename,
    expectedSizeBytes: first.size,
    sha256: first.sha256,
    role: "supplementary"
  }
  let trigger = ""
  const v = info.cardData?.["instance_prompt"]
  if (typeof v === "string") {
    const tr = trimWhitespace(v)
    if (tr !== "" && [...tr].length <= 200) trigger = tr
  }
  const spec = e.spec
  const commonCatch = spec["catch"]
  const commonNotes = spec["notes"]
  const commonStatus = typeof spec["commercialStatus"] === "string" ? spec["commercialStatus"] : ""
  spec["displayName"] = `${repoName} (${profile.label} LoRA)`
  spec["kind"] = "image"
  spec["family"] = t.family
  spec["size"] = t.size
  spec["quant"] = t.quant
  spec["storageGb"] = storageGB(first.size + baseBytes)
  spec["artifacts"] = [...baseArtifacts, lora]
  if (t.imageRuntime !== undefined) spec["imageRuntime"] = fieldJson(t, "imageRuntime")
  spec["inputModalities"] = [...t.inputModalities]
  spec["outputModalities"] = [...t.outputModalities]
  const launch: JsonObject = t.imageLaunchOptions !== undefined ? fieldJson(t, "imageLaunchOptions") : {}
  const loraOpt: JsonObject = { artifactFilename: filename, defaultStrength: 1 }
  if (trigger !== "") loraOpt["trigger"] = trigger
  launch["lora"] = loraOpt
  spec["imageLaunchOptions"] = launch
  spec["capabilities"] = capabilityIds(t)
  spec["commercialStatus"] = stricterStatus(commonStatus, t.commercialStatus)
  spec["catch"] = `${String(commonCatch)} Base model ${t.modelId}: ${t.catch}`
  let notes = `${String(commonNotes)} LoRA for ${profile.label}: sd-server applies ${filename} to the weights, VAE and encoders pinned by the ${t.modelId} entry.`
  if (trigger !== "") notes += ` The model card's trigger phrase is ${quoted(trigger)}.`
  spec["notes"] = notes
  return undefined
}

const pipelineEntry = (
  cat: Catalog,
  e: Entry,
  pipe: string,
  primary: JsonObject,
  first: File,
  repoName: string,
  stem: string
): HubError | undefined => {
  const profile = IMAGE_PIPELINES[pipe]
  const t = profile === undefined ? undefined : pipelineTemplate(cat, profile.template)
  if (
    profile === undefined ||
    t === undefined ||
    t.imageRuntime === undefined ||
    t.imageRuntime.kind === "checkpoint"
  ) {
    return HubError.of(
      `The ${profile?.label ?? ""} pipeline profile (${profile?.template ?? ""}) is missing from this LocalBase build.`
    )
  }
  const { artifacts: supplementary, bytes: suppBytes } = templateArtifacts(t, (a) => a.role === "supplementary")
  let steps = t.imageRuntime.generation.steps
  // Guidance-distilled FLUX.1 checkpoints need more than four steps.
  if (pipe === "flux1" && !SCHNELL_RE.test(repoName + " " + stem)) steps = 20
  const rt = fieldJson(t, "imageRuntime")
  const rtArtifacts = rt["artifacts"]
  const rtGeneration = rt["generation"]
  rt["artifacts"] = { ...(isJsonObject(rtArtifacts) ? rtArtifacts : {}), diffusionModel: primary["filename"] }
  rt["generation"] = { ...(isJsonObject(rtGeneration) ? rtGeneration : {}), steps }
  const notes = e.spec["notes"]
  const spec = e.spec
  spec["displayName"] = `${repoName} (${stem})`
  spec["kind"] = "image"
  spec["family"] = profile.family
  spec["size"] = profile.size
  spec["quant"] = imageQuant(first.path, stem)
  spec["storageGb"] = storageGB(first.size + suppBytes)
  spec["artifacts"] = [primary, ...supplementary]
  spec["imageRuntime"] = rt
  spec["inputModalities"] = [...t.inputModalities]
  spec["outputModalities"] = [...t.outputModalities]
  if (t.imageLaunchOptions !== undefined) spec["imageLaunchOptions"] = fieldJson(t, "imageLaunchOptions")
  spec["capabilities"] = capabilityIds(t)
  spec["notes"] =
    `${String(notes)} ${profile.label} pipeline: the VAE and text encoders are the ones pinned by the ${t.modelId} profile.`
  return undefined
}

/**
 * The pinned entry a pipeline or LoRA profile borrows its encoders, VAE and runtime profile from. A
 * template that left the built-in catalog is the pinned former entry, so discovering those
 * repositories keeps working (TS pipelineTemplate, #368).
 */
export const pipelineTemplate = (cat: Catalog, modelId: string): Spec | undefined =>
  cat.byId(modelId) ?? formerEntry(modelId)
