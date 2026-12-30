// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Plain-language wording shared by `models show` and the browser UI. */
import type { AnnotationSummary } from "../catalog/annotations.ts"
import { fixed1 } from "../obs/read.ts"
import type { Mismatch } from "../runtime/capabilities.ts"
import { MEASUREMENT_HARDWARE, type Model } from "./meta.ts"

type Labels = { readonly [k: string]: string }

export const MODE_LABELS: Labels = {
  llm: "Chat",
  image: "Image",
  tts: "Speech",
  stt: "Transcription",
  video: "Video",
  embedding: "Embeddings",
  decision: "Decision"
}
export const LICENSE_LABELS: Labels = {
  open: "Commercial use OK",
  conditional: "Commercial use with conditions",
  prohibited: "Non-commercial only"
}
export const TRUST_LABELS: Labels = {
  qualified: "Qualified by LocalBase",
  community: "Community catalog, not qualified",
  user: "Added by you, not qualified",
  modified: "Qualified entry you changed; reference measurements no longer apply"
}
export const TIER_LABELS: Labels = { "built-in": "Built-in catalog", remote: "Remote catalog", user: "Your catalog" }
export const MEMORY_FIGURE_LABELS: Labels = {
  estimate: "Estimate",
  measured: "Measured",
  feed: "Measured (catalog feed)",
  observed: "Seen on this machine"
}
export const FIT_LABELS: Labels = {
  fits: "Fits",
  tight: "Tight fit",
  unlikely: "Unlikely to load",
  "wont-fit": "Never loads here"
}
export const SOURCE_LABELS: Labels = {
  declared: "Listed in the catalog",
  detected: "Found in the installed files",
  runtime: "Reported by the running engine"
}
export const CAPABILITY_LABELS: Labels = {
  "text-generation": "Text generation",
  "tool-calling": "Tool calling",
  reasoning: "Reasoning",
  embeddings: "Embeddings",
  decision: "Decisions",
  "code-generation": "Code generation",
  "code-editing": "Code editing",
  "code-retrieval": "Code retrieval",
  "agentic-coding": "Agentic coding",
  "long-context": "Long context",
  multilingual: "Multilingual",
  translation: "Translation",
  "speech-to-text": "Speech to text",
  "text-to-speech": "Text to speech",
  "text-to-image": "Text to image",
  "image-to-image": "Image editing",
  "text-to-video": "Text to video",
  "image-to-video": "Image to video",
  "speech-to-video": "Speech to video",
  "mixture-of-experts": "Mixture of experts"
}

const label = (m: Labels, k: string): string => m[k] ?? ""

export const capabilityLabel = (id: string): string => CAPABILITY_LABELS[id] ?? id

const GIB = 2 ** 30

/** Memory, in GiB with one decimal. Files are in GB: see {@link formatFileSize}. */
export const formatGiB = (b: number): string => `${fixed1(b / GIB)} GiB`

/** Scales small files so they do not show as 0.0 GB. */
export const formatFileSize = (b: number | null | undefined): string => {
  if (b === null || b === undefined) return "Unknown size"
  if (b < 1e6) return `${Math.max(1, goRound(b / 1e3))} KB`
  if (b < 1e9) return `${fixed1(b / 1e6)} MB`
  return `${fixed1(b / 1e9)} GB`
}

/** Half away from zero. */
const goRound = (x: number): number => Math.sign(x) * Math.round(Math.abs(x))

/** Formats n with comma separators, as toLocaleString("en-US"). */
export const thousands = (n: number): string => {
  const s = String(Math.abs(Math.trunc(n)))
  const grouped = s.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  return n < 0 ? "-" + grouped : grouped
}

export const formatTokens = (n: number): string => thousands(n) + " tokens"

/** Puts a launch-shape key in words; unknown keys are returned unchanged. */
export const describeLaunchShape = (shape: string): string => {
  if (shape === "default") return "standard settings"
  if (shape.startsWith("backend=")) return "the " + shape.slice("backend=".length) + " backend"
  const parts = new Map<string, string>()
  for (const p of shape.split(";")) {
    const i = p.indexOf("=")
    parts.set(i < 0 ? p : p.slice(0, i), i < 0 ? "" : p.slice(i + 1))
  }
  const ctx = atoi(parts.get("ctx") ?? "")
  const slots = atoi(parts.get("slots") ?? "")
  const kv = parts.get("kv") ?? ""
  if (ctx === undefined || slots === undefined || kv === "") return shape
  const i = kv.indexOf("/")
  const k = i < 0 ? kv : kv.slice(0, i)
  const v = i < 0 ? "" : kv.slice(i + 1)
  const cache = k === v ? k : kv
  return `${thousands(ctx)}-token context, ${slots} ${slots === 1 ? "request" : "requests"} at a time, ${cache} cache`
}

