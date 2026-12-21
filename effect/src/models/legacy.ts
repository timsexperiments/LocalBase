// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Catalog entries as logical models (internal/models/legacy.go). Facts the entry pins are
 * pinned-metadata. The file format, and an LLM's architecture, stay unknown until the file's header
 * is inspected: a file name is never evidence.
 */
import overlay from "../../../internal/models/catalog-variants.json" with { type: "json" }
import { usesReferenceMeasurements } from "../catalog/former.ts"
import { type Artifact as SpecArtifact, name, projector, type Spec } from "../catalog/spec.ts"
import * as J from "./gojson.ts"
import {
  artifact,
  type Artifact,
  HASH_AUTHORITATIVE,
  type Model,
  model,
  nil,
  of,
  ROLE_COMPANION,
  ROLE_CONFIG,
  ROLE_PROJECTOR,
  ROLE_TEXT_ENCODER,
  ROLE_TOKENIZER,
  ROLE_VAE,
  ROLE_VOICE,
  ROLE_WEIGHTS,
  SOURCE_PINNED,
  source,
  type Variant,
  variant,
  variantCodec
} from "./model.ts"

/**
 * The extra variants of built-in catalog models (catalog-variants.json), decoded as Go decodes
 * them.
 */
const overlayVariants: ReadonlyMap<string, ReadonlyArray<Variant>> = (() => {
  const r = J.unmarshalTree(
    J.fromJs(overlay),
    J.struct<{ readonly models: Readonly<Record<string, ReadonlyArray<Variant>>> }>("", "struct {...}", {
      models: J.field(J.stringMap(J.slice(variantCodec)))
    })
  )
  if (r.err !== undefined) throw new Error("catalog-variants.json: " + r.err.message) // a defect in the shipped data
  return new Map(Object.entries(r.value.models))
})()

const hfRepo = (src: string): string => {
  const s = src.startsWith("https://huggingface.co/") ? src.slice("https://huggingface.co/".length) : src
  return s.replace(/^\/+|\/+$/g, "")
}

const specTask = (s: Spec): string => {
  switch (s.kind) {
    case "llm":
      if (s.llmRuntime !== undefined) {
        if (s.llmRuntime.capability === "embedding-only") return "embeddings"
        if (s.llmRuntime.capability === "decision-only") return "decision"
      }
      return "chat"
    case "stt":
      return "transcription"
    case "tts":
      return "speech"
  }
  return s.kind // image, video
}

/** What a backend must preserve: input modalities and features that depend on the engine. */
const specCapabilities = (s: Spec): Array<string> => {
  const out: Array<string> = []
  const add = (c: string) => {
    if (!out.includes(c)) out.push(c)
  }
  if (s.kind === "llm") {
    if (s.inputModalities.includes("image") && projector(s) !== undefined) add("vision")
    if (s.inputModalities.includes("audio") && projector(s) !== undefined) add("audio-input")
  }
  for (const c of s.capabilities) {
    switch (c.id) {
      case "tool-calling":
        add("tool-calling")
        break
      case "image-to-image":
        add("image-edit")
        break
      case "image-to-video":
        add("image-to-video")
        break
      case "speech-to-video":
        add("speech-to-video")
        break
    }
  }
  return out
}

const specArchitecture = (s: Spec): string => {
  const f = s.family.toLowerCase()
  switch (s.kind) {
    case "stt":
      return "whisper"
    case "tts":
      if (s.ttsRuntime?.kind === "kokoro-onnx") return "kokoro"
      if (f.includes("qwen3-tts")) return "qwen3-tts"
      break
    case "image":
      if (f.startsWith("stable-diffusion-xl")) return "sdxl"
      if (f.startsWith("stable-diffusion")) return "sd1"
      if (f.startsWith("flux.1")) return "flux1"
      if (f.startsWith("flux.2")) return "flux2"
      if (f.startsWith("z-image")) return "z-image"
      break
    case "video":
      if (f.includes("wan2.1")) return "wan2.1"
      if (f.includes("wan2.2")) return "wan2.2"
      if (f.startsWith("hunyuanvideo")) return "hunyuanvideo"
      if (f.startsWith("ltx")) return "ltx"
      break
  }
  return ""
}

