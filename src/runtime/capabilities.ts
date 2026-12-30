// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Capability detection and resolution. Precedence per capability: verified > runtime > detected >
 * declared, and a catalog "unsupported" mark yields only to a verified round trip.
 */
import { Context, Effect, Result } from "effect"
import { createHash } from "node:crypto"
import { closeSync, openSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import {
  type Capability,
  hasCapability,
  isDecision,
  isEmbedding,
  primary,
  projector,
  type Spec,
  type Unsupported
} from "../catalog/spec.ts"
import { type CapabilityHeader, readCapabilityHeaderSync } from "../gguf/gguf.ts"
import { makeFetch } from "../localhttp/localhttp.ts"
import type { Artifact, Model } from "../models/model.ts"
import { readSafetensorsSync, SafetensorsError } from "../models/safetensors.ts"
import { toSpec } from "../models/toSpec.ts"
import { READ_CAPABILITIES, ReadError } from "../store/errors.ts"
import type { Store } from "../store/handle.ts"
import type { RuntimeCapabilities, ToolCheck } from "../store/records.ts"
import type { Endpoint } from "./access.ts"
import { perFile } from "../shared/fileCache.ts"
import { compareBytes } from "../shared/order.ts"

/** A capability's opinion: true (supported) or false (ruled out); absent means the source can't tell. */
export type Opinions = Map<string, boolean>

/** What the installed files and engine facts say. Opinions keep insertion order. */
export interface Detected {
  capabilities: Opinions
  /** undefined when the source cannot tell */
  inputModalities: Array<string> | undefined
  evidence: Array<string>
  /** Its chat template can have it answer with or without thinking first. */
  switchesThinking?: boolean
}

const detected = (evidence: Array<string> = [], pairs: ReadonlyArray<readonly [string, boolean]> = []): Detected => ({
  capabilities: new Map(pairs),
  inputModalities: undefined,
  evidence
})

/** Sources that disagree, for diagnostics. */
export interface Mismatch {
  readonly id: string
  readonly declared: boolean
  readonly detected?: boolean | undefined
  readonly runtime?: boolean | undefined
  readonly verified?: boolean | undefined
  readonly effective: boolean
  readonly unsupportedReason?: string | undefined
}

/** A model's effective capability set. */
export interface Resolved {
  readonly capabilities: Array<Capability>
  /** What a source rules out. A capability in neither list isn't known. */
  readonly ruledOut: ReadonlyArray<string>
  readonly mismatches: Array<Mismatch>
  readonly inputModalities: ReadonlyArray<string>
  readonly inputSource: string
  readonly evidence: ReadonlyArray<string>
  readonly runtimeBuild: string
  /** Whether it uses tools was found by trying it here, or by using it. */
  readonly toolsTried: boolean
  /**
   * Whether to take a request with tools; undefined when nothing can tell. A failed try doesn't refuse one: a call
   * that then works is what corrects it.
   */
  readonly takesTools: boolean | undefined
  /** `enable_thinking` changes what it does. A model that always thinks, or never, has no such switch. */
  readonly switchesThinking: boolean
  /** A stored runtime report that couldn't be read: what is here came without it. */
  readonly readProblem?: ReadError | undefined
}

type Known = Pick<Resolved, "capabilities" | "ruledOut">

export const has = (r: Known, id: string): boolean => r.capabilities.some((c) => c.id === id)

/** Whether a model can do something, or undefined when no source can tell. */
export const can = (r: Known, id: string): boolean | undefined =>
  has(r, id) ? true : r.ruledOut.includes(id) ? false : undefined

const TOOL_MARKERS = /\btools\b|\btool_calls\b/
const REASONING_MARKERS = /<think>|\benable_thinking\b|\breasoning_content\b|\breasoning_effort\b|\bthinking\b/

const withoutComments = (template: string): string => {
  let kept = ""
  for (let at = 0; ;) {
    const open = template.indexOf("{#", at)
    const close = open < 0 ? -1 : template.indexOf("#}", open + 2)
    if (close < 0) return kept + template.slice(at)
    kept += template.slice(at, open)
    at = close + 2
  }
}

/** Whether a chat template reads `enable_thinking`, outside its comments. */
export const readsThinkingSwitch = (template: string): boolean => /\benable_thinking\b/.test(withoutComments(template))

/**
 * A template that never renders tools cannot pass them, so a missing marker rules tool calling out.
 * Reasoning is only asserted.
 */
export const analyzeChatTemplate = (t: string): Opinions => {
  const o: Opinions = new Map([["tool-calling", TOOL_MARKERS.test(t)]])
  if (REASONING_MARKERS.test(t)) o.set("reasoning", true)
  return o
}

const engineCapabilities = (s: Spec): Detected => {
  if (s.kind === "llm") {
    const d = detected()
    if (projector(s) === undefined) d.inputModalities = ["text"]
    return d
  }
  if (s.kind === "image" && s.imageRuntime !== undefined) {
    return detected(
      [`image profile ${s.imageRuntime.kind}: text-to-image only`],
      [
        ["text-to-image", true],
        ["image-to-image", false]
      ]
    )
  }
  if (s.kind === "video" && s.videoRuntime !== undefined) {
    const mode = s.videoRuntime.mode
    return detected(
      [`video profile ${mode}`],
      [
        ["text-to-video", mode === "t2v" || mode === "ti2v"],
        ["image-to-video", mode === "ti2v"],
        ["speech-to-video", mode === "s2v"]
      ]
    )
  }
  return detected()
}

/** Reading one takes up to a tenth of a second, mostly its vocabulary, and every model list asks. */
const capabilityHeader = perFile(readCapabilityHeaderSync, (h) => h !== undefined)

const LONG_CONTEXT_TOKENS = 128 * 1024

const ggufCapabilities = (s: Spec, h: CapabilityHeader): Detected => {
  const d = detected()
  if (h.architecture !== "") d.evidence.push(`gguf: ${h.architecture}`)
  if (h.contextLength > 0) {
    d.capabilities.set("long-context", h.contextLength >= LONG_CONTEXT_TOKENS)
    d.evidence.push(`gguf: context ${h.contextLength}`)
  }
  d.capabilities.set("mixture-of-experts", h.expertCount > 0)
  if (h.expertCount > 0) d.evidence.push(`gguf: ${h.expertCount} experts`)
  if (h.decisionType !== "") {
    d.capabilities.set("decision", true)
    d.evidence.push(`gguf: decision type ${h.decisionType}`)
  } else if (isDecision(s)) {
    d.capabilities.set("decision", false)
  } else if (isEmbedding(s)) {
    if (h.poolingType !== undefined) {
      d.capabilities.set("embeddings", true)
      d.evidence.push(`gguf: pooling type ${h.poolingType}`)
    }
  } else if (h.chatTemplate !== "") {
    const o = analyzeChatTemplate(h.chatTemplate)
    d.capabilities.set("tool-calling", o.get("tool-calling") === true)
    if (o.get("reasoning") === true) d.capabilities.set("reasoning", true)
    d.switchesThinking = readsThinkingSwitch(h.chatTemplate)
    d.evidence.push("gguf: chat template")
  }
  return d
}

// ---- file detection -----------------------------------------------------------------------------

const WHISPER_MAGIC = 0x67676d6c
const WHISPER_ENGLISH_VOCAB = 51864
/** Bounds a JSON file read from a model's directory. */
const MAX_SIDECAR_BYTES = 4 << 20

/** Up to n bytes from the start of a file; undefined when it can't be read or is shorter. */
const readPrefix = (path: string, n: number, offset = 0): Buffer | undefined => {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return undefined
  }
  try {
    const b = Buffer.alloc(n)
    let got = 0
    while (got < n) {
      const r = readSync(fd, b, got, n - got, offset + got)
      if (r === 0) break
      got += r
    }
    return got === n ? b : undefined
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

export const whisperDetect = (path: string): Detected | undefined => {
  const b = readPrefix(path, 48)
  if (b === undefined || b.readUInt32LE(0) !== WHISPER_MAGIC) return undefined
  const field = (i: number) => b.readInt32LE(4 + i * 4)
  const vocab = field(0)
  const audio = field(4)
  const text = field(8)
  if (vocab <= 0 || audio <= 0 || text <= 0) return undefined
  const multi = vocab > WHISPER_ENGLISH_VOCAB
  const turbo = audio === 32 && text === 4
  return detected(
    [`whisper: vocab ${vocab}, ${audio}/${text} layers`],
    [
      ["speech-to-text", true],
      ["multilingual", multi],
      ["translation", multi && !turbo]
    ]
  )
}

const checkpointDetect = (names: ReadonlyArray<string>): Detected | undefined => {
  const has = (prefix: string) => names.some((n) => n.startsWith(prefix))
  if (!has("model.diffusion_model.input_blocks.") || !has("first_stage_model.")) return undefined
  const kind = has("conditioner.embedders.1.") ? "SDXL" : "SD"
  return detected(
    [`safetensors: ${kind} UNet checkpoint`],
    [
      ["text-to-image", true],
      ["image-to-image", true]
    ]
  )
}

const IMG2IMG_PIPELINE = /^StableDiffusion(XL)?(Img2Img|Inpaint)?Pipeline$|Img2Img|Inpaint/

const diffusersDetect = (path: string): Detected | undefined => {
  let size: number
  try {
    size = statSync(path).size
  } catch {
    return undefined
  }
  if (size > MAX_SIDECAR_BYTES) return undefined
  const b = readPrefix(path, size)
  if (b === undefined) return undefined
  let className = ""
  try {
    const v: unknown = JSON.parse(b.toString("utf8"))
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const c = (v as Record<string, unknown>)["_class_name"]
      if (typeof c === "string") className = c
      else if (c !== undefined && c !== null) return undefined
    }
  } catch {
    return undefined
  }
  if (className === "") return undefined
  return detected(
    [`model_index.json: ${className}`],
    [
      ["text-to-image", true],
      ["image-to-image", IMG2IMG_PIPELINE.test(className)]
    ]
  )
}

type DetectionCache = Map<string, { readonly sig: string; readonly d: Detected }>

/** Detection per path while size and mtime are unchanged; GGUF headers have a cache of their own. */
const DetectionCache = Context.Reference<DetectionCache>("localbase/runtime/DetectionCache", {
  defaultValue: () => new Map()
})

const cachedFile = (cache: DetectionCache, path: string, detect: () => Detected | undefined): Detected | undefined => {
  let sig: string
  try {
    const st = statSync(path)
    sig = `${st.size}:${st.mtimeMs}`
  } catch {
    return undefined
  }
  const c = cache.get(path)
  if (c !== undefined && c.sig === sig) return c.d
  const d = detect()
  if (d !== undefined) cache.set(path, { sig, d })
  return d
}

const detectFromFiles = (cache: DetectionCache, s: Spec, dir: string): Detected | undefined => {
  const primaryPath = join(dir, primary(s)?.filename ?? "")
  switch (s.kind) {
    case "llm": {
      const h = capabilityHeader(primaryPath)
      if (h === undefined) return undefined
      const d = ggufCapabilities(s, h)
      d.inputModalities = ["text"]
      const a = projector(s)
      if (a !== undefined) {
        const p = capabilityHeader(join(dir, a.filename))
        if (p !== undefined) {
          if (p.hasVisionEncoder) {
            d.inputModalities.push("image")
            d.evidence.push("projector: vision encoder")
          }
          if (p.hasAudioEncoder) {
            d.inputModalities.push("audio")
            d.evidence.push("projector: audio encoder")
          }
        }
      }
      return d
    }
    case "stt":
      return cachedFile(cache, primaryPath, () => whisperDetect(primaryPath))
    case "image": {
      for (const a of s.artifacts) {
        if (a.filename.endsWith("model_index.json")) {
          const p = join(dir, a.filename)
          return cachedFile(cache, p, () => diffusersDetect(p))
        }
      }
      if (s.imageRuntime !== undefined || !primaryPath.endsWith(".safetensors")) return undefined
      return cachedFile(cache, primaryPath, () => {
        const tensors = readSafetensorsSync(primaryPath)
        return tensors === undefined || tensors instanceof SafetensorsError
          ? undefined
          : checkpointDetect(Object.keys(tensors))
      })
    }
  }
  return undefined
}

/**
 * Engine facts intersected with installed-file evidence. Incomplete installs get engine facts only. Engine
 * "true" fills gaps, file evidence overrides it, engine "false" wins.
 */
export const detectCapabilities = Effect.fnUntraced(function* (s: Spec, dir: string) {
  const engine = engineCapabilities(s)
  const { complete } = yield* installation(s, dir)
  const cache = yield* DetectionCache
  const files = complete ? detectFromFiles(cache, s, dir) : undefined
  const out = detected()
  for (const [k, v] of engine.capabilities) if (v) out.capabilities.set(k, true)
  if (files !== undefined) {
    for (const [k, v] of files.capabilities) out.capabilities.set(k, v)
    out.evidence.push(...files.evidence)
    if (files.switchesThinking) out.switchesThinking = true
  }
  for (const [k, v] of engine.capabilities) if (!v) out.capabilities.set(k, false)
  out.inputModalities = engine.inputModalities
  if (out.inputModalities === undefined && files !== undefined) out.inputModalities = files.inputModalities
  out.evidence.push(...engine.evidence)
  if (out.capabilities.size === 0 && out.inputModalities === undefined && out.evidence.length === 0) return undefined
  return out
})

/** With the spec's own unsupported marks. */
export const resolveCapabilities = (
  s: Spec,
  det: Detected | undefined,
  rt: RuntimeCapabilities | undefined
): Resolved => resolveCapabilitiesWith(s, det, rt, s.unsupportedCapabilities)

/** Resolves with the effective unsupported marks (the spec's, then the feed marks that apply). */
export const resolveCapabilitiesWith = (
  s: Spec,
  det: Detected | undefined,
  rt: RuntimeCapabilities | undefined,
  marks: ReadonlyArray<Unsupported>,
  check?: ToolCheck
): Resolved => {
  const detectedOp: Opinions = det?.capabilities ?? new Map()
  const runtimeOp: Opinions = new Map(Object.entries(rt?.capabilities ?? {}))
  const verified: Opinions = new Map()
  if (check?.usesTools !== undefined) verified.set("tool-calling", check.usesTools)
  const unsupported = new Map<string, string>()
  for (const u of marks) if (!unsupported.has(u.id)) unsupported.set(u.id, u.reason)
  const ids: Array<string> = []
  const seen = new Set<string>()
  const add = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  for (const c of s.capabilities) add(c.id)
  for (const u of marks) add(u.id)
  if (det !== undefined) for (const id of det.capabilities.keys()) add(id)
  // Runtime rows are written in this order by both implementations.
  for (const id of ["tool-calling", "reasoning", "decision", ...[...runtimeOp.keys()].sort(compareBytes)]) {
    if (runtimeOp.has(id)) add(id)
  }
  for (const id of verified.keys()) add(id)
  const capabilities: Array<Capability> = []
  const ruledOut: Array<string> = []
  const mismatches: Array<Mismatch> = []
  for (const id of ids) {
    const declared = hasCapability(s, id)
    const dv = detectedOp.get(id)
    const rv = runtimeOp.get(id)
    const vv = verified.get(id)
    const reason = unsupported.get(id)
    if (reason !== undefined) {
      const effective = vv === true
      if (effective) capabilities.push({ id, source: "runtime" })
      else ruledOut.push(id)
      if (effective || dv === true || rv === true) {
        mismatches.push({
          id,
          declared: false,
          detected: dv,
          runtime: rv,
          verified: vv,
          effective,
          unsupportedReason: reason
        })
      }
      continue
    }
    let effective = declared
    let source = "declared"
    if (vv !== undefined) {
      effective = vv
      source = "runtime"
    } else if (rv !== undefined) {
      effective = rv
      source = "runtime"
    } else if (dv !== undefined) {
      effective = dv
      source = "detected"
    }
    if (effective) capabilities.push({ id, source })
    else ruledOut.push(id)
    const others = [dv, rv, vv].filter((o): o is boolean => o !== undefined)
    if (others.some((o) => o !== declared)) {
      mismatches.push({ id, declared, detected: dv, runtime: rv, verified: vv, effective })
    }
  }
  const order = new Map<string, number>()
  // A repeated id keeps its last position.
  s.capabilities.forEach((c, i) => order.set(c.id, i))
  const pos = (id: string) => order.get(id) ?? 2 ** 30
  capabilities.sort((a, b) => pos(a.id) - pos(b.id))
  let inputModalities: ReadonlyArray<string>
  let inputSource: string
  if (rt !== undefined) {
    inputModalities = rt.inputModalities
    inputSource = "runtime"
  } else if (det?.inputModalities !== undefined) {
    inputModalities = det.inputModalities
    inputSource = "detected"
  } else {
    inputModalities = s.inputModalities
    inputSource = "declared"
  }
  const without = check?.usesTools === false ? resolveCapabilitiesWith(s, det, rt, marks) : undefined
  return {
    capabilities,
    ruledOut,
    mismatches,
    inputModalities,
    inputSource,
    evidence: det?.evidence ?? [],
    runtimeBuild: rt?.buildInfo ?? "",
    toolsTried: check?.usesTools !== undefined,
    takesTools: without === undefined ? can({ capabilities, ruledOut }, "tool-calling") : without.takesTools,
    switchesThinking: det?.switchesThinking === true
  }
}

/** A mismatch as /_localbase/models reports it: absent opinions are omitted. */
export const mismatchJson = (m: Mismatch): Record<string, unknown> => {
  const out: Record<string, unknown> = { id: m.id, declared: m.declared }
  if (m.detected !== undefined) out["detected"] = m.detected
  if (m.runtime !== undefined) out["runtime"] = m.runtime
  if (m.verified !== undefined) out["verified"] = m.verified
  out["effective"] = m.effective
  if (m.unsupportedReason !== undefined && m.unsupportedReason !== "") out["unsupportedReason"] = m.unsupportedReason
  return out
}

/** One model from its files and the stored runtime report. It never downloads, hashes or launches anything. */
export const capabilitiesFor = Effect.fnUntraced(function* (
  st: Store | undefined,
  cat: Catalog | undefined,
  s: Spec,
  dir: string
) {
  let rt: RuntimeCapabilities | undefined
  let check: ToolCheck | undefined
  let problem: ReadError | undefined
  const sha = primary(s)?.sha256 ?? ""
  if (sha !== "" && st !== undefined) {
    const r = yield* Effect.result(
      Effect.all([st.runtimeCapabilitiesFor(s.modelId, sha), st.toolCheckFor(s.modelId, sha)])
    )
    if (Result.isFailure(r)) {
      problem = new ReadError({
        step: `reading what the runtime reported for ${s.modelId}`,
        cause: r.failure,
        kind: READ_CAPABILITIES
      })
    } else [rt, check] = r.success
  }
  const marks = cat?.effectiveUnsupported(s) ?? s.unsupportedCapabilities
  const res = resolveCapabilitiesWith(s, yield* detectCapabilities(s, dir), rt, marks, check)
  return { ...res, readProblem: problem }
})

/**
 * An imported model's capabilities, from the same sources. Its definition lists none, so nothing in them
 * disagrees with it. They are those of `variantId` when its files are here, else of the first variant whose are.
 * Library.capabilities knows which is selected.
 */
export const importCapabilities = Effect.fnUntraced(function* (
  st: Store | undefined,
  cat: Catalog | undefined,
  { model, dir }: { readonly model: Model; readonly dir: string },
  variantId = ""
) {
  const here = ({ filename, sizeBytes }: Artifact) => {
    const st = statSync(join(dir, filename), { throwIfNoEntry: false })
    return st?.isFile() === true && (sizeBytes === 0 || st.size === sizeBytes)
  }
  const specs = model.variants
    .toSorted((a, b) => Number(b.id === variantId) - Number(a.id === variantId))
    // It runs without what it doesn't need, such as a projector.
    .flatMap((v) => toSpec(model, { ...v, artifacts: v.artifacts.filter((a) => a.required || here(a)) }) ?? [])
  let found: Resolved | undefined
  for (const s of specs) {
    const { complete } = yield* installation(s, dir)
    if (found !== undefined && !complete) continue
    found = { ...(yield* capabilitiesFor(st, cat, s, dir)), mismatches: [] }
    if (complete) break
  }
  return found ?? NOTHING_KNOWN
})

const NOTHING_KNOWN: Resolved = {
  capabilities: [],
  ruledOut: [],
  mismatches: [],
  inputModalities: ["text"],
  inputSource: "declared",
  evidence: [],
  runtimeBuild: "",
  toolsTried: false,
  takesTools: undefined,
  switchesThinking: false
}

// ---- runtime probe ------------------------------------------------------------------------------

const MAX_PROBE_BODY = 4 << 20

const probeFetch = makeFetch(5000)

const getJSON = ({ baseUrl, headers }: Endpoint, path: string, signal: AbortSignal): Promise<unknown> =>
  probeFetch(baseUrl + path, { headers, signal }).then(async (r) => {
    if (r.status !== 200) throw new Error(`status ${r.status}`)
    const text = await r.text()
    return JSON.parse(text.slice(0, MAX_PROBE_BODY)) as unknown
  })

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

/**
 * Asks a healthy llama-server what it supports (/props, and /v1/models for decision models) and stores the
 * answer. undefined when the model has no file hash. The chat template comes as its SHA-256.
 */
export const probeLlamaServer = Effect.fnUntraced(function* (st: Store, endpoint: Endpoint, s: Spec) {
  const sha = primary(s)?.sha256 ?? ""
  if (sha === "") return undefined
  const props = yield* Effect.tryPromise({
    try: (signal) => getJSON(endpoint, "/props", signal),
    catch: (e) => (e instanceof Error ? e : new Error(String(e)))
  })
  const p = obj(props) ?? {}
  const capabilities: Record<string, boolean> = {}
  const inputModalities = ["text"]
  const buildInfo = typeof p["build_info"] === "string" && p["build_info"] !== "" ? p["build_info"] : "unknown"
  if (!isEmbedding(s) && !isDecision(s)) {
    const caps = obj(p["chat_template_caps"])
    if (typeof caps?.["supports_tool_calls"] === "boolean") capabilities["tool-calling"] = caps["supports_tool_calls"]
    const template = p["chat_template"]
    if (typeof template === "string" && template !== "" && analyzeChatTemplate(template).get("reasoning") === true) {
      capabilities["reasoning"] = true
    }
  }
  const modalities = obj(p["modalities"])
  if (modalities !== undefined) {
    if (modalities["vision"] === true) inputModalities.push("image")
    if (modalities["audio"] === true) inputModalities.push("audio")
  }
  if (isDecision(s)) {
    const models = yield* Effect.result(Effect.tryPromise((signal) => getJSON(endpoint, "/v1/models", signal)))
    if (Result.isSuccess(models)) {
      const outs: Array<string> = []
      const data = obj(models.success)?.["data"]
      if (Array.isArray(data)) {
        for (const m of data) {
          const arch = obj(obj(m)?.["architecture"])
          const out = arch?.["output_modalities"]
          if (Array.isArray(out)) for (const o of out) if (typeof o === "string") outs.push(o)
        }
      }
      if (outs.length > 0) capabilities["decision"] = outs.includes("decisions")
    }
  }
  const rec: RuntimeCapabilities = { modelId: s.modelId, artifactSha256: sha, capabilities, inputModalities, buildInfo }
  const written = yield* Effect.result(st.recordRuntimeCapabilities(rec))
  if (Result.isFailure(written)) {
    yield* st.writeFailed("runtime-capabilities", written.failure) // the next load probes again
    return yield* Effect.fail(written.failure)
  }
  const template = [p["chat_template"], p["chat_template_tool_use"]].filter((t) => typeof t === "string").join("\0")
  return { ...rec, template: createHash("sha256").update(template).digest("hex") }
})
