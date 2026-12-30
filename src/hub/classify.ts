// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a Hub repository likely is: licenses, pipelines and LoRA bases. Only `models add hf:`,
 * `models search` and the admin UI's model discovery talk to the Hub; nothing on the request path
 * does.
 */

/** The Hub's public origin, used in generated entries and links. Requests go to the client's endpoint. */
import { DEFAULT_HF_ENDPOINT } from "./settings.ts"

export const PUBLIC_ENDPOINT = DEFAULT_HF_ENDPOINT

/** The kinds `models add` can write an entry for. */
export const ADDABLE_KINDS: ReadonlyArray<string> = ["llm", "stt", "image"]

/** The card license or `license:` tag, lowercased ("" if none). */
export const license = (tags: ReadonlyArray<string>, card: unknown): string => {
  let l = ""
  if (typeof card === "string") l = card
  else if (Array.isArray(card) && card.length > 0 && typeof card[0] === "string") l = card[0]
  if (l === "") {
    for (const t of tags) {
      if (t.startsWith("license:")) {
        l = t.slice("license:".length)
        break
      }
    }
  }
  return l.toLowerCase()
}

const OPEN_LICENSES = new Set([
  "apache-2.0",
  "mit",
  "bsd",
  "bsd-2-clause",
  "bsd-3-clause",
  "cc-by-4.0",
  "cc-by-sa-4.0",
  "cc0-1.0",
  "unlicense",
  "openrail",
  "bigscience-openrail-m",
  "creativeml-openrail-m",
  "openrail++",
  "artistic-2.0",
  "mpl-2.0",
  "gpl-3.0",
  "lgpl-3.0",
  "agpl-3.0"
])

const NON_COMMERCIAL_RE = /(^|-)nc($|-)|non-?commercial|research/

/** Open, conditional or prohibited for a license. */
export const commercialStatus = (l: string): string => {
  if (l === "") return "conditional"
  if (NON_COMMERCIAL_RE.test(l)) return "prohibited"
  if (OPEN_LICENSES.has(l)) return "open"
  return "conditional"
}

const TEXT_PIPELINES = new Set(["text-generation", "text2text-generation", "conversational"])
const VISION_PIPELINES = new Set(["image-text-to-text", "visual-question-answering"])
const EMBEDDING_PIPELINES = new Set(["feature-extraction", "sentence-similarity"])
const NON_GGML_SPEECH = new Set([
  "transformers",
  "ctranslate2",
  "whisperkit",
  "nemo",
  "mlx",
  "onnx",
  "coreml",
  "pytorch",
  "speechbrain",
  "espnet",
  "transformers.js"
])

/** A multi-file image pipeline LocalBase can run. */
export interface Pipeline {
  readonly id: string
  readonly label: string
  readonly template: string
  readonly family: string
  readonly size: string
}

const pipeline = (id: string, label: string, template: string, family: string, size: string): Pipeline => ({
  id,
  label,
  template,
  family,
  size
})

export const IMAGE_PIPELINES: { readonly [id: string]: Pipeline } = {
  flux1: pipeline("flux1", "FLUX.1", "flux1-schnell-q4_0", "FLUX.1", "12B"),
  "z-image-turbo": pipeline("z-image-turbo", "Z-Image-Turbo", "z-image-turbo-q4_0", "Z-Image", "6B"),
  "flux2-klein-4b": pipeline("flux2-klein-4b", "FLUX.2 klein 4B", "flux2-klein-4b-q4_0", "FLUX.2-klein", "4B"),
  "flux2-klein-9b": pipeline("flux2-klein-9b", "FLUX.2 klein 9B", "flux2-klein-9b-q4_0", "FLUX.2-klein", "9B")
}

/** A rule outcome: a supported id, or why it is unsupported. */
export interface Match {
  readonly id: string
  readonly unsupported: string
}

interface Rule {
  readonly re: RegExp
  readonly m: Match
}

const r = (pattern: string, id: string, unsupported: string): Rule => ({
  re: new RegExp(pattern, "i"),
  m: { id, unsupported }
})

