// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The llama-server launch plan: context, parallel slots, KV cache type, admission demand, arguments
 * and the context budget a /v1/models entry explains. Pure: the caller reads the GGUF geometry.
 */
import { join } from "node:path"
import { catalogGeometry } from "../catalog/geometry.ts"
import { type Spec, isDecision, isEmbedding, primary, projector, totalArtifactBytes } from "../catalog/spec.ts"
import { usesReferenceMeasurements } from "../catalog/spec.ts"
import { type Geometry, kvCacheBytes, readGeometrySync } from "../gguf/gguf.ts"
import {
  contextPerSequence,
  type Demand,
  estimateLLM,
  GIB,
  hostExtraBytes,
  type LLMLaunch,
  measuredLLMDemand,
  MIB,
  raisedToPeak,
  resolveShape
} from "../memory/estimate.ts"
import type { Plan as Placement, Request as PlacementRequest } from "../placement/placement.ts"
import type { Config } from "../store/config.ts"
import type { ObservedPeak } from "../store/records.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { failure, type RuntimeError } from "./errors.ts"
import { atoi, fileExists, fileSize } from "./files.ts"

export const MAX_PARALLEL_SLOTS = 4
export const MIN_CONTEXT_PER_SLOT = 2048
const RESERVED_RUNTIME_GB = 2
const CONTEXT_GB_PER_8K = 0.5
const PARALLEL_SLOT_OVERHEAD_GB = 0.5
/** A decision model's per-slot context cap: the whole prompt is one micro-batch, so compute grows with it. */
export const DECISION_CONTEXT_TOKENS = 8192
export const PROMPT_CACHE_RAM_MIB = 2048
export const DEFAULT_KV_CACHE_TYPE = "q8_0"

/** The resolved slot allocation. */
export interface Parallel {
  slots: number
  /** The setting, where the context has no room for that many. */
  asked?: number
  isAuto: boolean
  contextPerSlot: number
}

/** The most slots that each get the least context from this much; one for a smaller context. */
export const slotsWithin = (ctx: number): number =>
  Math.max(1, Math.min(MAX_PARALLEL_SLOTS, Math.trunc(ctx / MIN_CONTEXT_PER_SLOT)))

/** `kvGB`, when given, is the KV cache in GiB for s slots. */
export const allocateParallel = (
  setting: string,
  memoryGB: number,
  modelGB: number,
  ctx: number,
  kvGB?: (slots: number) => number
): Parallel | RuntimeError => {
  if (ctx < 1) return failure("context size must be at least 1 token")
  if (setting !== "auto") {
    const n = atoi(setting)
    if (n === undefined || n < 1 || n > MAX_PARALLEL_SLOTS) return failure(`invalid parallel slots ${quoted(setting)}`)
    const slots = Math.min(n, slotsWithin(ctx))
    return { slots, ...(slots < n ? { asked: n } : {}), isAuto: false, contextPerSlot: Math.trunc(ctx / slots) }
  }
  const ctxSlots = slotsWithin(ctx)
  if (memoryGB <= 0 || modelGB < 0) return { slots: 1, isAuto: true, contextPerSlot: ctx }
  const avail = memoryGB - modelGB - RESERVED_RUNTIME_GB
  let memSlots = 1
  for (let s = MAX_PARALLEL_SLOTS; s > 1; s--) {
    const ctxGB = kvGB !== undefined ? kvGB(s) : (ctx / 8192) * CONTEXT_GB_PER_8K
    if (avail - ctxGB >= s * PARALLEL_SLOT_OVERHEAD_GB) {
      memSlots = s
      break
    }
  }
  const slots = Math.min(ctxSlots, memSlots)
  return { slots, isAuto: true, contextPerSlot: Math.trunc(ctx / slots) }
}

/** The leading digits of a model size such as "3.5B", with at most one dot. */
const leadingNumber = (s: string): string => {
  let end = 0
  let dot = false
  while (end < s.length) {
    const c = s[end]!
    if (c >= "0" && c <= "9") end++
    else if (c === "." && !dot) {
      dot = true
      end++
    } else break
  }
  return s.slice(0, end)
}

const parseLeading = (s: string): number | undefined => (s === "" || s === "." ? undefined : Number(s))

