// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Catalog facts and device state for one model: the /_localbase/models entries, `models show`, and
 * the catalog query both the API and the CLI filter with. It never starts runtimes, downloads or
 * hashes files.
 */
import { Effect, Result } from "effect"
import { join } from "node:path"
import type { AnnotationSummary, MemoryPeak } from "../catalog/annotations.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import {
  artifactSource,
  type Capability,
  familyName,
  isDecision,
  isEmbedding,
  name,
  primary,
  type Spec,
  type Unsupported
} from "../catalog/spec.ts"
import { imageSizesFor } from "../catalog/imageSizes.ts"
import { compare, fold } from "../collate/collate.ts"
import { capabilitiesFor, type Mismatch, mismatchJson } from "../runtime/capabilities.ts"
import { loadable, type Machine } from "../memory/machine.ts"
import { type Fit, fitFor, freeNeededGb, modelFit } from "../runtime/fit.ts"
import type { Snapshot } from "../runtime/supervisor.ts"
import { type Config, KINDS } from "../store/config.ts"
import { READ_PEAKS, ReadError } from "../store/errors.ts"
import type { Store } from "../store/handle.ts"
import type { ObservedPeak, Voice } from "../store/records.ts"

export interface Artifact {
  readonly role: string
  readonly filename: string
  readonly source: { readonly repositoryUrl: string; readonly revision: string } | null
  readonly sha256: string | null
  readonly sizeBytes: number | null
}

export interface Peak {
  readonly peakBytes: number
  readonly launchShape: string
  readonly method: string
  readonly observedAt: string
}

export interface Memory {
  minimumVramEstimateGb: number
  /** What it needs on a GPU with its own memory; 0 where the GPU shares the system's. */
  gpuMemoryGb: number
  storageEstimateGb: number
  source: string
  demandBytes: number
  launchShape: string
  reference: { source: string; bytes: number; launchShape: string; hardware?: string }
  observedPeaks: Array<Peak>
  observed: Peak | null
  feedPeak: unknown
  fit: { verdict: string; systemMemoryGb: number; freeMemoryNeededGb: number; exceedsGpu: boolean }
}

export interface CapabilityResolution {
  readonly capabilities: ReadonlyArray<Capability>
  readonly mismatches: ReadonlyArray<Mismatch>
  readonly inputModalities: { readonly values: ReadonlyArray<string>; readonly source: string }
}

export interface CatalogInfo {
  readonly name: string
  readonly displayName: string
  readonly provider: string
  readonly source: string
  readonly revision: string
  readonly kind: string
  readonly qualificationState: string
  readonly trust: string
  readonly catalogTier: string
  readonly catalogFeed: string | null
  readonly commercialStatus: string
  readonly summary: string
  readonly notes: string
  readonly quantization: string
  readonly features: ReadonlyArray<string>
  readonly artifacts: ReadonlyArray<Artifact> | null
  readonly memory: Memory
  /** The kind-specific object, or null. */
  readonly capabilities: Record<string, unknown> | null
  readonly inputModalities: ReadonlyArray<string>
  readonly outputModalities: ReadonlyArray<string>
  readonly contextWindowTokens: number | null
  readonly maxOutputTokens: null
  readonly unsupportedCapabilities: ReadonlyArray<Unsupported>
  readonly feedAnnotation: AnnotationSummary | null
  readonly capabilityResolution: CapabilityResolution
}

export interface Runtime {
  readonly configured: boolean
  readonly state: string
  readonly executionSlots: number | null
  readonly activeAdmissions: number | null
  readonly availableExecutionSlots: number | null
  readonly immediateDispatchAvailable: boolean | null
  readonly queuedRequests: number | null
  readonly waitingCapacity: number | null
  readonly availableWaitingCapacity: number | null
}

/** One model's metadata. Its JSON is {@link modelJson}. */
export interface Model {
  readonly object: string
  readonly id: string
  readonly catalog: CatalogInfo
  readonly device: { readonly selected: boolean; readonly installed: boolean; readonly runtime: Runtime | null }
}

const unsupportedJson = (u: Unsupported) => ({
  id: u.id,
  supported: u.supported,
  source: u.source,
  verified: u.verified,
  reason: u.reason
})