const PIPELINE_RULES: ReadonlyArray<Rule> = [
  r(
    `flux[-_.]?1[^ ]*?(kontext|fill|redux|canny|depth)`,
    "",
    "FLUX.1 editing pipeline (Kontext, Fill, Redux, Canny and Depth need image conditioning LocalBase has no profile for)"
  ),
  r(`flux[-_.]?1`, "flux1", ""),
  r(
    `flux[-_.]?2[-_.]?klein[^ ]*?base`,
    "",
    "FLUX.2 klein base (undistilled; LocalBase profiles the distilled four-step klein models)"
  ),
  r(`flux[-_.]?2[-_.]?klein[-_.]?4b`, "flux2-klein-4b", ""),
  r(`flux[-_.]?2[-_.]?klein[-_.]?9b`, "flux2-klein-9b", ""),
  r(`flux[-_.]?2`, "", "FLUX.2 dev (needs a Mistral text encoder LocalBase has no runtime profile for)"),
  r(`z[-_]?image[-_]?turbo`, "z-image-turbo", ""),
  r(`z[-_]?image`, "", "Z-Image base or edit model (LocalBase profiles Z-Image-Turbo only)"),
  r(
    `(^|[^a-z])wan[-_]?\\d|video|ltx|mochi|cogvideo|hunyuan[-_]?video`,
    "",
    "video model (LocalBase adds video models from its measured catalog only)"
  ),
  r(
    `sd-?3|stable-diffusion-3`,
    "",
    "Stable Diffusion 3 (needs CLIP-G, CLIP-L and T5 encoders; LocalBase has no SD3 runtime profile yet)"
  ),
  r(`qwen[-_]?image`, "", "Qwen-Image (needs a Qwen2.5-VL encoder; LocalBase has no Qwen-Image runtime profile yet)"),
  r(
    `hunyuan|lumina|kolors|pixart|sana|hidream|cogview|auraflow|chroma|omnigen|minimax|ovis`,
    "",
    "multi-file image pipeline LocalBase has no runtime profile for"
  )
]

const BASE_MODEL_RE = /^base_model:(?:[a-z]+:)?(.+)$/i

/** The repository name and the base models its tags name. */
const lineage = (repo: string, tags: ReadonlyArray<string>): string => {
  const parts = [repo]
  for (const t of tags) {
    const m = BASE_MODEL_RE.exec(t)
    if (m !== null) parts.push(m[1] ?? "")
  }
  return parts.join(" ")
}

const firstRule = (rules: ReadonlyArray<Rule>, text: string): Match | undefined => rules.find((x) => x.re.test(text))?.m

/** The pipeline a repository's name or base model belongs to; the name wins over its base model. */
const imagePipelineFor = (repo: string, tags: ReadonlyArray<string>): Match | undefined => {
  for (const text of [repo, lineage(repo, tags)]) {
    const m = firstRule(PIPELINE_RULES, text)
    if (m !== undefined) return m
  }
  return undefined
}

/** A built-in image model a LoRA can be pinned onto. */
export interface LoraBase {
  readonly id: string
  readonly label: string
  readonly template: string
}

const loraBase = (id: string, label: string, template: string): LoraBase => ({ id, label, template })

export const IMAGE_LORA_BASES: { readonly [id: string]: LoraBase } = {
  "flux1-schnell": loraBase("flux1-schnell", "FLUX.1 schnell", "flux1-schnell-q4_0"),
  "z-image-turbo": loraBase("z-image-turbo", "Z-Image-Turbo", "z-image-turbo-q4_0"),
  "flux2-klein-4b": loraBase("flux2-klein-4b", "FLUX.2 klein 4B", "flux2-klein-4b-q4_0"),
  "flux2-klein-9b": loraBase("flux2-klein-9b", "FLUX.2 klein 9B", "flux2-klein-9b-q4_0"),
  sdxl: loraBase("sdxl", "SDXL 1.0", "sdxl-base-1.0"),
  "sd1.5": loraBase("sd1.5", "Stable Diffusion 1.5", "stable-diffusion-v1-5")
}