export const recommendedContext = (spec: Spec | undefined, memoryGB: number): number => {
  if (spec === undefined) return memoryGB >= 32 ? 32768 : 8192
  const p = parseLeading(leadingNumber(spec.size))
  if (p === undefined) return 8192
  const avail = (memoryGB - spec.storageGb) * 0.8 - 4.0
  if (avail <= 0) return 4096
  const c = avail / (p * 8e-6)
  let rec = 4096
  for (const b of [4096, 8192, 16384, 24576, 32768, 49152, 65536, 98304, 131072]) if (b <= c) rec = b
  const older =
    spec.family.toLowerCase().includes("phi-3") ||
    spec.modelId.includes("llama-3.2-") ||
    spec.modelId.includes("llama-3-8b")
  const maxCtx = older ? 8192 : 131072
  let out = Math.min(rec, maxCtx)
  if (spec.contextWindowTokens !== undefined) out = Math.min(out, spec.contextWindowTokens)
  return out
}

/** The automatic context where only the CPU can run a model. */
export const cpuContextCeiling = (memoryGB: number): number =>
  memoryGB <= 8 ? 4096 : memoryGB <= 16 ? 16384 : memoryGB <= 32 ? 32768 : 65536

/** The automatic slot count where only the CPU can run a model. */
export const cpuSlots = (memoryGB: number): number => (memoryGB <= 16 ? 1 : memoryGB <= 32 ? 2 : MAX_PARALLEL_SLOTS)

/** The `context_budget` object in /v1/models. */
export interface ContextBudget {
  mode: string
  configured_ceiling: number
  recommended_max: number
  process_override: number | null
  model_context_window: number | null
  training_context: number | null
  launch_context: number
  parallel_slots: number
  effective_context: number
  reasons: Array<string>
}

/** A launch that needs less memory: no prompt cache, and with ctx, that much context in one slot. */
export interface Reduction {
  readonly ctx?: number
}

const REDUCED_CONTEXTS = [32768, 16384, 8192]

/** What to give up, least first, before a plan is refused for memory. A context someone fixed stays. */
export const reductionsOf = (plan: LLMPlan, contextIsFixed: boolean): ReadonlyArray<Reduction> => {
  if (plan.embedding || plan.decision) return []
  const contexts = contextIsFixed ? [] : REDUCED_CONTEXTS.filter((ctx) => ctx < plan.launch.ctxTokens)
  return [{}, ...contexts.map((ctx) => ({ ctx }))]
}

/** Everything needed to launch and admit llama-server. */
export interface LLMPlan {
  modelId: string
  modelPath: string
  projectorPath: string
  host: string
  port: number
  ctxSize: number
  parallel: Parallel
  embedding: boolean
  pooling: string
  decision: boolean
  kvType: string
  promptCacheMiB: number
  geometry: Geometry | undefined
  artifactBytes: number
  demand: Demand
  budget: ContextBudget
  launch: LLMLaunch
  /** Made smaller than configured, for want of memory. */
  reduced: boolean
  /** The CPU/GPU split resolved for this load; undefined without placement planning. */
  placement: Placement | undefined
  /** When the placement was resolved (epoch ms), 0 without one. */
  placedAt: number
  /** Asks the backend for the lines the placement check reads. */
  logPlacement: boolean
  /** The stored choice the placement was resolved from. */
  placementRequest: PlacementRequest | undefined
}

/** Config and host facts for planLLM. */
export interface PlanInput {
  readonly config: Config
  /** undefined for an uncatalogued file */
  readonly spec?: Spec | undefined
  readonly modelId: string
  readonly modelsDir: string
  readonly memoryGB: number
  /** Nothing here can take layers, so a chat model gets a launch scaled to memory. */
  readonly cpuOnly?: boolean | undefined
  /** serve --ctx-size; 0 = none */
  readonly ctxOverride?: number | undefined
  readonly port: number
  /** Reads the GGUF geometry; false skips file reads (listing). */
  readonly readHeader?: boolean | undefined
  /** Used instead of reading the header. */
  readonly geometry?: Geometry | undefined
  /** Replaces the catalog's primary file (serve --llm-model-file). */
  readonly modelFile?: string | undefined
  /** For a model without a catalog entry (imports): its task, projector path and weight bytes. */
  readonly task?: string | undefined
  readonly projector?: string | undefined
  readonly artifactBytes?: number | undefined
  readonly reduction?: Reduction | undefined
}

export const fmtInt = (n: number): string => {
  let s = String(n)
  for (let i = s.length - 3; i > 0; i -= 3) s = s.slice(0, i) + "," + s.slice(i)
  return s
}

