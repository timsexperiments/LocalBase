// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** LLM memory demand from the GGUF geometry, or a size-based fallback, and the launch shape. */
import { type Geometry, kvCacheBytes } from "../gguf/gguf.ts"
import { byModel, type Measurement } from "./measurements.ts"

/** A runtime's memory reservation per pool view. */
export interface Demand {
  readonly unifiedBytes: number
  readonly hostBytes: number
  readonly acceleratorBytes: number
  /**
   * derived (GGUF geometry), estimated (size fallback), measured (checked-in record), feed, or
   * observed (this machine's peak).
   */
  readonly confidence: string
  /** May take memory kept for the computer: nothing smaller fits beside the whole reserve. */
  readonly tight?: boolean
}

export const MIB = 2 ** 20
export const GIB = 2 ** 30

export const RUNTIME_HOST_OVERHEAD = 512 * MIB
export const ACCELERATOR_OVERHEAD = 512 * MIB
export const MINIMUM_MARGIN_BYTES = 512 * MIB
export const MINIMUM_MARGIN_RATIO = 0.1

const LLAMA_UBATCH_TOKENS = 512
const LLAMA_LIVE_EMBD_ACTIVATIONS = 4
const DECISION_LIVE_EMBD_ACTIVATION = 16
const LLAMA_SLOT_BYTES_PER_VOCAB = 16
const LLAMA_SLOT_FIXED_BYTES = 16 * MIB

/** The measured reference launch: 8K, one slot. */
export const LLM_REFERENCE_CONTEXT = 8192

/** The least whole GiB that hold bytes, never 0. */
export const wholeGb = (bytes: number): number => Math.max(1, Math.ceil(bytes / GIB))

/** What admission asks the system's memory for. */
export const systemBytes = (d: Demand, unified: boolean): number => (unified ? d.unifiedBytes : d.hostBytes)

/** The margin added to an observed peak for admission. */
export const observedMargin = (peak: number): number =>
  Math.trunc(Math.max(MINIMUM_MARGIN_BYTES, peak * MINIMUM_MARGIN_RATIO))

/** The demand of a runtime seen to peak at this footprint. */
export const observedDemand = (peak: number): Demand => {
  const b = peak + observedMargin(peak)
  return { unifiedBytes: b, hostBytes: b, acceleratorBytes: b, confidence: "observed" }
}

/** The demand, raised to what a footprint peak asks for if that is more. */
export const raisedToPeak = (d: Demand, peak: number): Demand => {
  const seen = observedDemand(peak)
  if (peak <= 0 || seen.unifiedBytes <= d.unifiedBytes) return d
  return {
    unifiedBytes: seen.unifiedBytes,
    hostBytes: Math.max(d.hostBytes, seen.hostBytes),
    acceleratorBytes: Math.max(d.acceleratorBytes, seen.acceleratorBytes),
    confidence: "observed"
  }
}

/** Geometry plus allowances for compute and slot terms. */
export interface LLMShape {
  readonly geometry: Geometry
  readonly queryHeads: number
  readonly embeddingLen: number
  readonly vocabSize: number
  readonly fromGGUF: boolean
}

const QUANT_BITS: Readonly<Record<string, number>> = {
  Q4_0: 4.55,
  Q4_K_M: 4.89,
  Q5_0: 5.54,
  Q5_K_M: 5.69,
  Q6_K: 6.56,
  Q8_0: 8.5,
  F16: 16,
  BF16: 16
}

const SIZE_RE = /(\d+(?:\.\d+)?)[\t\n\f\r ]*B/i

const parameterBillions = (size: string, weights: number, quant: string): number => {
  const m = SIZE_RE.exec(size)
  if (m !== null) return Number(m[1])
  const bpw = QUANT_BITS[quant.toUpperCase()] ?? 4.89
  return (weights * 8) / bpw / 1e9
}

/** The size-based shape when the GGUF geometry is unknown. */
export const fallbackShape = (paramsB: number): LLMShape => {
  const p = Math.max(0.1, paramsB)
  // The epsilon absorbs last-bit pow differences from V8 (32^0.4 is exactly 4 there).
  const layers = Math.ceil(16 * Math.pow(p, 0.4) - 1e-9)
  const embd = Math.round(Math.sqrt((p * 1e9) / (12 * layers)))
  return {
    geometry: {
      architecture: "llama",
      blockCount: layers,
      fullKVHeads: layers * 8,
      swaKVHeads: 0,
      slidingWindow: 0,
      keyLength: 128,
      valueLength: 128,
      swaKeyLength: 0,
      swaValueLength: 0,
      q8Compatible: true,
      recurrentBytesPerSlot: 0,
      contextLength: 0,
      decisionType: ""
    },
    queryHeads: Math.max(1, Math.round(embd / 128)),
    embeddingLen: embd,
    vocabSize: 152064,
    fromGGUF: false
  }
}

