// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A model's memory figure on this machine: the `memory` object of a /v1/models entry. */
import { Effect, Result } from "effect"
import { join } from "node:path"
import type { MemoryPeak } from "../catalog/annotations.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { isDecision, isEmbedding, primary, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { type Geometry, readGeometrySync } from "../gguf/gguf.ts"
import {
  estimateCatalog,
  feedDemand,
  llmReference,
  measuredCatalog,
  selectFeedPeak
} from "../memory/catalogEstimate.ts"
import { type Demand, GIB, launchShape, onProcessor, raisedToPeak, systemBytes, wholeGb } from "../memory/estimate.ts"
import { type Machine, type Room, roomFor, type Verdict } from "../memory/machine.ts"
import { READ_PEAKS, ReadError } from "../store/errors.ts"
import type { ObservedPeak } from "../store/records.ts"
import type { Store } from "../store/handle.ts"
import { chatLoads } from "./llmPlan.ts"
import { mediaShape, raiseToChatPeak } from "./plan.ts"
import { taskOf } from "./target.ts"

/** The `memory` object of a /v1/models entry, with the detail /_localbase/models shows. */
export interface Fit {
  /** What admission asks the system's memory for, in whole GiB. */
  minVramGb: number
  /** What it needs on the GPU of a computer whose GPU has its own memory, else 0. */
  gpuMemoryGb: number
  source: string
  launchShape: string
  observedPeakBytes: number | null
  /** Whether it can load here (memory/machine.ts). */
  fit: Verdict
  /** The free memory its smallest load needs. */
  freeNeededBytes: number
  /** What refuses it for good, when it can never load here. */
  refused: Room["refused"]
  /** It needs more than the graphics card holds, and can't run partly on the CPU. */
  exceedsGpu: boolean
  systemMemoryGb: number
  // Detail for /_localbase/models (not in the JSON).
  demandBytes: number
  acceleratorBytes: number
  referenceBytes: number
  referenceSource: string
  referenceShape: string
  observed: ObservedPeak | undefined
  peaks: ReadonlyArray<ObservedPeak>
  feedPeak: MemoryPeak | undefined
}

/** What a model needs free, in GiB to one decimal, rounded up. */
export const freeNeededGb = (f: Pick<Fit, "freeNeededBytes">): number => Math.ceil((f.freeNeededBytes * 10) / GIB) / 10

export const fitJson = (f: Fit) => ({
  min_vram_gb: f.minVramGb,
  source: f.source,
  launch_shape: f.launchShape,
  observed_peak_bytes: f.observedPeakBytes,
  fit: f.fit,
  free_memory_needed_gb: freeNeededGb(f),
  system_memory_gb: f.systemMemoryGb
})

/** The launch-shape key of a model's catalog reference launch: the LLM shape, or "default". */
export const referenceShape = (spec: Spec, g: Geometry | undefined): string =>
  spec.kind !== "llm" ? "default" : launchShape(llmReference(spec, g).launch)

/** A model a Service runs, whose peaks depend on the request. */
const media = (spec: Spec): boolean => taskOf(spec.kind) !== ""

/**
 * Measured > feed > estimate, raised to the highest peak seen: at the reference shape for a chat model. `g` is the installed
 * GGUF geometry; `feed` are the plannable feed peaks.
 */