/** What the plan takes from the catalog entry, or for an uncatalogued file from the input. */
const modelFacts = (input: PlanInput) => {
  const spec = input.spec
  let modelFile = `${input.modelId}.gguf`
  if (spec === undefined && fileExists(join(input.modelsDir, `${input.modelId}.bin`))) {
    modelFile = `${input.modelId}.bin`
  }
  let artifactBytes = 0
  let embedding = false
  let decision = false
  let pooling = ""
  let projectorPath = ""
  if (spec !== undefined) {
    modelFile = primary(spec)?.filename ?? ""
    artifactBytes = totalArtifactBytes(spec)
    embedding = isEmbedding(spec)
    decision = isDecision(spec)
    if (embedding) pooling = spec.llmRuntime?.pooling ?? ""
    const a = projector(spec)
    if (a !== undefined) {
      const path = join(input.modelsDir, a.filename)
      if (fileExists(path)) projectorPath = path
    }
  }
  if (input.modelFile !== undefined && input.modelFile !== "") modelFile = input.modelFile
  if (spec === undefined) {
    embedding = input.task === "embeddings"
    decision = input.task === "decision"
    artifactBytes = input.artifactBytes ?? 0
    if (input.projector !== undefined && input.projector !== "" && fileExists(input.projector)) {
      projectorPath = input.projector
    }
  }
  const modelPath = join(input.modelsDir, modelFile)
  if (artifactBytes === 0) artifactBytes = fileSize(modelPath)
  return { modelPath, artifactBytes, embedding, decision, pooling, projectorPath }
}

interface BudgetInput {
  readonly cfg: Config
  readonly spec: Spec | undefined
  readonly geometry: Geometry | undefined
  readonly decision: boolean
  readonly ctxOverride: number
  readonly recommended: number
  /** The context asked for, before and after the model's advertised window. */
  readonly preWindow: number
  readonly window: number
  readonly ctxSize: number
  readonly par: Parallel
}

const contextBudget = (input: BudgetInput): ContextBudget => {
  const { cfg, spec, geometry, decision, ctxOverride, recommended, preWindow, window, ctxSize, par } = input
  const b: ContextBudget = {
    mode: cfg.ctxMode,
    configured_ceiling: cfg.ctxSize,
    recommended_max: recommended,
    process_override: null,
    model_context_window: null,
    training_context: null,
    launch_context: ctxSize,
    parallel_slots: par.slots,
    effective_context: 0,
    reasons: []
  }
  if (ctxOverride > 0) {
    b.process_override = ctxOverride
    b.reasons.push(
      `Process override (--ctx-size/LOCALBASE_CTX_SIZE) set the launch context to ${fmtInt(ctxOverride)}; it does not persist across managed service restarts.`
    )
  } else if (cfg.ctxMode !== "explicit" && recommended < cfg.ctxSize) {
    b.reasons.push(
      `Context mode "auto" reduced the ${fmtInt(cfg.ctxSize)} ceiling to the memory-safe recommendation of ${fmtInt(recommended)}; run "local-base configure --ctx-mode explicit" to launch at the ceiling.`
    )
  } else if (cfg.ctxMode === "explicit" && cfg.ctxSize > recommended) {
    b.reasons.push(
      `Context mode "explicit" launches at ${fmtInt(cfg.ctxSize)}, above the memory-safe recommendation of ${fmtInt(recommended)}.`
    )
  }
  if (spec?.contextWindowTokens !== undefined) {
    const w = spec.contextWindowTokens
    b.model_context_window = w
    if (w < preWindow) {
      b.reasons.push(`The model's advertised context window caps the launch context at ${fmtInt(w)}.`)
    }
  }
  if (decision && DECISION_CONTEXT_TOKENS * par.slots < window) {
    b.reasons.push(
      `Decision models evaluate a prompt as one micro-batch, so each slot is capped at ${fmtInt(DECISION_CONTEXT_TOKENS)} tokens to bound the compute buffer.`
    )
  }
  if (par.asked !== undefined) {
    b.reasons.push(
      `parallel = ${par.asked} needs ${fmtInt(par.asked * MIN_CONTEXT_PER_SLOT)} tokens of context, ${fmtInt(MIN_CONTEXT_PER_SLOT)} for each request; with ${fmtInt(window)}, ${par.slots} run${par.slots === 1 ? "s" : ""} at once.`
    )
  }
  const perSlot = contextPerSequence(ctxSize, par.slots)
  if (par.slots > 1) {
    const auto = par.isAuto ? " (parallel = auto)" : ""
    b.reasons.push(
      `${par.slots} parallel slots${auto} divide the ${fmtInt(ctxSize)} launch context into ${fmtInt(perSlot)} tokens per request; set parallel = 1 to give a single request the full context.`
    )
  }
  b.effective_context = perSlot
  if (geometry !== undefined && geometry.contextLength > 0) {
    const t = geometry.contextLength
    b.training_context = t
    if (t < perSlot) {
      b.reasons.push(`The model file's training context limits each request to ${fmtInt(t)} tokens.`)
      b.effective_context = t
    }
  }
  return b
}