const LORA_BASE_RULES: ReadonlyArray<Rule> = [
  r(`flux[-_.]?1[^ ]*?(kontext|fill|redux|canny|depth)`, "", "a FLUX.1 editing pipeline LocalBase has no profile for"),
  r(`flux[-_.]?1[-_.]?schnell`, "flux1-schnell", ""),
  r(`flux[-_.]?1`, "", "FLUX.1 dev (LocalBase's built-in FLUX.1 is schnell; dev LoRAs need the dev weights)"),
  r(
    `flux[-_.]?2[-_.]?klein[^ ]*?base`,
    "",
    "FLUX.2 klein base (LocalBase's built-in klein models are the distilled ones)"
  ),
  r(`flux[-_.]?2[-_.]?klein[-_.]?4b`, "flux2-klein-4b", ""),
  r(`flux[-_.]?2[-_.]?klein[-_.]?9b`, "flux2-klein-9b", ""),
  r(`flux[-_.]?2`, "", "FLUX.2 dev, which LocalBase has no runtime profile for"),
  r(`z[-_]?image[-_]?turbo`, "z-image-turbo", ""),
  r(`z[-_]?image`, "", "a Z-Image model other than Z-Image-Turbo"),
  r(`stable-diffusion-xl-refiner|sdxl[-_]?(turbo|lightning|refiner)`, "", "an SDXL variant other than SDXL Base 1.0"),
  r(`stable-diffusion-xl-base-1\\.0|sdxl`, "sdxl", ""),
  r(`stable-diffusion-v1-5|(^|[^a-z0-9])sd[-_]?v?1[-_.]?5`, "sd1.5", "")
]

/** The built-in model a LoRA belongs on: declared base_model tags decide alone; the name is a fallback. */
const imageLoraBaseFor = (repo: string, tags: ReadonlyArray<string>): Match | undefined => {
  let text = lineage("", tags).trim()
  if (text === "") text = repo
  return firstRule(LORA_BASE_RULES, text)
}

/** Whether a repository's name or base models say it is Stable Diffusion 1.5. */
export const isStableDiffusion15 = (repo: string, tags: ReadonlyArray<string>): boolean =>
  firstRule(LORA_BASE_RULES, lineage(repo, tags))?.id === "sd1.5"

const isLoraRepository = (library: string, tags: ReadonlyArray<string>): boolean =>
  library === "peft" || tags.includes("lora") || tags.some((t) => t.startsWith("base_model:adapter:"))

/** Hub tags or GGUF metadata mark a decision model. */
export const isDecisionRepository = (tags: ReadonlyArray<string>, ggufArchitecture: string): boolean =>
  tags.some((t) => {
    const l = t.toLowerCase()
    return l === "decision-model" || l === "systemone"
  }) || ggufArchitecture === "clef"

/** A GGUF pooling type that makes one vector of a text: mean, cls or last. */
const isVectorPooling = (poolingType: number | undefined): boolean =>
  poolingType !== undefined && poolingType >= 1 && poolingType <= 3

const EMBEDDING_NAME_RE = /embed/i
const RERANKER_RE = /rerank|cross-encoder/i

/** A model that scores a text against a query. */
export const isRerankerRepository = (repo: string, tags: ReadonlyArray<string>, poolingType?: number): boolean =>
  poolingType === 4 ||
  RERANKER_RE.test(repo) ||
  (!EMBEDDING_NAME_RE.test(repo) && tags.some((t) => RERANKER_RE.test(t)))

/**
 * Whether a GGUF repository is for embeddings. A vector pooling type outweighs a text pipeline, which
 * converters often set. Without one, a conversational model is a chat model unless its name says otherwise.
 */
export const isEmbeddingRepository = (
  repo: string,
  pipelineTag: string,
  tags: ReadonlyArray<string>,
  poolingType?: number | undefined
): boolean => {
  const tagged = EMBEDDING_PIPELINES.has(pipelineTag)
  if (isVectorPooling(poolingType)) return tagged || pipelineTag === "" || TEXT_PIPELINES.has(pipelineTag)
  if (tags.includes("conversational")) return tagged && EMBEDDING_NAME_RE.test(repo)
  return tagged || (pipelineTag === "" && tags.some((t) => EMBEDDING_PIPELINES.has(t)))
}

/** What LocalBase would run a repository as: kind null when it cannot; pipeline and lora only when set. */
export interface Likely {
  readonly kind: string | null
  readonly label: string
  readonly pipeline?: string
  readonly lora?: string
}

