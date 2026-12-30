// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Catalog models' memory: estimates per kind at the reference launch, checked-in measurements and
 * feed peaks.
 */
import type { MemoryPeak } from "../catalog/annotations.ts"
import { isStableDiffusion1, largestImagePixels } from "../catalog/imageSizes.ts"
import { usesReferenceMeasurements } from "../catalog/spec.ts"
import { artifactSize, isDecision, isEmbedding, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import type { Geometry } from "../gguf/gguf.ts"
import {
  ACCELERATOR_OVERHEAD,
  type Demand,
  estimateLLM,
  GIB,
  launchShape,
  LLM_REFERENCE_CONTEXT,
  type LLMLaunch,
  type LLMShape,
  llmTerms,
  measuredDemandWith,
  measuredLLMDemand,
  MIB,
  resolveShape,
  roundUp,
  RUNTIME_HOST_OVERHEAD
} from "./estimate.ts"
import { byModel, type Measurement } from "./measurements.ts"

const WHISPER_TEXT_CTX = 448
const WHISPER_AUDIO_CTX = 1500
const WHISPER_DECODERS = 5
const WHISPER_LIVE_ENCODER_ACTS = 10
const WHISPER_ACCELERATOR_OH = 128 * MIB
const TTS_CONTEXT_TOKENS = 2048 // SPEECH_CONTEXT_TOKENS
const TTS_CODEC_BYTES = 1 * GIB
const TTS_PROJECTOR_COPIES = 2
const KOKORO_SESSION_BYTES = 512 * MIB
const DIFFUSION_ACT_PER_TOKEN_DIM = 48
const VAE_LIVE_FEATURE_MAPS = 13
const SDXL_VAE_LIVE_FEATURE_MAPS = 15
const IMAGE_VAE_CHANNELS = 128
const TEXT_ENCODER_COMPUTE_BYTES = 256 * MIB
const VIDEO_VAE_CHUNK_FRAMES = 4
const WAN_VAE_CHANNELS = 96
const TAE_CHANNELS = 64
const TAE_LIVE_FEATURE_MAPS = 15
const WAN_VAE_LIVE_FEATURE_MAPS = 23
const VIDEO_ACCELERATOR_ROUNDING = 256 * MIB

const estimated = (acc: number, host: number, unified: number, confidence: string): Demand => ({
  acceleratorBytes: acc,
  hostBytes: host,
  unifiedBytes: unified,
  confidence
})

const isKokoro = (s: Spec) => s.ttsRuntime?.kind === "kokoro"

const whisperShapeFor = (
  s: Spec
): { readonly decoderLayers: number; readonly heads: number; readonly state: number } => {
  const size = s.size.toLowerCase()
  switch (size.endsWith(".en") ? size.slice(0, -3) : size) {
    case "tiny":
      return { decoderLayers: 4, heads: 6, state: 384 }
    case "base":
      return { decoderLayers: 6, heads: 8, state: 512 }
    case "small":
      return { decoderLayers: 12, heads: 12, state: 768 }
    case "medium":
      return { decoderLayers: 24, heads: 16, state: 1024 }
  }
  const turbo = s.artifacts.some((a) => /turbo/i.test(a.filename))
  return { decoderLayers: turbo ? 4 : 32, heads: 20, state: 1280 }
}

/** whisper-server KV (decoder self + cross) and encoder compute. */
export const estimateSTT = (s: Spec): Demand => {
  const w = totalArtifactBytes(s)
  const sh = whisperShapeFor(s)
  const selfKV = WHISPER_DECODERS * sh.decoderLayers * WHISPER_TEXT_CTX * sh.state * 2 * 2
  const crossKV = sh.decoderLayers * WHISPER_AUDIO_CTX * sh.state * 2 * 2
  const compute =
    WHISPER_AUDIO_CTX * WHISPER_AUDIO_CTX * sh.heads * 4 + WHISPER_AUDIO_CTX * sh.state * 4 * WHISPER_LIVE_ENCODER_ACTS
  const kv = selfKV + crossKV
  return estimated(
    w + kv + compute + WHISPER_ACCELERATOR_OH,
    w + RUNTIME_HOST_OVERHEAD,
    w + kv + compute + RUNTIME_HOST_OVERHEAD,
    "derived"
  )
}

/**
 * The Qwen3-TTS talker (f16 KV at the speech context), the projector loaded twice and the codec,
 * all in one process. Kokoro is CPU only.
 */
export const estimateTTS = (s: Spec, talker: Geometry | undefined): Demand => {
  if (isKokoro(s)) {
    const total = totalArtifactBytes(s) + KOKORO_SESSION_BYTES + RUNTIME_HOST_OVERHEAD
    return estimated(0, total, total, "estimated")
  }
  const projector = s.ttsRuntime === undefined ? 0 : artifactSize(s, s.ttsRuntime.projectorArtifactFilename)
  const weights = totalArtifactBytes(s) - projector
  const shape = resolveShape(s.size, s.quant, weights, talker)
  const { kv, compute } = llmTerms(shape, {
    ctxTokens: TTS_CONTEXT_TOKENS,
    slots: 1,
    cacheTypeK: "f16",
    cacheTypeV: "f16",
    promptCacheBytes: 0,
    decision: false
  })
  const total = weights + projector * TTS_PROJECTOR_COPIES + kv + compute + TTS_CODEC_BYTES + RUNTIME_HOST_OVERHEAD
  return estimated(total, total, total, "estimated")
}

const attentionActivation = (tokens: number, heads: number, width: number, flash: boolean): number =>
  (flash ? 0 : tokens * tokens * heads * 4) + tokens * width * DIFFUSION_ACT_PER_TOKEN_DIM

interface ImageFamily {
  readonly pixels: number
  readonly tokens: number
  readonly heads: number
  readonly width: number
  readonly vaeMaps: number
}

/** A picture model, as far as its family and size say what it needs. */
type Picture = Pick<Spec, "family"> & Partial<Pick<Spec, "size" | "imageRuntime">>

const imageFamilyFor = (s: Picture): ImageFamily => {
  const mega = 1024 * 1024
  const kind = s.imageRuntime?.kind
  if (kind === "diffusion-flux1" || /^flux.?1/i.test(s.family)) {
    return { pixels: mega, tokens: 4096 + 256, heads: 24, width: 3072, vaeMaps: VAE_LIVE_FEATURE_MAPS }
  }
  if (kind === "diffusion-qwen3" || /^(flux.?2|z.?image)/i.test(s.family)) {
    if (/z.?image/i.test(s.family)) {
      return { pixels: mega, tokens: 4096 + 512, heads: 30, width: 3840, vaeMaps: VAE_LIVE_FEATURE_MAPS }
    }
    if (s.size === undefined || /9b/i.test(s.size)) {
      return { pixels: mega, tokens: 4096 + 512, heads: 32, width: 4096, vaeMaps: VAE_LIVE_FEATURE_MAPS }
    }
    return { pixels: mega, tokens: 4096 + 512, heads: 24, width: 3072, vaeMaps: VAE_LIVE_FEATURE_MAPS }
  }
  if (s.family.toLowerCase().includes("xl")) {
    return { pixels: mega, tokens: 4096, heads: 10, width: 640, vaeMaps: SDXL_VAE_LIVE_FEATURE_MAPS }
  }
  if (s.family === "Stable-Diffusion-3") {
    return { pixels: mega, tokens: 4096 + 512, heads: 38, width: 2432, vaeMaps: VAE_LIVE_FEATURE_MAPS }
  }
  const pixels = largestImagePixels(s)
  // An unknown family is planned like Stable Diffusion at the largest size, which needs the most of all.
  const vaeMaps = isStableDiffusion1(s) ? VAE_LIVE_FEATURE_MAPS : SDXL_VAE_LIVE_FEATURE_MAPS
  return { pixels, tokens: pixels / 64, heads: 8, width: 320, vaeMaps }
}

const imageFlash = (s: Spec) => s.imageLaunchOptions?.diffusionFlashAttention === true

/** Weights, of which hostOnly bytes stay off the GPU, plus the largest stage: attention, untiled VAE decode or text encoder. */
const pictureDemand = (s: Picture, weights: number, hostOnly: number, flash: boolean): Demand => {
  const f = imageFamilyFor(s)
  const activation = attentionActivation(f.tokens, f.heads, f.width, flash)
  const vae = f.pixels * IMAGE_VAE_CHANNELS * 4 * f.vaeMaps
  const compute = Math.max(activation, vae, TEXT_ENCODER_COMPUTE_BYTES)
  return estimated(
    weights - hostOnly + compute + ACCELERATOR_OVERHEAD,
    weights + RUNTIME_HOST_OVERHEAD,
    weights + compute + RUNTIME_HOST_OVERHEAD,
    "derived"
  )
}

/** sd-server's demand for a catalog model; flux1 keeps its encoders on the host. */
export const estimateImage = (s: Spec): Demand => {
  const rt = s.imageRuntime
  const hostOnly =
    rt !== undefined && rt.kind === "diffusion-flux1"
      ? artifactSize(s, rt.artifacts.clipL) + artifactSize(s, rt.artifacts.t5xxl)
      : 0
  return pictureDemand(s, totalArtifactBytes(s), hostOnly, imageFlash(s))
}

/** sd-server's demand for an imported picture model, a family ("" for an unknown one) and its weights. */
export const estimateImportedImage = (family: string, weights: number): Demand => ({
  ...pictureDemand({ family }, weights, 0, false),
  confidence: "estimated"
})

interface VideoFamily {
  readonly spatial: number
  readonly temporal: number
  readonly heads: number
  readonly width: number
}

const videoFamilyFor = (s: Spec): VideoFamily => {
  const id = s.modelId.toLowerCase()
  if (id.startsWith("ltx")) return { spatial: 32, temporal: 8, heads: 32, width: 4096 }
  if (id.startsWith("hunyuan")) return { spatial: 16, temporal: 4, heads: 16, width: 2048 }
  if (id.includes("5b")) return { spatial: 32, temporal: 4, heads: 24, width: 3072 }
  if (id.includes("14b")) return { spatial: 16, temporal: 4, heads: 40, width: 5120 }
  return { spatial: 16, temporal: 4, heads: 12, width: 1536 }
}

const ceilDiv = (a: number, b: number) => Math.ceil(a / b)

/** The patchified latent token count of a clip. */
const videoLatentTokens = (f: VideoFamily, width: number, height: number, frames: number): number =>
  ceilDiv(width, f.spatial) * ceilDiv(height, f.spatial) * (1 + ceilDiv(frames - 1, f.temporal))

/**
 * sd-server video demand at the qualification bounds; with --offload-to-cpu only the largest
 * stage is resident on the accelerator.
 */
export const estimateVideo = (s: Spec): Demand => {
  const f = videoFamilyFor(s)
  const rt = s.videoRuntime
  let width = 832
  let height = 480
  let frames = 81
  let flash = true
  let offload = false
  if (rt !== undefined) {
    const q = rt.qualification
    width = q.maxWidth
    height = q.maxHeight
    frames = q.maxFrames
    flash = q.launchOptions.diffusionFlashAttention
    offload = q.launchOptions.cpuOffload
  }
  const activation = attentionActivation(videoLatentTokens(f, width, height, frames), f.heads, f.width, flash)
  const tae = rt !== undefined && rt.artifacts.decoder.kind === "tae"
  const channels = tae ? TAE_CHANNELS : WAN_VAE_CHANNELS
  const maps = tae ? TAE_LIVE_FEATURE_MAPS : WAN_VAE_LIVE_FEATURE_MAPS
  const vae = width * height * VIDEO_VAE_CHUNK_FRAMES * channels * 4 * maps
  let diffusion = 0
  let text = 0
  let decoder = 0
  let audio = 0
  if (rt !== undefined) {
    diffusion = artifactSize(s, rt.artifacts.diffusionModel)
    text = artifactSize(s, rt.artifacts.textEncoder)
    decoder = artifactSize(s, rt.artifacts.decoder.artifactFilename)
    if (rt.mode === "s2v") audio = artifactSize(s, rt.artifacts.audioEncoder)
  } else {
    diffusion = totalArtifactBytes(s)
    const id = s.modelId.toLowerCase()
    if (id.startsWith("ltx")) text = Math.round(6.8 * GIB)
    else if (id.startsWith("hunyuan")) text = Math.round(4.4 * GIB)
    else text = 6_044_158_944
  }
  const weights = diffusion + text + decoder + audio
  const compute = Math.max(activation, vae, TEXT_ENCODER_COMPUTE_BYTES)
  const resident = offload
    ? Math.max(text + TEXT_ENCODER_COMPUTE_BYTES, diffusion + activation, decoder + vae, audio)
    : weights + compute
  return estimated(
    roundUp(resident + ACCELERATOR_OVERHEAD, VIDEO_ACCELERATOR_ROUNDING),
    weights + RUNTIME_HOST_OVERHEAD,
    weights + compute + RUNTIME_HOST_OVERHEAD,
    rt !== undefined ? "derived" : "estimated"
  )
}

/** The catalog fit launch: 8K (or the model window), one slot, the launcher's KV type, no prompt cache. */
export const llmReference = (
  s: Spec,
  g: Geometry | undefined
): { readonly weights: number; readonly shape: LLMShape; readonly launch: LLMLaunch } => {
  const weights = totalArtifactBytes(s)
  const shape = resolveShape(s.size, s.quant, weights, g)
  const kv = isEmbedding(s) || !shape.geometry.q8Compatible ? "f16" : "q8_0"
  const ctx =
    s.contextWindowTokens !== undefined ? Math.min(LLM_REFERENCE_CONTEXT, s.contextWindowTokens) : LLM_REFERENCE_CONTEXT
  return {
    weights,
    shape,
    launch: {
      ctxTokens: ctx,
      slots: 1,
      cacheTypeK: kv,
      cacheTypeV: kv,
      promptCacheBytes: 0,
      decision: isDecision(s)
    }
  }
}

/**
 * A catalog model's estimate at its reference shape. geometry is the installed GGUF's (LLM, or
 * the TTS talker), or undefined.
 */
export const estimateCatalog = (s: Spec, geometry: Geometry | undefined): Demand => {
  switch (s.kind) {
    case "llm": {
      const r = llmReference(s, geometry)
      return estimateLLM(r.weights, r.shape, r.launch)
    }
    case "stt":
      return estimateSTT(s)
    case "tts":
      return estimateTTS(s, geometry)
    case "image":
      return estimateImage(s)
  }
  return estimateVideo(s)
}

/** The measured demand at the reference shape, when the model is qualified and was measured there. */
export const measuredCatalog = (s: Spec, geometry: Geometry | undefined): Demand | undefined => {
  if (!usesReferenceMeasurements(s)) return undefined
  const weights = totalArtifactBytes(s)
  let r: Measurement | undefined
  let overhead = ACCELERATOR_OVERHEAD
  let rounding = 0
  switch (s.kind) {
    case "llm": {
      const ref = llmReference(s, geometry)
      return measuredLLMDemand(s.modelId, ref.launch, ref.weights)
    }
    case "stt":
      r = byModel("stt", s.modelId)
      overhead = WHISPER_ACCELERATOR_OH
      break
    case "tts":
      r = byModel("tts", s.modelId)
      break
    case "image": {
      const m = byModel("image", s.modelId)
      if (
        m !== undefined &&
        m.shape.diffusionFlashAttention === imageFlash(s) &&
        m.shape.width * m.shape.height >= largestImagePixels(s)
      ) {
        r = m
      }
      break
    }
    case "video": {
      rounding = VIDEO_ACCELERATOR_ROUNDING
      const rt = s.videoRuntime
      if (rt !== undefined) {
        const q = rt.qualification
        const m = byModel("video", s.modelId)
        if (
          m !== undefined &&
          m.shape.width === q.maxWidth &&
          m.shape.height === q.maxHeight &&
          m.shape.frames === q.maxFrames &&
          m.shape.cpuOffload === q.launchOptions.cpuOffload &&
          m.shape.diffusionFlashAttention === q.launchOptions.diffusionFlashAttention
        ) {
          r = m
        }
      }
      break
    }
  }
  return r === undefined ? undefined : measuredDemandWith(r, weights, 0, overhead, rounding)
}

/** The per-kind overhead and rounding a measured peak is planned with. */
const demandOptions = (s: Spec): { readonly overhead: number; readonly rounding: number } => {
  switch (s.kind) {
    case "stt":
      return { overhead: WHISPER_ACCELERATOR_OH, rounding: 0 }
    case "tts":
      if (isKokoro(s)) return { overhead: 0, rounding: 0 }
      break
    case "video":
      return { overhead: ACCELERATOR_OVERHEAD, rounding: VIDEO_ACCELERATOR_ROUNDING }
  }
  return { overhead: ACCELERATOR_OVERHEAD, rounding: 0 }
}

const onOff = (b: boolean) => (b ? "on" : "off")

/** Whether a feed peak describes the launch LocalBase plans for s. */
export const feedPeakMatchesLaunch = (s: Spec, shape: string, geometry: Geometry | undefined): boolean => {
  switch (s.kind) {
    case "llm":
      return shape === launchShape(llmReference(s, geometry).launch)
    case "stt":
      return shape === "default"
    case "tts":
      return /^ctx=\d+$/.test(shape)
    case "image": {
      const [, width, height] = /^(\d+)x(\d+);/.exec(shape) ?? []
      return (
        Number(width) * Number(height) >= largestImagePixels(s) &&
        shape.endsWith(";diffusion-fa=" + onOff(imageFlash(s)))
      )
    }
    case "video": {
      if (s.videoRuntime === undefined) return false
      const q = s.videoRuntime.qualification
      return (
        shape ===
        `${q.maxWidth}x${q.maxHeight};frames=${q.maxFrames};cpu-offload=${onOff(q.launchOptions.cpuOffload)};diffusion-fa=${onOff(q.launchOptions.diffusionFlashAttention)}`
      )
    }
  }
  return false
}

/** The largest plannable feed peak at the planned shape. */
export const selectFeedPeak = (
  s: Spec,
  peaks: ReadonlyArray<MemoryPeak>,
  geometry: Geometry | undefined
): MemoryPeak | undefined => {
  let best: MemoryPeak | undefined
  for (const p of peaks) {
    if (feedPeakMatchesLaunch(s, p.launchShape, geometry) && (best === undefined || p.peakBytes > best.peakBytes)) {
      best = p
    }
  }
  return best
}

/** Plans a feed peak like a checked-in measurement of the catalog files. */
export const feedDemand = (s: Spec, p: MemoryPeak, artifactBytes: number, promptCache: number): Demand => {
  const { overhead, rounding } = demandOptions(s)
  const r: Measurement = {
    kind: "",
    modelId: "",
    shape: {
      ctxTokens: 0,
      slots: 0,
      cacheTypeK: "",
      cacheTypeV: "",
      width: 0,
      height: 0,
      steps: 0,
      frames: 0,
      cpuOffload: false,
      diffusionFlashAttention: false
    },
    backendAcceleratorBytes: p.backendAcceleratorBytes,
    hostBufferBytes: p.hostBufferBytes,
    peakRssBytes: p.peakRssBytes,
    systemDeltaBytes: p.systemDeltaBytes ?? 0
  }
  return { ...measuredDemandWith(r, artifactBytes, promptCache, overhead, rounding), confidence: "feed" }
}