export const modelJson = (m: Model): Record<string, unknown> => {
  const c = m.catalog
  return {
    object: m.object,
    id: m.id,
    catalog: {
      ...c,
      unsupportedCapabilities: c.unsupportedCapabilities.map(unsupportedJson),
      capabilityResolution: {
        capabilities: c.capabilityResolution.capabilities.map((x) => ({ id: x.id, source: x.source })),
        mismatches: c.capabilityResolution.mismatches.map(mismatchJson),
        inputModalities: c.capabilityResolution.inputModalities
      }
    },
    device: m.device
  }
}

/** The `features` tags: capability ids and how the model runs. */
export const features = (s: Spec): Array<string> => {
  const tags = s.capabilities.map((c) => c.id)
  if (s.outputFormat !== "") tags.push(s.outputFormat + "-output")
  if (s.ttsRuntime?.kind === "llama-tts") tags.push("catalog-reference-voices")
  if (s.ttsRuntime?.kind === "kokoro") tags.push("bundled-native-voices")
  if (s.experimentalRuntime) tags.push("experimental")
  if (s.videoCatalogOnly) tags.push("catalog-only")
  if (s.diffusionWeightsOnly) tags.push("diffusion-weights-only")
  return tags
}

const IMAGE_LORA_MAX_STRENGTH = 2

const intField = (o: unknown, k: string): number => {
  if (typeof o !== "object" || o === null) return 0
  const v: unknown = Reflect.get(o, k)
  return typeof v === "number" && Number.isInteger(v) ? v : 0
}

/** The kind-specific `capabilities` object (keys sorted), or null. */
export const kindCapabilities = (s: Spec, voices: ReadonlyArray<Voice>): Record<string, unknown> | null => {
  if (isEmbedding(s)) {
    const d = s.llmRuntime?.dimensions
    return { dimensions: { minimum: intField(d, "minimum"), maximum: intField(d, "maximum") }, kind: "embedding" }
  }
  if (isDecision(s)) return { kind: "decision" }
  const tts = s.ttsRuntime
  if (s.kind === "tts" && tts?.kind === "llama-tts") {
    const values = ["default", ...tts.referenceVoices.map((v) => v.name), ...voices.map((v) => v.id)]
    return {
      kind: "speech",
      outputFormats: ["wav"],
      voice: {
        custom: voices.map((v) => ({ name: v.name, requestValue: v.id })),
        defaultRequestValue: "default",
        references: tts.referenceVoices.map((v) => ({
          license: v.license,
          name: v.name,
          provenanceUrl: v.provenanceUrl
        })),
        requestValues: values,
        selection: "catalog-reference"
      }
    }
  }
  if (s.kind === "tts" && tts?.kind === "kokoro") {
    return {
      kind: "speech",
      outputFormats: ["wav"],
      voice: {
        defaultRequestValue: tts.defaultVoice,
        requestValues: tts.voices.map((v) => v.name),
        selection: "bundled-native"
      }
    }
  }
  if (s.videoRuntime !== undefined) {
    const q = s.videoRuntime.qualification
    return {
      fps: q.fps,
      frames: q.maxFrames,
      height: q.maxHeight,
      jobDeadlineMs: q.jobDeadlineMs,
      kind: "video",
      mode: s.videoRuntime.mode,
      outputFormats: ["mp4"],
      width: q.maxWidth
    }
  }
  if (s.kind === "image") {
    const l = s.imageLaunchOptions?.lora
    const lora = l && {
      defaultStrength: l.defaultStrength,
      maximum: IMAGE_LORA_MAX_STRENGTH,
      minimum: 0,
      trigger: l.trigger !== "" ? l.trigger : null
    }
    return { kind: "image", ...(lora ? { lora } : {}), sizes: imageSizesFor(s) }
  }
  return null
}

/** The highest catalog tier that contributed to the entry. */
export const tier = (s: Pick<Spec, "tier" | "trust">): string =>
  s.tier !== "" ? s.tier : s.trust === "qualified" ? "built-in" : "user"

