// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `hf:` references, repository files and the names LocalBase derives from a weights file. */
import { Data, Result } from "effect"
import { base } from "../acquire/resolveText.ts"
import { quoted } from "../termsafe/termsafe.ts"

/** A Hub failure explained in plain words. code is hub_auth_required or hub_rate_limited when a token might help, else "". */
export class HubError extends Data.TaggedError("HubError")<{ readonly message: string; readonly code: string }> {
  static of(message: string, code = ""): HubError {
    return new HubError({ message, code })
  }
}

/** The name isn't <org>/<repo>. */
export class InvalidRepoError extends Data.TaggedError("InvalidRepoError")<{}> {
  override get message(): string {
    return "expected <org>/<repo>"
  }
}

/** `hf:<org>/<repo>[:<file-or-quant>]`. selector is "" when none is given. */
export interface Reference {
  readonly repo: string
  readonly selector: string
}

/** A Reference as JSON (selector omitted when empty). */
export const referenceJson = (r: Reference): Record<string, unknown> =>
  r.selector === "" ? { repo: r.repo } : { repo: r.repo, selector: r.selector }

const REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
export const SHA_RE = /^[a-fA-F0-9]{40}$/
export const SHA256_RE = /^[a-fA-F0-9]{64}$/

/** Whether id is <org>/<repo>. */
export const validRepoId = (id: string): boolean =>
  REPO_ID_RE.test(id) && id.split("/").every((p) => p !== "." && p !== "..")

const REFERENCE_RE = /^hf:([^:]+)(?::(.+))?$/

/** White space at both ends. Spelled out, since JavaScript's \s also takes U+FEFF and leaves U+0085. */
const TRIM_RE =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu
export const trimWhitespace = (s: string): string => s.replace(TRIM_RE, "")

export const parseReference = (value: string): Result.Result<Reference, HubError> => {
  const m = REFERENCE_RE.exec(trimWhitespace(value))
  if (m === null) return Result.fail(HubError.of(`Expected hf:<org>/<repo>[:<file-or-quant>], got ${quoted(value)}.`))
  const repo = m[1] ?? ""
  if (!validRepoId(repo)) {
    return Result.fail(HubError.of(`${quoted(repo)} is not a Hugging Face repository name (expected <org>/<repo>).`))
  }
  return Result.succeed({ repo, selector: m[2] ?? "" })
}

