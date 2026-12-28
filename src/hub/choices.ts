// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The files `models add` could pin for a repository. */
import { Result } from "effect"
import { base } from "../acquire/resolveText.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { compare } from "../collate/collate.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { IMAGE_PIPELINES, isRerankerRepository, likelyKind, RERANKER } from "./classify.ts"
import type { ModelInfo } from "./info.ts"
import {
  auxiliaryGGUF,
  auxiliaryIn,
  type File,
  HubError,
  IMAGE_QUANTS,
  lfsFiles,
  modelIdFor,
  PIPELINE_QUANTS,
  PREFERRED_QUANTS,
  quantOf,
  SHARD_RE,
  WEIGHT_EXT_RE
} from "./reference.ts"

const MIN_IMAGE_CHECKPOINT_BYTES = 500_000_000

const GGUF_EXT_RE = /\.gguf$/i
const STT_FILE_RE = /ggml.*\.bin$/i
const STT_SKIP_RE = /encoder|coreml|silero|vad/i
// Never .ckpt: it is a pickle, which can run code when loaded.
const IMAGE_EXT_RE = /\.(safetensors|gguf)$/i
const IMAGE_SKIP_RE =
  /vae|lora|lycoris|controlnet|refiner|inpaint|text[-_]?encoder|clip|t5|unet|embedding|adapter|mmproj/i
const PIPE_DIR_RE = /^(split_files\/)?diffusion_models\/[^/]+$/
const PIPE_EXT_RE = /\.(safetensors|gguf)$/i
const PIPE_SKIP_RE =
  /vae|(^|[-_.])ae[-_.]|lora|text[-_]?encoder|clip|t5|qwen|mmproj|nvfp4|mxfp4|fp4|int8|int4|convrot|scaled|svdq|nunchaku/i
export const SAFETENSORS_RE = /\.safetensors$/i
const COMFY_RE = /comfy/i

/** The architectures of speculative decoding helpers. */
const HELPER_ARCHITECTURE_RE = /^(dflash\d*|dspark|eagle\d*)$|[-_](assistant|dflash\d*|dspark|draft)$/
/** The most a 16-bit file of this many parameters takes, with its tokenizer. */
const largestHelper = (parameters: number): number => parameters * 2.2 + 64_000_000

const llmChoices = (info: ModelInfo, files: ReadonlyArray<File>): Array<File> => {
  const { architecture, parameters, fileSize } = info.gguf
  const models = files.filter((f) => {
    const m = SHARD_RE.exec(f.path)
    return GGUF_EXT_RE.test(f.path) && (m === null || m[1] === "00001")
  })
  const named = models.filter((f) => !auxiliaryGGUF(f.path))
  // The Hub describes one file. If that is a helper, only a file too large to be it can be the model, unless
  // the names already tell them apart.
  if (HELPER_ARCHITECTURE_RE.test(architecture)) {
    const isDescribed = models.filter((f) => f.size === fileSize)
    if (!auxiliaryGGUF(info.id) && isDescribed.length > 0 && isDescribed.every((f) => auxiliaryGGUF(f.path)))
      return named
    return named.filter((f) => parameters > 0 && (SHARD_RE.test(f.path) || f.size > largestHelper(parameters)))
  }
  return named.length > 0 || architecture === "" ? named : models.filter((f) => !auxiliaryIn(info.id, f.path))
}

const FAMILY_RE = /^[a-z]+/

/** What the Hub says of the model itself: nothing when the file it describes is a helper, or may be another model. */
export const describedModel = (
  info: ModelInfo,
  choices: ReadonlyArray<File>
): { readonly architecture: string; readonly poolingType: number | undefined } => {
  const families = new Set(
    choices.map((f) => {
      const stem = base(f.path).toLowerCase().replace(quantOf(f.path).toLowerCase(), "")
      return FAMILY_RE.exec(stem)?.[0] ?? ""
    })
  )
  const { architecture, poolingType } = info.gguf
  return architecture === "clip" || HELPER_ARCHITECTURE_RE.test(architecture) || families.size > 1
    ? { architecture: "", poolingType: undefined }
    : { architecture, poolingType }
}

const sttChoices = (files: ReadonlyArray<File>): Array<File> =>
  files.filter((f) => {
    const n = base(f.path)
    return STT_FILE_RE.test(n) && !STT_SKIP_RE.test(n)
  })

const imageChoices = (files: ReadonlyArray<File>): Array<File> =>
  files.filter((f) => {
    const n = base(f.path)
    return (
      !f.path.includes("/") && IMAGE_EXT_RE.test(n) && f.size >= MIN_IMAGE_CHECKPOINT_BYTES && !IMAGE_SKIP_RE.test(n)
    )
  })