/** The feed URL behind a remote entry, without query, fragment or credentials. */
const feedOf = (s: Spec): string | null => {
  if (s.origin !== "remote" || s.layerPath === "") return null
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:[^/?#@]*@)?([^/?#]*)([^?#]*)/.exec(s.layerPath)
  if (m === null || (m[2] ?? "") === "") return null
  const path = m[3] ?? ""
  return (m[1] ?? "").toLowerCase() + "://" + (m[2] ?? "").toLowerCase() + (path === "" ? "/" : path)
}

/** What a projection reads besides the spec. */
export interface Input {
  readonly store: Store | undefined
  readonly rootDir: string
  readonly config: Config
  readonly memory: Machine
  readonly voices?: ReadonlyArray<Voice>
  /** The LLM runtime state (gateway only). */
  readonly snapshot?: Snapshot | undefined
  /** Supplies the feed annotations in force (undefined: none). */
  readonly catalog?: Catalog | undefined
  /** For the CLI: uses observed peaks without the installation rule or geometry. */
  readonly cli?: boolean
}

const peakOf = (p: ObservedPeak): Peak => ({
  peakBytes: p.peakBytes,
  launchShape: p.launchShape,
  method: p.method,
  observedAt: p.observedAt ?? ""
})

const feedPeaks = (cat: Catalog | undefined, spec: Spec): ReadonlyArray<MemoryPeak> =>
  cat?.plannableFeedPeaks(spec) ?? []

/**
 * Builds one model's metadata. A read it couldn't do comes back with the model, which leaves out only what
 * needed that read.
 */
export const project = Effect.fnUntraced(function* (input: Input, spec: Spec) {
  const dir = join(input.rootDir, "models", spec.kind)
  const { complete: installed } = yield* installation(spec, dir)
  const problems: Array<ReadError> = []
  let fit: Fit
  const peaksFailed = (err: unknown): Fit => {
    problems.push(
      err instanceof ReadError
        ? err
        : new ReadError({ step: `reading the memory peaks seen for ${spec.modelId}`, cause: err, kind: READ_PEAKS })
    )
    return fitFor(spec, input.memory, undefined, [], feedPeaks(input.catalog, spec))
  }
  if (input.cli === true) {
    const sha = primary(spec)?.sha256 ?? ""
    const r =
      sha !== "" && input.store !== undefined
        ? yield* Effect.result(input.store.observedPeaks(spec.modelId, sha))
        : Result.succeed<ReadonlyArray<ObservedPeak>>([])
    fit = Result.isFailure(r)
      ? peaksFailed(r.failure)
      : fitFor(spec, input.memory, undefined, r.success, feedPeaks(input.catalog, spec))
  } else {
    const r = yield* Effect.result(modelFit(input.store, input.catalog, spec, dir, input.memory))
    fit = Result.isFailure(r) ? peaksFailed(r.failure) : r.success
  }
  const figuresMissing = problems.length > 0
  const res = yield* capabilitiesFor(input.store, input.catalog, spec, dir)
  if (res.readProblem !== undefined) problems.push(res.readProblem)

  const memory: Memory = {
    minimumVramEstimateGb: fit.minVramGb,
    gpuMemoryGb: fit.gpuMemoryGb,
    storageEstimateGb: spec.storageGb,
    source: fit.source,
    demandBytes: fit.demandBytes,
    launchShape: fit.launchShape,
    reference: { source: fit.referenceSource, bytes: fit.referenceBytes, launchShape: fit.referenceShape },
    observedPeaks: fit.peaks.map(peakOf),
    observed: fit.observed !== undefined ? peakOf(fit.observed) : null,
    feedPeak: null,
    fit: {
      verdict: fit.fit,
      systemMemoryGb: fit.systemMemoryGb,
      freeMemoryNeededGb: freeNeededGb(fit),
      exceedsGpu: fit.exceedsGpu
    }
  }
  // every checked-in record shares one machine
  if (fit.referenceSource === "measured") memory.reference.hardware = MEASUREMENT_HARDWARE
  const p = fit.feedPeak
  if (p !== undefined) {
    memory.reference.launchShape = p.launchShape
    if (fit.referenceSource !== "measured" && p.hardware !== "") memory.reference.hardware = p.hardware
    memory.feedPeak = {
      hardware: p.hardware,
      launchShape: p.launchShape,
      measuredAt: p.measuredAt,
      peakBytes: p.peakBytes,
      variant: p.variant
    }
  }
  if (figuresMissing) {
    // These all rest on what was seen of it. The reference and the storage figure don't.
    memory.minimumVramEstimateGb = 0
    memory.gpuMemoryGb = 0
    memory.demandBytes = 0
    memory.source = "unavailable"
    memory.fit.verdict = "unknown"
    memory.fit.freeMemoryNeededGb = 0
    memory.fit.exceedsGpu = false
  }
  const artifacts = spec.artifacts.map((a): Artifact => ({
    role: a.role,
    filename: a.filename,
    source: a.source !== undefined ? artifactSource(a) : null,
    sha256: a.sha256 !== "" ? a.sha256 : null,
    sizeBytes: a.expectedSizeBytes > 0 ? a.expectedSizeBytes : null
  }))
  const catalog: CatalogInfo = {
    name: familyName(spec),
    displayName: name(spec),
    provider: spec.provider,
    source: spec.source,
    revision: spec.repositoryRevision,
    kind: spec.kind,
    qualificationState: spec.qualificationState,
    trust: spec.trust,
    catalogTier: tier(spec),
    catalogFeed: feedOf(spec),
    commercialStatus: spec.commercialStatus,
    summary: spec.catch,
    notes: spec.notes,
    quantization: spec.quant,
    features: features(spec),
    artifacts: artifacts.length > 0 ? artifacts : null,
    memory,
    capabilities: kindCapabilities(spec, input.voices ?? []),
    inputModalities: spec.inputModalities,
    outputModalities: spec.outputModalities,
    contextWindowTokens: spec.contextWindowTokens ?? null,
    maxOutputTokens: null,
    unsupportedCapabilities: spec.unsupportedCapabilities,
    feedAnnotation: input.catalog?.annotationSummaryFor(spec) ?? null,
    capabilityResolution: {
      capabilities: res.capabilities,
      mismatches: res.mismatches,
      inputModalities: { values: res.inputModalities, source: res.inputSource }
    }
  }
  const selected = KINDS.some((k) => (input.config.selected[k] ?? []).includes(spec.modelId))
  const snap = input.snapshot
  const runtime = snap !== undefined && spec.kind === "llm" && snap.modelId === spec.modelId ? runtimeView(snap) : null
  const model: Model = {
    object: "localbase.model",
    id: spec.modelId,
    catalog,
    device: { selected, installed, runtime }
  }
  return { model, problems }
})

const runtimeView = (snap: Snapshot): Runtime => {
  const free = Math.max(0, snap.slots - snap.active)
  const slotted = snap.slots > 0
  return {
    configured: snap.state !== "disabled",
    state: snap.state,
    executionSlots: slotted ? snap.slots : null,
    activeAdmissions: snap.active,
    availableExecutionSlots: slotted ? free : null,
    immediateDispatchAvailable: slotted
      ? snap.accepting && snap.state === "running" && free > 0 && snap.waiting === 0
      : null,
    queuedRequests: snap.waiting,
    waitingCapacity: snap.capacity,
    availableWaitingCapacity: snap.accepting ? Math.max(0, snap.capacity - snap.waiting) : 0
  }
}

const FIT_RANK: { readonly [verdict: string]: number } = { fits: 0, tight: 1, unlikely: 2, "wont-fit": 3 }
const UNKNOWN_FIT_RANK = 4
const SORT_KEYS = ["name", "size", "memory", "fit", "context"]
const LICENSE_NAMES = ["open", "conditional", "prohibited"]

const listParam = (values: ReadonlyArray<string>, allowed: (v: string) => boolean): Array<string> =>
  values.flatMap((v) =>
    v
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p !== "" && allowed(p))
  )