const WHISPER_RE = /whisper/i

const cannot = (label: string): Likely => ({ kind: null, label })
const runs = (kind: string, label: string): Likely => ({ kind, label })

export const RERANKER = cannot("a reranker (not supported)")

/** Classifies a repository from its pipeline tag, tags and library. */
export const likelyKind = (pipelineTag: string, tags: ReadonlyArray<string>, repo: string, lib: string): Likely => {
  const library = lib.toLowerCase()
  if (
    isDecisionRepository(tags, "") &&
    (pipelineTag === "" || VISION_PIPELINES.has(pipelineTag) || TEXT_PIPELINES.has(pipelineTag))
  ) {
    return runs("llm", "decision")
  }
  if (VISION_PIPELINES.has(pipelineTag)) return runs("llm", "llm (vision)")
  const language = pipelineTag === "" || TEXT_PIPELINES.has(pipelineTag) || EMBEDDING_PIPELINES.has(pipelineTag)
  if (language && tags.includes("gguf") && isRerankerRepository(repo, tags)) return RERANKER
  if (TEXT_PIPELINES.has(pipelineTag)) return runs("llm", "llm")
  // A model that also takes or makes other media still chats as a GGUF.
  if (pipelineTag === "any-to-any" && tags.includes("gguf")) return runs("llm", "llm (vision)")
  if (isEmbeddingRepository(repo, pipelineTag, tags) && tags.includes("gguf")) return runs("llm", "embeddings")
  if (EMBEDDING_PIPELINES.has(pipelineTag)) {
    return tags.includes("gguf") ? runs("llm", "llm") : cannot("embeddings (llama.cpp needs GGUF files)")
  }
  if (pipelineTag === "automatic-speech-recognition") {
    if (library !== "" && NON_GGML_SPEECH.has(library)) {
      return cannot(`speech to text (${library} weights; whisper.cpp needs ggml files)`)
    }
    if (!WHISPER_RE.test(repo) && !tags.some((t) => WHISPER_RE.test(t))) {
      return cannot("speech to text (only Whisper models run on whisper.cpp)")
    }
    return runs("stt", "speech to text")
  }
  if (pipelineTag === "text-to-speech") return cannot("text to speech (not supported by models add)")
  const imageTag = pipelineTag === "text-to-image" || pipelineTag === "image-to-image"
  const pipe = imageTag || pipelineTag === "" ? imagePipelineFor(repo, tags) : undefined
  const lora = isLoraRepository(library, tags)
  const base = lora ? imageLoraBaseFor(repo, tags) : undefined
  const imageLike =
    pipelineTag === "text-to-image" ||
    (lora && pipelineTag === "" && base !== undefined) ||
    (pipelineTag === "image-to-image" && pipe !== undefined) ||
    (pipelineTag === "" &&
      (library === "diffusion-single-file" ||
        (pipe !== undefined &&
          (library === "" || library === "gguf" || library === "diffusers" || library === "ggml"))))
  if (imageLike) {
    if (lora) {
      if (base === undefined) return cannot("image LoRA for a base model LocalBase has no profile for")
      if (base.unsupported !== "") return cannot("image LoRA for " + base.unsupported)
      return { kind: "image", label: `image LoRA (${IMAGE_LORA_BASES[base.id]?.label ?? ""})`, lora: base.id }
    }
    if (library === "mlx" || library === "onnx" || tags.includes("coreml")) {
      const l = library === "" ? "coreml" : library
      return cannot(`image (${l} weights; sd.cpp needs a checkpoint file)`)
    }
    if (pipe !== undefined && pipe.unsupported !== "") return cannot("image: " + pipe.unsupported)
    if (pipe !== undefined) {
      return { kind: "image", label: `image (${IMAGE_PIPELINES[pipe.id]?.label ?? ""} pipeline)`, pipeline: pipe.id }
    }
    return runs("image", "image")
  }
  if (pipelineTag === "" && tags.includes("gguf")) return runs("llm", "llm (no pipeline tag)")
  if (pipelineTag !== "") return cannot(pipelineTag + " (not supported)")
  return cannot("unknown")
}