const pipelineChoices = (files: ReadonlyArray<File>): Array<File> =>
  files.filter((f) => {
    const n = base(f.path)
    return (
      (!f.path.includes("/") || PIPE_DIR_RE.test(f.path)) &&
      PIPE_EXT_RE.test(n) &&
      f.size >= MIN_IMAGE_CHECKPOINT_BYTES &&
      !PIPE_SKIP_RE.test(n)
    )
  })

const loraChoices = (files: ReadonlyArray<File>): Array<File> =>
  sortBySize(files.filter((f) => !f.path.includes("/") && SAFETENSORS_RE.test(f.path)))

/** Ordered by size, then path (localeCompare); a new array. */
const sortBySize = (files: ReadonlyArray<File>): Array<File> =>
  [...files].sort((a, b) => (a.size !== b.size ? a.size - b.size : compare(a.path, b.path)))

const BASE_RE = /base/i

const defaultChoice = (kind: string, choices: ReadonlyArray<File>): File | undefined => {
  if (choices.length === 1) return choices[0]
  if (kind === "llm") {
    for (const q of PREFERRED_QUANTS) {
      const match = choices.filter((f) => quantOf(f.path) === q)
      if (match.length === 1) return match[0]
    }
    return undefined
  }
  const sorted = sortBySize(choices)
  if (kind === "stt") {
    return (
      sorted.find((f) => BASE_RE.test(base(f.path)) && quantOf(f.path) === "Q8_0") ??
      sorted.find((f) => quantOf(f.path) === "Q8_0") ??
      sorted[0]
    )
  }
  const safetensors = sorted.find((f) => SAFETENSORS_RE.test(f.path))
  if (safetensors !== undefined) return safetensors
  for (const q of IMAGE_QUANTS) {
    const f = sorted.find((x) => quantOf(x.path) === q)
    if (f !== undefined) return f
  }
  return sorted[0]
}

const loraDefault = (choices: ReadonlyArray<File>): File | undefined => {
  if (choices.length === 1) return choices[0]
  const native = choices.filter((f) => !COMFY_RE.test(base(f.path)))
  return native.length === 1 ? native[0] : undefined
}

const pipelineDefault = (choices: ReadonlyArray<File>): File | undefined => {
  const sorted = sortBySize(choices)
  for (const q of PIPELINE_QUANTS) {
    const f = sorted.find((x) => quantOf(x.path) === q)
    if (f !== undefined) return f
  }
  return sorted[0]
}

const NO_FILES: { readonly [kind: string]: string } = {
  llm: 'has no GGUF weights LocalBase can download. LocalBase runs language models as GGUF files; look for a repository with "GGUF" in its name (try `local-base models search`).',
  stt: "has no whisper.cpp ggml-*.bin files. LocalBase runs speech recognition with whisper.cpp; try ggerganov/whisper.cpp or a repository with ggml files.",
  image:
    "has no single-file Stable Diffusion checkpoint (.safetensors or .gguf at the repository root). LocalBase refuses .ckpt files, because loading one can run code. Multi-file pipelines outside FLUX.1, FLUX.2 klein and Z-Image-Turbo are not supported by models add."
}

const ONLY_HELPERS =
  "has only GGUF files that look like helpers, such as speculative decoding drafts or projectors, which don't run alone. Look for the model they were made for."

const NO_DIFFUSERS_FILES =
  "is a diffusers folder layout (model_index.json with separate unet, text encoder and VAE folders), which sd.cpp cannot load. Look for a single-file .safetensors or GGUF release of the same model."

const NOUN: { readonly [kind: string]: string } = { llm: "GGUF", stt: "ggml", image: "checkpoint" }

/** The files `models add` could pin for a repository. pipeline and lora are "" when none applies. */
export interface Choices {
  readonly kind: string
  readonly files: ReadonlyArray<File>
  readonly default: File | undefined
  readonly pipeline: string
  readonly lora: string
}