/** Prefers the file's geometry; compute terms keep the fallback's allowances. */
export const resolveShape = (size: string, quant: string, weights: number, g: Geometry | undefined): LLMShape => {
  const s = fallbackShape(parameterBillions(size, weights, quant))
  return g === undefined ? s : { ...s, geometry: g, fromGGUF: true }
}

/** The shape that drives the estimate and record matching. */
export interface LLMLaunch {
  readonly ctxTokens: number
  readonly slots: number
  readonly cacheTypeK: string
  readonly cacheTypeV: string
  readonly promptCacheBytes: number
  readonly decision: boolean
}

export const llmLaunch = (l: Partial<LLMLaunch>): LLMLaunch => ({
  ctxTokens: 0,
  slots: 0,
  cacheTypeK: "",
  cacheTypeV: "",
  promptCacheBytes: 0,
  decision: false,
  ...l
})

/** llama.cpp's normalization with --no-kv-unified. */
export const contextPerSequence = (ctx: number, slots: number): number => {
  const padded = Math.trunc((ctx + 255) / 256) * 256
  const per = Math.trunc(padded / slots)
  return Math.trunc((per + 255) / 256) * 256
}

/** The KV cache, compute buffer and slot state of a launch. */
export const llmTerms = (
  shape: LLMShape,
  l: LLMLaunch
): { readonly kv: number; readonly compute: number; readonly slotState: number } => {
  const slots = Math.max(1, l.slots)
  const kv = l.decision ? 0 : kvCacheBytes(shape.geometry, l.ctxTokens, slots, l.cacheTypeK, l.cacheTypeV)
  const compute = l.decision
    ? contextPerSequence(l.ctxTokens, slots) * 4 * DECISION_LIVE_EMBD_ACTIVATION * shape.embeddingLen
    : LLAMA_UBATCH_TOKENS * 4 * (shape.vocabSize + LLAMA_LIVE_EMBD_ACTIVATIONS * shape.embeddingLen)
  const slotState = slots * (shape.vocabSize * LLAMA_SLOT_BYTES_PER_VOCAB + LLAMA_SLOT_FIXED_BYTES)
  return { kv, compute, slotState }
}

/** With flash attention on. */
export const estimateLLM = (weights: number, shape: LLMShape, l: LLMLaunch): Demand => {
  const { kv, compute, slotState } = llmTerms(shape, l)
  return {
    acceleratorBytes: weights + kv + compute + ACCELERATOR_OVERHEAD,
    hostBytes: weights + RUNTIME_HOST_OVERHEAD + kv + l.promptCacheBytes + slotState,
    unifiedBytes: weights + kv + compute + slotState + l.promptCacheBytes + RUNTIME_HOST_OVERHEAD,
    confidence: shape.fromGGUF ? "derived" : "estimated"
  }
}

/**
 * What an LLM launch holds in system memory beyond the file and its KV cache: the runtime, the
 * prompt cache and the slot state.
 */
export const hostExtraBytes = (shape: LLMShape, l: LLMLaunch): number =>
  RUNTIME_HOST_OVERHEAD + l.promptCacheBytes + llmTerms(shape, l).slotState

const roundUp = (b: number, g: number): number => Math.trunc((b + g - 1) / g) * g

/** measuredDemand with the per-kind overhead and rounding. */
export const measuredDemandWith = (
  r: Measurement,
  artifactBytes: number,
  promptCache: number,
  overhead: number,
  rounding: number
): Demand => {
  const raw = r.backendAcceleratorBytes + overhead
  const acc = rounding > 0 ? roundUp(raw, rounding) : raw
  const host = Math.max(r.peakRssBytes, r.hostBufferBytes, artifactBytes)
  return {
    acceleratorBytes: acc,
    hostBytes: host + promptCache,
    unifiedBytes: Math.max(raw + r.hostBufferBytes, host, r.systemDeltaBytes) + promptCache,
    confidence: "measured"
  }
}

export const measuredDemand = (r: Measurement, artifactBytes: number, promptCache: number): Demand =>
  measuredDemandWith(r, artifactBytes, promptCache, ACCELERATOR_OVERHEAD, 0)

/** The observed-memory key: `ctx=N;slots=N;kv=K/V`. */
export const launchShape = (l: LLMLaunch): string =>
  `ctx=${l.ctxTokens};slots=${l.slots};kv=${l.cacheTypeK}/${l.cacheTypeV}`

/** The measured demand when this exact shape was measured. */
export const measuredLLMDemand = (modelId: string, l: LLMLaunch, artifactBytes: number): Demand | undefined => {
  const m = byModel("llm", modelId)
  if (
    m === undefined ||
    m.shape.ctxTokens !== l.ctxTokens ||
    m.shape.slots !== l.slots ||
    m.shape.cacheTypeK !== l.cacheTypeK ||
    m.shape.cacheTypeV !== l.cacheTypeV
  ) {
    return undefined
  }
  return measuredDemand(m, artifactBytes, l.promptCacheBytes)
}

export { roundUp }