export const fitFor = (
  spec: Spec,
  machine: Machine,
  g: Geometry | undefined,
  observed: ReadonlyArray<ObservedPeak>,
  feed: ReadonlyArray<MemoryPeak>
): Fit => {
  const { totalGb, unified } = machine
  let ref: Demand = estimateCatalog(spec, g)
  let source = "estimate"
  const shape = referenceShape(spec, g)
  let figureShape = shape
  let feedPeak: MemoryPeak | undefined
  const measured = measuredCatalog(spec, g)
  if (measured !== undefined) {
    ref = measured
    source = "measured"
  } else {
    feedPeak = selectFeedPeak(spec, feed, g)
    if (feedPeak !== undefined) {
      ref = feedDemand(spec, feedPeak, totalArtifactBytes(spec), 0)
      source = "feed"
      figureShape = feedPeak.launchShape
    }
  }
  const backend = media(spec) ? machine.backendOf(spec) : undefined
  if (backend?.cpuOnly === true) ref = onProcessor(ref)
  const f: Fit = {
    minVramGb: 0,
    gpuMemoryGb: 0,
    source,
    launchShape: figureShape,
    observedPeakBytes: null,
    fit: "wont-fit",
    freeNeededBytes: 0,
    refused: undefined,
    exceedsGpu: false,
    systemMemoryGb: totalGb,
    demandBytes: 0,
    acceleratorBytes: 0,
    referenceBytes: systemBytes(ref, unified),
    referenceSource: source,
    referenceShape: shape,
    observed: undefined,
    peaks: observed,
    feedPeak
  }
  let pick: ObservedPeak | undefined
  const counts = (at: string) =>
    media(spec) ? backend === undefined || at === "default" || at === mediaShape(backend.backendId) : at === shape
  for (const p of observed) {
    if (p.method !== "footprint" || !counts(p.launchShape)) continue
    if (pick === undefined || p.peakBytes > pick.peakBytes) pick = p
  }
  const demand = media(spec)
    ? raisedToPeak(ref, pick?.peakBytes ?? 0)
    : raiseToChatPeak(ref, pick === undefined ? [] : [pick], shape, !isEmbedding(spec) && !isDecision(spec))
  if (pick !== undefined && demand !== ref) {
    f.source = "observed"
    f.launchShape = pick.launchShape
    f.observedPeakBytes = pick.peakBytes
    f.observed = pick
  }
  f.demandBytes = systemBytes(demand, unified)
  f.acceleratorBytes = demand.acceleratorBytes
  f.minVramGb = wholeGb(f.demandBytes)
  if (!unified && demand.acceleratorBytes > 0) f.gpuMemoryGb = wholeGb(demand.acceleratorBytes)
  const [first, ...smaller] = media(spec) ? [demand] : chatLoads(spec, machine, g, observed, feed)
  const room = roomFor(machine, [first ?? demand, ...smaller], !media(spec))
  // Without a plan, no request can load it, whatever is free.
  f.fit = first === undefined ? "wont-fit" : room.verdict
  f.freeNeededBytes = room.freeNeededBytes
  f.refused = room.refused
  f.exceedsGpu = room.exceedsGpu
  return f
}

/**
 * A model's memory figure on this machine. Local facts (GGUF geometry, observed peaks) count only once every
 * artifact in dir is installed.
 */
export const modelFit = Effect.fnUntraced(function* (
  st: Store | undefined,
  cat: Catalog | undefined,
  spec: Spec,
  dir: string,
  machine: Machine
) {
  const feed = cat?.plannableFeedPeaks(spec) ?? []
  const { complete } = yield* installation(spec, dir)
  if (!complete) return fitFor(spec, machine, undefined, [], feed)
  let geo: Geometry | undefined
  const p = primary(spec)
  const filename = p?.filename ?? ""
  if ((spec.kind === "llm" || spec.ttsRuntime?.kind === "llama-tts") && filename.endsWith(".gguf")) {
    geo = readGeometrySync(join(dir, filename))
  }
  let peaks: ReadonlyArray<ObservedPeak> = []
  const sha = p?.sha256 ?? ""
  if (sha !== "" && st !== undefined) {
    const r = yield* Effect.result(st.observedPeaks(spec.modelId, sha))
    if (Result.isFailure(r)) {
      return yield* new ReadError({
        step: `reading the memory peaks seen for ${spec.modelId}`,
        cause: r.failure,
        kind: READ_PEAKS
      })
    }
    peaks = r.success
  }
  return fitFor(spec, machine, geo, peaks, feed)
})

/**
 * fitFor with the peaks this machine has seen for the model's primary file. When the peaks can't be read, the
 * fit is made without them and the error is returned beside it.
 */
export const observedFit = Effect.fnUntraced(function* (
  st: Store | undefined,
  cat: Catalog,
  s: Spec,
  machine: Machine
) {
  let observed: ReadonlyArray<ObservedPeak> = []
  let err: unknown
  const sha = primary(s)?.sha256 ?? ""
  if (st !== undefined && sha !== "") {
    const r = yield* Effect.result(st.observedPeaks(s.modelId, sha))
    if (Result.isFailure(r)) err = r.failure
    else observed = r.success
  }
  return { fit: fitFor(s, machine, undefined, observed, cat.plannableFeedPeaks(s)), err }
})