/** The files an entry could pin, after the kind check. */
export const entryChoices = (info: ModelInfo): Result.Result<Choices, HubError> => {
  const kindOf = likelyKind(info.pipelineTag, info.tags, info.id, info.library)
  const reranker =
    kindOf.kind === "llm" && kindOf.label !== "decision" && isRerankerRepository("", [], info.gguf.poolingType)
  const likely = reranker ? RERANKER : kindOf
  if (likely.kind === null) {
    return Result.fail(
      HubError.of(
        `${info.id} looks like ${likely.label}. models add supports GGUF chat and embedding models, whisper.cpp speech models, single-file Stable Diffusion checkpoints, FLUX.1, FLUX.2 klein and Z-Image-Turbo diffusion models, and image LoRAs for FLUX.1 schnell, FLUX.2 klein, Z-Image-Turbo, SDXL 1.0 and Stable Diffusion 1.5.`
      )
    )
  }
  const kind = likely.kind
  const files = lfsFiles(info.siblings)
  const lora = likely.lora ?? ""
  const pipe = lora === "" ? (likely.pipeline ?? "") : ""
  const chosen =
    lora !== ""
      ? loraChoices(files)
      : kind === "llm"
        ? llmChoices(info, files)
        : kind === "stt"
          ? sttChoices(files)
          : pipe !== ""
            ? pipelineChoices(files)
            : imageChoices(files)
  if (chosen.length === 0) {
    let why: string
    if (lora !== "") why = "has no LoRA .safetensors file at the repository root."
    else if (pipe !== "") {
      why = `has no ${IMAGE_PIPELINES[pipe]?.label ?? ""} diffusion model file sd.cpp can load (GGUF or BF16/FP16/FP8 safetensors at the root or in diffusion_models/).`
    } else if (kind === "image" && info.siblings.some((s) => s.rfilename === "model_index.json")) {
      why = NO_DIFFUSERS_FILES
    } else if (kind === "llm" && files.some((f) => GGUF_EXT_RE.test(f.path))) why = ONLY_HELPERS
    else why = NO_FILES[kind] ?? ""
    return Result.fail(HubError.of(info.id + " " + why))
  }
  const def = lora !== "" ? loraDefault(chosen) : pipe !== "" ? pipelineDefault(chosen) : defaultChoice(kind, chosen)
  return Result.succeed({ kind, files: chosen, default: def, pipeline: pipe, lora })
}

/** The file a selector (or the default) names. */
export const selectFile = (repo: string, c: Choices, selector: string): Result.Result<File, HubError> => {
  const list = () =>
    c.files
      .map((f) => {
        const q = quantOf(f.path)
        return "  " + f.path + (q !== "" ? ` (${q})` : "")
      })
      .join("\n")
  if (selector !== "") {
    const wanted = selector.toLowerCase()
    for (const f of c.files) {
      const b = base(f.path)
      if (
        f.path.toLowerCase() === wanted ||
        b.toLowerCase() === wanted ||
        b.replace(WEIGHT_EXT_RE, "").toLowerCase() === wanted ||
        modelIdFor(f.path, c.kind) === wanted
      ) {
        return Result.succeed(f)
      }
    }
    const byQuant = c.files.filter((f) => quantOf(f.path) !== "" && quantOf(f.path).toLowerCase() === wanted)
    if (byQuant.length === 1 && byQuant[0] !== undefined) return Result.succeed(byQuant[0])
    if (byQuant.length > 1) {
      return Result.fail(
        HubError.of(`More than one file in ${repo} is ${selector.toUpperCase()}; name the file instead:\n${list()}`)
      )
    }
    return Result.fail(
      HubError.of(
        `${repo} has no ${NOUN[c.kind] ?? ""} file or quant named ${quoted(selector)}. Choose one of:\n${list()}`
      )
    )
  }
  if (c.default !== undefined) return Result.succeed(c.default)
  return Result.fail(
    HubError.of(
      `${repo} has ${c.files.length} ${NOUN[c.kind] ?? ""} files; pick one with hf:${repo}:<file-or-quant>:\n${list()}`
    )
  )
}

/** Every part of a split GGUF set, in order (the file alone when it is not split). */
export const shardsOf = (files: ReadonlyArray<File>, first: File): Result.Result<Array<File>, HubError> => {
  const m = SHARD_RE.exec(first.path)
  if (m === null) return Result.succeed([first])
  const prefix = first.path.slice(0, m.index)
  const total = m[2] ?? ""
  const shards = files
    .filter((f) => {
      const sm = SHARD_RE.exec(f.path)
      return sm !== null && sm[2] === total && f.path.slice(0, sm.index) === prefix
    })
    .sort((a, b) => compare(a.path, b.path))
  const n = parseInt(total, 10)
  if (shards.length !== n) {
    return Result.fail(
      HubError.of(`${first.path} is split into ${n} parts but ${shards.length} are in the repository.`)
    )
  }
  return Result.succeed(shards)
}

const MMPROJ_RE = /mmproj/i
const F16_RE = /(^|[^b])f16/i

/** The vision projector to pin: an f16 one first. */
export const selectProjector = (files: ReadonlyArray<File>): File | undefined => {
  const projectors = files.filter((f) => GGUF_EXT_RE.test(f.path) && MMPROJ_RE.test(base(f.path)))
  return projectors.find((f) => F16_RE.test(base(f.path))) ?? projectors[0]
}

/**
 * The files other catalog models install, with their checksums; a file with the same name and
 * checksum is shared.
 */
export const takenFilenames = (cat: Catalog, modelId: string): Map<string, string> => {
  const out = new Map<string, string>()
  for (const s of cat.all()) {
    if (s.modelId === modelId) continue
    for (const a of s.artifacts) out.set(a.filename, a.sha256)
  }
  return out
}