const HUB_LINK_RE =
  /^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\/([^/?#\s]+\/[^/?#\s]+)(?:\/(?:blob|resolve|raw)\/[^/?#\s]+\/([^?#\s]+))?/i

/** The repository a person means by a link to it, `hf:<org>/<repo>` or `<org>/<repo>`; undefined for other words. */
export const pastedRepository = (value: string): Reference | undefined => {
  const text = trimWhitespace(value)
  const link = HUB_LINK_RE.exec(text)
  if (link !== null) {
    let selector = link[2] ?? ""
    try {
      selector = decodeURIComponent(selector)
    } catch {
      selector = ""
    }
    return validRepoId(link[1] ?? "") ? { repo: link[1] ?? "", selector } : undefined
  }
  if (validRepoId(text)) return { repo: text, selector: "" }
  const reference = parseReference(text)
  return Result.isSuccess(reference) ? reference.success : undefined
}

/** A repository file stored in LFS (size and sha256 known). */
export interface File {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

export const SHARD_RE = /-(\d{5})-of-(\d{5})\.gguf$/i
// The quantization tag, followed by a separator or the end.
const QUANT_RE = /(?:^|[-_.])((?:IQ|Q)\d(?:_[A-Z0-9]+)*|BF16|F16|F32|MXFP4(?:_MOE)?)(?:[-_.]|$)/i
export const WEIGHT_EXT_RE = /\.(gguf|safetensors|ckpt|bin)$/i
// Files that don't run alone: projectors, speculative decoding helpers, and data for making other files.
const HELPER_TERM_RE =
  /(?:^|[/_.-])(mmproj|projectors?|eagle-?3|mtp|draft|drafters?|dflash\d*|dspark|speculators?|imatrix|importance[-_]matrix|adapters?|lora|tokenizers?|vocab)(?=[/_.-]|$)/gi
/** What a complete model may have in its name too, because it was made for or with a helper. */
const SHARED_TERM_RE = /^(eagle|mtp|draft|drafter|dflash|dspark|speculator|imatrix)$/
const IMATRIX_DATA_RE = /imatrix\.gguf$/i
export const PREFERRED_QUANTS: ReadonlyArray<string> = ["Q4_K_M", "Q4_K_S", "Q5_K_M", "Q8_0"]
export const IMAGE_QUANTS: ReadonlyArray<string> = ["Q8_0", "Q5_0", "Q5_1", "Q4_K", "Q4_0"]
export const PIPELINE_QUANTS: ReadonlyArray<string> = ["Q4_0", "Q4_K", "Q4_K_S", "Q5_0", "Q8_0"]

export interface Sibling {
  readonly rfilename: string
  readonly lfs?: { readonly sha256: string; readonly size: number } | undefined
}

/** The repository's LFS files. */
export const lfsFiles = (siblings: ReadonlyArray<Sibling>): Array<File> =>
  siblings.flatMap((s) =>
    s.lfs === undefined ? [] : [{ path: s.rfilename, size: s.lfs.size, sha256: s.lfs.sha256.toLowerCase() }]
  )

/** The quantization a weights file name declares ("" if none). */
export const quantOf = (p: string): string => {
  const m = QUANT_RE.exec(base(p).replace(WEIGHT_EXT_RE, ""))
  return m === null ? "" : (m[1] ?? "").toUpperCase()
}

/** The helper terms in a name, without their version or plural. */
const helperTerms = (name: string): Array<string> =>
  [...name.matchAll(HELPER_TERM_RE)].map((m) => (m[1] ?? "").toLowerCase().replace(/[-\ds]+$/, ""))

export const auxiliaryGGUF = (p: string): boolean =>
  base(p).toLowerCase().includes("mmproj") || helperTerms(p).length > 0

/** auxiliaryGGUF, for a repository of complete models: a term in the repository's own name doesn't mark a file. */
export const auxiliaryIn = (repo: string, p: string): boolean => {
  const shared = helperTerms(repo).filter((t) => SHARED_TERM_RE.test(t))
  return (
    base(p).toLowerCase().includes("mmproj") ||
    IMATRIX_DATA_RE.test(p) ||
    helperTerms(p).some((t) => !shared.includes(t))
  )
}

const SLUG_INVALID_RE = /[^a-z0-9._-]+/g
const SLUG_TRIM_RE = /^[-._]+|[-._]+$/g
export const GGML_PREFIX_RE = /^ggml[-_]?/i
// The size tag, followed by a separator or the end.
const SIZE_RE = /(?:^|[-_.])(\d+(?:\.\d+)?)([BM])(?:[-_.]|$)/i
export const WHISPER_SIZE_RE = /(tiny|base|small|medium|large(?:-v\d)?(?:-turbo)?)/i
export const GGUF_SUFFIX_RE = /[-_]?GGUF$/i
export const CODER_RE = /coder|code/i
export const ENGLISH_RE = /(^|[-_.])en($|[-_.])/i

export const slug = (v: string): string => v.toLowerCase().replace(SLUG_INVALID_RE, "-").replace(SLUG_TRIM_RE, "")

/** The catalog id derived from a weights file name. */
export const modelIdFor = (p: string, kind: string): string => {
  const stem = base(p).replace(SHARD_RE, "").replace(WEIGHT_EXT_RE, "")
  if (kind === "stt") {
    const variant = slug(stem.replace(GGML_PREFIX_RE, ""))
    return variant.includes("whisper") ? variant : "whisper-" + variant
  }
  return slug(stem)
}

/** The size a name declares ("unknown" if none), as "8B". */
export const sizeOf = (name: string): string => {
  const m = SIZE_RE.exec(name)
  return m === null ? "unknown" : (m[1] ?? "") + (m[2] ?? "").toUpperCase()
}