/** From the file, or for a catalog model that isn't downloaded, what its file is known to hold. */
const headerGeometry = (modelPath: string, spec: Spec | undefined): Geometry | undefined =>
  readGeometrySync(modelPath) ?? (spec === undefined || fileExists(modelPath) ? undefined : catalogGeometry(spec))

export const planLLM = (input: PlanInput): LLMPlan | RuntimeError => {
  const spec = input.spec
  const cfg = input.config
  const ctxOverride = input.ctxOverride ?? 0
  const { modelPath, artifactBytes, embedding, decision, pooling, projectorPath } = modelFacts(input)
  const geometry = input.geometry ?? (input.readHeader === true ? headerGeometry(modelPath, spec) : undefined)

  // Context: override > explicit ceiling > min(recommended, ceiling).
  let recommended = recommendedContext(spec, input.memoryGB)
  const scaled = input.cpuOnly === true && !embedding && !decision
  if (scaled) recommended = Math.min(recommended, cpuContextCeiling(input.memoryGB))
  let ctx = Math.min(recommended, cfg.ctxSize)
  if (cfg.ctxMode === "explicit") ctx = cfg.ctxSize
  if (ctxOverride > 0) ctx = ctxOverride
  const reducedCtx = input.reduction?.ctx
  if (reducedCtx !== undefined) ctx = Math.min(ctx, reducedCtx)
  const preWindow = ctx
  let window = ctx
  if (spec?.contextWindowTokens !== undefined) window = Math.min(ctx, spec.contextWindowTokens)

  const kvType = embedding || geometry === undefined || !geometry.q8Compatible ? "f16" : DEFAULT_KV_CACHE_TYPE
  const promptCacheMiB = !embedding && !decision && input.reduction === undefined ? PROMPT_CACHE_RAM_MIB : 0
  let kvGB: ((s: number) => number) | undefined
  if (decision) kvGB = () => 0
  else if (geometry !== undefined) kvGB = (s) => kvCacheBytes(geometry, window, s, kvType, kvType) / GIB
  const allocated = allocateParallel(
    reducedCtx === undefined ? cfg.parallel : "1",
    input.memoryGB,
    artifactBytes / GIB,
    window,
    kvGB
  )
  if (allocated instanceof Error) return allocated
  const par = allocated
  if (scaled && par.isAuto) {
    par.slots = Math.min(par.slots, cpuSlots(input.memoryGB))
    par.contextPerSlot = Math.trunc(window / par.slots)
  }
  let ctxSize = window
  if (decision) {
    ctxSize = Math.min(window, DECISION_CONTEXT_TOKENS * par.slots)
    par.contextPerSlot = Math.min(par.contextPerSlot, DECISION_CONTEXT_TOKENS)
  }
  const launch: LLMLaunch = {
    ctxTokens: ctxSize,
    slots: par.slots,
    cacheTypeK: kvType,
    cacheTypeV: kvType,
    promptCacheBytes: promptCacheMiB * MIB,
    decision
  }

  // Estimate, replaced by a measurement at the exact shape for qualified entries.
  let demand = estimateLLM(
    artifactBytes,
    resolveShape(spec?.size ?? "", spec?.quant ?? "", artifactBytes, geometry),
    launch
  )
  if (spec !== undefined && spec.kind === "llm" && usesReferenceMeasurements(spec)) {
    const d = measuredLLMDemand(spec.modelId, launch, artifactBytes)
    if (d !== undefined) demand = d
  }

  const b = contextBudget({ cfg, spec, geometry, decision, ctxOverride, recommended, preWindow, window, ctxSize, par })
  if (reducedCtx !== undefined) {
    b.reasons.push(
      `Too little memory was free, so this load has ${fmtInt(b.effective_context)} tokens of context. It gets its usual context back once enough memory is free.`
    )
  }
  return {
    modelId: input.modelId,
    modelPath,
    projectorPath,
    host: backendHost(cfg.llmHost),
    port: input.port,
    ctxSize,
    parallel: par,
    embedding,
    pooling,
    decision,
    kvType,
    promptCacheMiB,
    geometry,
    artifactBytes,
    demand,
    budget: b,
    launch,
    reduced: input.reduction !== undefined,
    placement: undefined,
    placedAt: 0,
    logPlacement: false,
    placementRequest: undefined
  }
}