/** Sorts a model whose figure couldn't be read after the ones that have one. */
const rankOfFit = (verdict: string): number => FIT_RANK[verdict] ?? UNKNOWN_FIT_RANK

/**
 * Filters and sorts by the optional q, kind, capability, fit, installed, license, sort and reverse
 * parameters; unknown values are dropped, and without a sort the catalog order is kept.
 */
export const query = (data: ReadonlyArray<Model>, q: URLSearchParams): Array<Model> =>
  queryWithText(data, q, (m) => [m.catalog.name, m.catalog.quantization, m.catalog.summary])

/** Query with the free text search matches besides the id and display name. */
export const queryWithText = (
  data: ReadonlyArray<Model>,
  q: URLSearchParams,
  text: (m: Model) => ReadonlyArray<string>
): Array<Model> => {
  const search = (q.get("q") ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t !== "")
  const kinds = listParam(q.getAll("kind"), (k) => KINDS.includes(k))
  const caps = listParam(q.getAll("capability"), () => true)
  const fits = listParam(q.getAll("fit"), (f) => Object.hasOwn(FIT_RANK, f))
  const licenses = listParam(q.getAll("license"), (l) => LICENSE_NAMES.includes(l))
  const installed = q.get("installed") ?? ""
  const out = data.filter((m) => {
    const c = m.catalog
    const effective = new Set(c.capabilityResolution.capabilities.map((x) => x.id))
    if (kinds.length > 0 && !kinds.includes(c.kind)) return false
    if ((installed === "true" || installed === "false") && m.device.installed !== (installed === "true")) return false
    if (fits.length > 0 && !fits.includes(c.memory.fit.verdict)) return false
    if (licenses.length > 0 && !licenses.includes(c.commercialStatus)) return false
    if (caps.some((x) => !effective.has(x))) return false
    const hay = [m.id, c.displayName, ...text(m)].join("\n").toLowerCase()
    return search.every((t) => hay.includes(t))
  })
  const sortKey = q.get("sort") ?? ""
  const reverse = q.get("reverse") === "true"
  if (!SORT_KEYS.includes(sortKey)) return reverse ? out.reverse() : out
  const nameOf = (m: Model) => m.catalog.displayName
  return out.sort((a, b) => {
    const missA = sortKey === "context" && a.catalog.contextWindowTokens === null
    const missB = sortKey === "context" && b.catalog.contextWindowTokens === null
    if (missA !== missB) return missB ? -1 : 1
    let cmp = 0
    if (!missA) {
      const ma = a.catalog.memory
      const mb = b.catalog.memory
      switch (sortKey) {
        case "name":
          cmp = fold(nameOf(a), nameOf(b))
          break
        case "size":
          cmp = ma.storageEstimateGb - mb.storageEstimateGb
          break
        case "memory":
          cmp = ma.minimumVramEstimateGb - mb.minimumVramEstimateGb
          break
        case "fit":
          cmp = rankOfFit(ma.fit.verdict) - rankOfFit(mb.fit.verdict)
          if (cmp === 0) cmp = ma.minimumVramEstimateGb - mb.minimumVramEstimateGb
          break
        case "context":
          cmp = (b.catalog.contextWindowTokens ?? 0) - (a.catalog.contextWindowTokens ?? 0)
          break
      }
    }
    if (cmp === 0) cmp = compare(nameOf(a), nameOf(b))
    if (cmp === 0) cmp = compare(a.id, b.id)
    return reverse ? -cmp : cmp
  })
}

/**
 * `models recommend`'s picks: at most six of these models of one kind that load on this computer, or fit in
 * gpuGb of a GPU's memory when given.
 * LLMs come largest first and leave out those with their own runtime; other kinds come smallest on disk
 * first. Video has none.
 */
export const recommend = (
  cat: Catalog,
  models: ReadonlyArray<Spec>,
  kind: string,
  memory: Machine,
  gpuGb?: number
): Array<Spec> => {
  const fit = (s: Spec) => fitFor(s, memory, undefined, [], cat.plannableFeedPeaks(s))
  const minGb = (s: Spec) => fit(s).minVramGb
  const fits = (s: Spec) => (gpuGb === undefined ? loadable(fit(s).fit) : (fit(s).gpuMemoryGb || minGb(s)) <= gpuGb)
  const picks = models.filter(
    (s) => s.kind === kind && kind !== "video" && fits(s) && !(kind === "llm" && s.llmRuntime !== undefined)
  )
  picks.sort((a, b) => (kind === "llm" ? minGb(b) - minGb(a) : a.storageGb - b.storageGb))
  return picks.slice(0, 6)
}

/** The machine every checked-in memory record was measured on. */
export const MEASUREMENT_HARDWARE = "Apple M-series 64 GiB, macOS 26"
