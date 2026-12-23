// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A model's memory figure on this machine: the `memory` object of a /v1/models entry. */
import { Effect, Result } from "effect"
import { join } from "node:path"
import type { MemoryPeak } from "../catalog/annotations.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { primary, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { type Geometry, readGeometrySync } from "../gguf/gguf.ts"
import {
  estimateCatalog,
  feedDemand,
  llmReference,
  measuredCatalog,
  selectFeedPeak
} from "../memory/catalogEstimate.ts"
import { type Demand, launchShape, observedDemand, raisedToPeak, systemBytes, wholeGb } from "../memory/estimate.ts"
import type { MachineMemory } from "../memory/host.ts"
import { READ_PEAKS, ReadError } from "../store/errors.ts"
import type { ObservedPeak } from "../store/records.ts"
import type { Store } from "../store/handle.ts"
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
  fit: string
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

export const fitJson = (f: Fit) => ({
  min_vram_gb: f.minVramGb,
  source: f.source,
  launch_shape: f.launchShape,
  observed_peak_bytes: f.observedPeakBytes,
  fit: f.fit,
  system_memory_gb: f.systemMemoryGb
})

/** The launch-shape key of a model's catalog reference launch: the LLM shape, or "default". */
export const referenceShape = (spec: Spec, g: Geometry | undefined): string =>
  spec.kind !== "llm" ? "default" : launchShape(llmReference(spec, g).launch)

/** A model a Service runs, whose peaks depend on the request. */
const media = (spec: Spec): boolean => taskOf(spec.kind) !== ""

/**
 * Observed (reference shape first, else newest) > measured > feed > estimate. `g` is the installed
 * GGUF geometry; `feed` are the plannable feed peaks.
 */
export const fitFor = (
  spec: Spec,
  { totalGb, unified }: MachineMemory,
  g: Geometry | undefined,
  observed: ReadonlyArray<ObservedPeak>,
  feed: ReadonlyArray<MemoryPeak>
): Fit => {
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
  const f: Fit = {
    minVramGb: 0,
    gpuMemoryGb: 0,
    source,
    launchShape: figureShape,
    observedPeakBytes: null,
    fit: "",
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
  let demand = ref
  let pick: ObservedPeak | undefined
  for (const p of observed) {
    // newest first
    if (p.method !== "footprint" || p.peakBytes <= 0) continue
    if (pick === undefined) pick = p
    if (p.launchShape === shape) {
      pick = p
      break
    }
  }
  if (media(spec)) {
    // As admission (raiseToObserved): the highest seen, and it only ever raises the figure.
    pick = undefined
    for (const p of observed) {
      if (p.method === "footprint" && p.peakBytes > 0 && (pick === undefined || p.peakBytes > pick.peakBytes)) pick = p
    }
  }
  if (pick !== undefined) {
    demand = media(spec) ? raisedToPeak(ref, pick.peakBytes) : observedDemand(pick.peakBytes)
    f.source = "observed"
    f.launchShape = pick.launchShape
    f.observedPeakBytes = pick.peakBytes
    f.observed = pick
  }
  f.demandBytes = systemBytes(demand, unified)
  f.acceleratorBytes = demand.acceleratorBytes
  f.minVramGb = wholeGb(f.demandBytes)
  if (!unified && demand.acceleratorBytes > 0) f.gpuMemoryGb = wholeGb(demand.acceleratorBytes)
  if (totalGb <= f.minVramGb) f.fit = "wont-fit"
  else if (totalGb - f.minVramGb < 4 || f.minVramGb / totalGb > 0.75) f.fit = "tight"
  else f.fit = "fits"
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
  memory: MachineMemory
) {
  const feed = cat?.plannableFeedPeaks(spec) ?? []
  const { complete } = yield* installation(spec, dir)
  if (!complete) return fitFor(spec, memory, undefined, [], feed)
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
  return fitFor(spec, memory, geo, peaks, feed)
})

/**
 * fitFor with the peaks this machine has seen for the model's primary file. When the peaks can't be read, the
 * fit is made without them and the error is returned beside it.
 */
export const observedFit = Effect.fnUntraced(function* (
  st: Store | undefined,
  cat: Catalog,
  s: Spec,
  memory: MachineMemory
) {
  let observed: ReadonlyArray<ObservedPeak> = []
  let err: unknown
  const sha = primary(s)?.sha256 ?? ""
  if (st !== undefined && sha !== "") {
    const r = yield* Effect.result(st.observedPeaks(s.modelId, sha))
    if (Result.isFailure(r)) err = r.failure
    else observed = r.success
  }
  return { fit: fitFor(s, memory, undefined, observed, cat.plannableFeedPeaks(s)), err }
})