/**
 * What placement counts beside the model's file: the KV cache, and what a load on the CPU also holds. undefined
 * for a load that isn't placed: an embedding model's, or one without readable geometry.
 */
export const placedBeside = (plan: LLMPlan, spec: Spec | undefined) => {
  const { geometry, launch, artifactBytes } = plan
  if (plan.embedding || geometry === undefined || geometry.blockCount === 0) return undefined
  return {
    layers: geometry.blockCount,
    kv: kvCacheBytes(geometry, launch.ctxTokens, Math.max(1, launch.slots), launch.cacheTypeK, launch.cacheTypeV),
    hostExtraBytes: hostExtraBytes(resolveShape(spec?.size ?? "", spec?.quant ?? "", artifactBytes, geometry), launch)
  }
}

export const planArgs = (p: LLMPlan, darwinArm64: boolean): Array<string> => {
  const a = [
    "-m",
    p.modelPath,
    "--host",
    p.host,
    "--port",
    String(p.port),
    "-c",
    String(p.ctxSize),
    "--parallel",
    String(p.parallel.slots),
    "--no-kv-unified"
  ]
  if (p.projectorPath !== "") a.push("--mmproj", p.projectorPath)
  if (p.decision) {
    const per = String(contextPerSequence(p.ctxSize, p.parallel.slots))
    a.push("-b", per, "-ub", per, "--flash-attn", "on")
  } else if (p.embedding) {
    a.push("--embedding")
    if (p.pooling !== "") a.push("--pooling", p.pooling) // imported models: the GGUF header decides
    if (darwinArm64) a.push("--flash-attn", "auto")
  } else {
    a.push("--jinja")
    // On a Mac this crashes the first chat with no layers on the GPU.
    if (!(darwinArm64 && p.placement !== undefined && p.placement.gpuLayers === 0)) a.push("--embeddings")
    a.push("--flash-attn", "on")
  }
  a.push("--cache-type-k", p.kvType, "--cache-type-v", p.kvType, "--cache-ram", String(p.promptCacheMiB))
  if (!p.embedding && !p.decision) a.push("--cache-reuse", "256", "--metrics")
  if (p.placement !== undefined) a.push(...p.placement.args) // --n-cpu-moe / -ngl
  if (p.logPlacement) a.push("-lv", "4") // the startup check reads lines printed only from this level
  return a
}

/** This process runs on Apple Silicon. */
export const darwinArm64 = (): boolean => process.platform === "darwin" && process.arch === "arm64"

/** Keeps unauthenticated backends on loopback (wildcards included). */
export const backendHost = (host: string): string => {
  let h = host.trim()
  if (h.replace(/\.$/, "").toLowerCase() === "localhost") return h
  h = h.replace(/^\[/, "").replace(/\]$/, "")
  h = h.split("%", 2)[0] ?? ""
  if (h.toLowerCase() === "::1") return "::1"
  const parts = h.split(".")
  if (parts.length === 4 && parts[0] === "127") {
    const ok = parts.every((x) => {
      const n = atoi(x)
      return n !== undefined && n >= 0 && n <= 255
    })
    if (ok) return h
  }
  return "127.0.0.1"
}

/**
 * What a chat model was seen to need at this launch shape. Peaks are kept only for launches with a prompt cache,
 * so a reduced plan, which has none, leaves it out.
 */
export const raiseToChatPeak = (
  d: Demand,
  peaks: ReadonlyArray<ObservedPeak>,
  shape: string,
  reduced: boolean
): Demand => {
  const seen = peaks.find((p) => p.method === "footprint" && p.launchShape === shape)?.peakBytes ?? 0
  return raisedToPeak(d, reduced ? seen - PROMPT_CACHE_RAM_MIB * 2 ** 20 : seen)
}

/**
 * The launch shape a media backend's peaks are kept under. Peaks recorded before backends were told
 * apart are under "default".
 */
export const mediaShape = (backendId: string): string => `backend=${backendId}`

/**
 * What a media backend has been seen to need. It only ever raises the estimate, to the highest peak seen.
 */
export const raiseToObserved = (d: Demand, peaks: ReadonlyArray<ObservedPeak>, shape: string): Demand => {
  let high = 0
  for (const p of peaks) {
    if (p.method === "footprint" && (p.launchShape === shape || p.launchShape === "default") && p.peakBytes > high) {
      high = p.peakBytes
    }
  }
  return raisedToPeak(d, high)
}