/** An optionally signed base-10 int64. */
const atoi = (s: string): number | undefined => {
  if (!/^[+-]?\d+$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : undefined
}

const round1 = (v: number): string => String(goRound(v * 10) / 10)

/** The fit, with the free memory the model needs before it loads, or that the graphics card is too small for it. */
export const describeFit = (verdict: string, freeNeededGb: number, systemGb: number, exceedsGpu = false): string => {
  const words = label(FIT_LABELS, verdict)
  if (verdict === "wont-fit" || verdict === "unknown") return words
  return exceedsGpu
    ? `${words}, needs more than this graphics card's memory`
    : `${words}, needs ${round1(freeNeededGb)} of ${round1(systemGb)} GiB free`
}

const SENTENCE_END = /[.!?]$/

/** Explains disagreeing capability sources. */
export const describeMismatch = (m: Mismatch): string => {
  const facts = [m.declared ? "the catalog lists it" : "the catalog doesn't list it"]
  if (m.detected !== undefined) {
    facts.push(m.detected ? "the installed files support it" : "the installed files don't support it")
  }
  if (m.runtime !== undefined) {
    facts.push(m.runtime ? "the running engine reports it" : "the running engine doesn't report it")
  }
  if (m.verified !== undefined) facts.push(m.verified ? "it worked when tried here" : "it failed when tried here")
  const joined =
    facts.length === 2
      ? `${facts[0]}, but ${facts[1]}`
      : `${facts.slice(0, -1).join(", ")}, and ${facts[facts.length - 1] ?? ""}`
  const lbl = capabilityLabel(m.id)
  const reason = m.unsupportedReason ?? ""
  if (reason !== "") {
    if (m.effective) {
      return `${lbl}: the catalog marks it verified unsupported (${reason}), but a runtime round-trip succeeded. Treated as available, going by the round-trip.`
    }
    const claims: Array<string> = []
    if (m.detected === true) claims.push("the installed files claim it")
    if (m.runtime === true) claims.push("the engine's template flags claim it")
    const despite = claims.length > 0 ? ` This holds even though ${claims.join(" and ")}.` : ""
    const end = SENTENCE_END.test(reason) ? "" : "."
    return `${lbl}: verified unsupported. ${reason}${end}${despite} Treated as unavailable until a runtime round-trip proves otherwise.`
  }
  const decider =
    m.verified !== undefined
      ? "the try"
      : m.runtime !== undefined
        ? "the running engine"
        : m.detected !== undefined
          ? "the installed files"
          : "the catalog"
  return `${lbl}: ${joined}. Treated as ${m.effective ? "available" : "unavailable"}, going by ${decider}.`
}

/** The lines `models show` prints. */
export const detailLines = (
  m: Model,
  installed: boolean,
  enabled: boolean,
  isDefault: boolean,
  catalogPath: string
): Array<string> => {
  const c = m.catalog
  let mode = label(MODE_LABELS, c.kind)
  const k = c.capabilities?.["kind"]
  if (k === "embedding" || k === "decision") mode = label(MODE_LABELS, k)
  if (c.qualificationState === "experimental") mode += " (experimental, not yet qualified)"
  const status = [installed ? "Installed" : "Not installed", enabled ? "Enabled" : "Disabled"]
  if (isDefault) status.push("Default")
  let cat = label(TRUST_LABELS, c.trust) + " · " + label(TIER_LABELS, c.catalogTier)
  if (catalogPath !== "") cat += ` (${catalogPath})`
  const ctx =
    c.contextWindowTokens !== null
      ? formatTokens(c.contextWindowTokens)
      : c.kind === "llm"
        ? "Not listed in the catalog"
        : "Not applicable"
  const lines = [
    c.displayName,
    "  ID:             " + m.id,
    "  Type:           " + mode,
    "  Status:         " + status.join(" · "),
    "  License:        " + label(LICENSE_LABELS, c.commercialStatus),
    "  Catalog:        " + cat,
    "  Publisher:      " + c.provider,
    "  Source:         " + c.source + " (revision " + c.revision + ")",
    "  Context length: " + ctx,
    "  Quantization:   " + c.quantization,
    "  Summary:        " + c.summary
  ]
  if (c.notes !== "") lines.push("  Notes:          " + c.notes)
  lines.push("", "Files")
  for (const a of c.artifacts ?? []) {
    let l = "  " + a.filename + " · " + formatFileSize(a.sizeBytes)
    if (a.role === "supplementary") l += " · supporting file"
    if (a.source !== null) l += " · from " + a.source.repositoryUrl + " (revision " + a.source.revision + ")"
    lines.push(l)
  }
  lines.push("", "Capabilities")
  if (c.capabilityResolution.capabilities.length === 0) lines.push("  None listed")
  for (const cp of c.capabilityResolution.capabilities) {
    lines.push("  " + capabilityLabel(cp.id) + " · " + label(SOURCE_LABELS, cp.source))
  }
  for (const u of c.unsupportedCapabilities) {
    lines.push("  " + capabilityLabel(u.id) + " · Verified unsupported: " + u.reason)
  }
  for (const mm of c.capabilityResolution.mismatches) lines.push("  Note: " + describeMismatch(mm))
  const mem = c.memory
  lines.push(
    "",
    "Memory",
    `  Planning min:   ${mem.minimumVramEstimateGb} GiB (${label(MEMORY_FIGURE_LABELS, mem.source).toLowerCase()})`
  )
  if (mem.gpuMemoryGb > 0) lines.push(`  GPU memory:     ${mem.gpuMemoryGb} GiB`)
  lines.push(
    `  ${label(MEMORY_FIGURE_LABELS, mem.reference.source)}: ${formatGiB(mem.reference.bytes)} with ${describeLaunchShape(mem.reference.launchShape)} (${describeMemoryBasis(mem.reference.source, mem.reference.hardware ?? "")})`
  )
  for (const p of mem.observedPeaks) {
    const day = p.observedAt.length > 10 ? p.observedAt.slice(0, 10) : p.observedAt
    lines.push(`  Seen on this machine: ${formatGiB(p.peakBytes)} with ${describeLaunchShape(p.launchShape)}, ${day}`)
  }
  if (mem.source === "observed") lines.push(`  Clear these:    local-base models forget-peaks ${m.id}`)
  lines.push(
    "  This machine:   " +
      describeFit(mem.fit.verdict, mem.fit.freeMemoryNeededGb, mem.fit.systemMemoryGb, mem.fit.exceedsGpu)
  )
  lines.push("  Note:           " + PLANNING_MINIMUM_NOTE)
  if (c.feedAnnotation !== null) lines.push("", ...feedAnnotationLines(c.feedAnnotation))
  return lines
}

const FEED_STATUS_LABELS: Labels = { qualified: "Qualified by LocalBase", verified: "Verified by LocalBase" }

const describeFeedShape = (shape: string): string => {
  const d = describeLaunchShape(shape)
  return d !== shape ? d : shape.split(";").join(", ")
}

/** The "From the catalog feed" section of models show. */
export const feedAnnotationLines = (a: AnnotationSummary): Array<string> => {
  const status = a.status !== null ? label(FEED_STATUS_LABELS, a.status) : "Not qualified or verified"
  const file = a.file !== null ? " · " + a.file : ""
  const lines = [
    "From the catalog feed",
    "  Status:         " + status,
    "  Published for:  " + a.repo + file + " at " + a.revision
  ]
  if (!a.revisionMatch) {
    lines.push(
      "  Note:           The feed describes another revision than the one pinned here, so its marks are not applied."
    )
  }
  for (const p of a.memoryPeaks) {
    lines.push(
      `  Measured peak:  ${formatGiB(p.peakBytes)} with ${describeFeedShape(p.launchShape)} (${p.variant} on ${p.hardware}, ${p.measuredAt})`
    )
  }
  if (a.recipe !== null) {
    lines.push(
      `  Recipe:         ${a.recipe.fileCount} files, ${formatFileSize(a.recipe.totalBytes)}, pinned by sha256`
    )
  }
  for (const m of a.unsupportedCapabilities) {
    const note = m.applied ? "" : a.revisionMatch ? " (not applied: your entry declares it)" : " (not applied)"
    lines.push("  " + m.label + " · Verified unsupported: " + m.reason + note)
  }
  return lines
}

export { MEASUREMENT_HARDWARE }

/** Names the computed minimum (minVramGb in JSON): a planning figure at one launch shape, never "VRAM needed". */
export const PLANNING_MINIMUM_LABEL = "Planning minimum"

export const PLANNING_MINIMUM_NOTE =
  "The planning minimum is the memory LocalBase asks for before it loads the model at the stated launch settings, rounded up. The memory reserve is on top. Other settings or machines need different amounts."

/** Says how a reference figure was obtained, such as "measured on Apple M-series 64 GiB, macOS 26". */
export const describeMemoryBasis = (source: string, hardware: string): string => {
  if (source === "estimate") return "formula estimate, not measured"
  if (source === "observed") return "peak recorded on this machine"
  return hardware !== "" ? "measured on " + hardware : "measured"
}