const specRole = (s: Spec, a: SpecArtifact): string => {
  if (a.role === "primary") return ROLE_WEIGHTS
  const p = projector(s)
  if (p !== undefined && p.filename === a.filename) return ROLE_PROJECTOR
  const img = s.imageRuntime
  if (img !== undefined) {
    if (a.filename === img.artifacts.vae) return ROLE_VAE
    if ([img.artifacts.textEncoder, img.artifacts.clipL, img.artifacts.t5xxl].includes(a.filename)) {
      return ROLE_TEXT_ENCODER
    }
  }
  const vid = s.videoRuntime
  if (vid !== undefined) {
    if (a.filename === vid.artifacts.textEncoder || a.filename === vid.artifacts.audioEncoder) return ROLE_TEXT_ENCODER
    if (a.filename === vid.artifacts.decoder.artifactFilename) return ROLE_VAE
  }
  const tts = s.ttsRuntime
  if (tts !== undefined) {
    if (tts.projectorArtifactFilename !== "" && tts.projectorArtifactFilename === a.filename) return ROLE_PROJECTOR // the Qwen TTS codec projector
    if (tts.referenceVoices.some((v) => v.artifactFilename === a.filename)) return ROLE_VOICE
    if (tts.artifacts !== undefined) {
      if (a.filename === tts.artifacts.tokenizer || a.filename === tts.artifacts.tokenizerConfig) return ROLE_TOKENIZER
      if (a.filename === tts.artifacts.config) return ROLE_CONFIG
    }
  }
  return ROLE_COMPANION
}

/**
 * The backend builds the TS project qualified the curated catalog on (audit 2026-10-20: Mac
 * Metal, Linux Vulkan).
 */
const qualifiedOn = (s: Spec): ReadonlyArray<string> => {
  switch (s.kind) {
    case "llm":
      return ["llama.cpp-metal", "llama.cpp-vulkan"]
    case "stt":
      return ["whisper.cpp-metal", "whisper.cpp-vulkan"]
    case "tts":
      return s.ttsRuntime?.kind === "kokoro-onnx" ? ["onnx-cpu"] : ["tts-server"]
    case "image":
      return ["stable-diffusion.cpp-metal", "stable-diffusion.cpp-vulkan"]
    case "video": {
      const out: Array<string> = []
      if (s.videoRuntime !== undefined) {
        // TS runs every video target on the pinned sd-server: Metal on Apple unified memory,
        // Vulkan on the Linux NVIDIA target.
        const build: Readonly<Record<string, string>> = { "apple-unified": "metal", nvidia: "vulkan" }
        for (const t of s.videoRuntime.supportedTargets) {
          const id = "stable-diffusion.cpp-" + (build[t.accelerator] ?? "")
          if (!out.includes(id)) out.push(id)
        }
      }
      return out.length === 0 ? nil() : out
    }
  }
  return nil()
}

/**
 * A catalog entry as a logical model with one variant (Go's FromSpec). Built-in entries record the
 * backends they were qualified on, and so does a former built-in kept as a user entry with its
 * shipped files; other user entries record none. Built-in models gain their overlay variants.
 */
export const fromSpec = (s: Spec): Model => {
  const arch = specArchitecture(s)
  const artifacts: Array<Artifact> = s.artifacts.map((a) =>
    artifact({
      filename: a.filename,
      role: specRole(s, a),
      required: true,
      sizeBytes: a.expectedSizeBytes,
      sha256: a.sha256,
      hashTrust: a.sha256 !== "" ? HASH_AUTHORITATIVE : "",
      source: source({
        kind: "huggingface",
        repo: hfRepo(s.source),
        revision: s.repositoryRevision,
        path: a.sourcePath
      })
    })
  )
  const v = variant({
    id: "default",
    ...(arch !== "" ? { architecture: of(arch, SOURCE_PINNED) } : {}),
    ...(s.quant !== "" ? { precision: of(s.quant.toUpperCase(), SOURCE_PINNED) } : {}),
    ...(s.contextWindowTokens !== undefined && s.contextWindowTokens > 0
      ? { contextLength: of(s.contextWindowTokens, SOURCE_PINNED) }
      : {}),
    artifacts: artifacts.length === 0 ? nil() : artifacts,
    ...(usesReferenceMeasurements(s) ? { qualifiedOn: qualifiedOn(s) } : {})
  })
  const variants: Array<Variant> = [v]
  if (s.trust === "qualified") variants.push(...(overlayVariants.get(s.modelId) ?? []))
  return model({
    id: s.modelId,
    name: name(s),
    origin: s.trust === "qualified" ? "catalog" : "user-catalog",
    sourceUrl: s.source,
    tasks: [specTask(s)],
    capabilities: specCapabilities(s),
    variants
  })
}
