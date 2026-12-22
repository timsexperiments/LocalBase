// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The memory a media backend is admitted with. */
import { Effect, Result } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import { primary, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { estimateCatalog, feedDemand, measuredCatalog, selectFeedPeak } from "../memory/catalogEstimate.ts"
import { type Demand, GIB } from "../memory/estimate.ts"
import { errorText } from "../shared/errors.ts"
import type { Store } from "../store/handle.ts"
import { mediaShape, raiseToObserved } from "./plan.ts"
import { cpuOnlyBackend, declaredDemand, type Target, weightsBytes } from "./target.ts"

/**
 * A catalog model's demand: the checked-in measurement, else a feed peak for exactly this file and
 * launch, else the estimate. A local file larger than the catalog's adds its extra bytes.
 */
export const catalogServiceDemand = (cat: Catalog, spec: Spec, localBytes: number): Demand => {
  const catalogBytes = totalArtifactBytes(spec)
  let d: Demand
  const measured = measuredCatalog(spec, undefined)
  if (measured !== undefined) d = { ...measured, confidence: "measured" }
  else {
    const p = selectFeedPeak(spec, cat.plannableFeedPeaks(spec), undefined)
    d = p !== undefined ? feedDemand(spec, p, catalogBytes, 0) : estimateCatalog(spec, undefined)
  }
  const extra = localBytes - catalogBytes
  if (extra <= 0 || d.unifiedBytes <= 0) return d
  return {
    ...d,
    unifiedBytes: d.unifiedBytes + extra,
    hostBytes: d.hostBytes + extra,
    acceleratorBytes: d.acceleratorBytes + extra
  }
}

/**
 * The catalog estimate for catalog models, the declared rule for custom backends, otherwise the
 * weights plus a fixed runtime allowance.
 */
export const estimatedDemand = (catalog: Catalog, t: Target): Demand => {
  if (t.backend.adapter === "process-openai/v1" && t.backend.launch?.memory !== undefined) {
    return declaredDemand(weightsBytes(t), t.backend)
  }
  const spec = catalog.byId(t.modelId)
  if (spec !== undefined && !t.imported) {
    const d = catalogServiceDemand(catalog, spec, weightsBytes(t))
    if (d.unifiedBytes > 0) return d
  }
  const b = weightsBytes(t) + GIB
  return { unifiedBytes: b, hostBytes: b, acceleratorBytes: b, confidence: "estimated" }
}

/** The estimate, or what the backend was seen to need if that is more. */
export const serviceDemand = Effect.fn("service.demand")(function* (
  catalog: Catalog,
  store: Store | undefined,
  t: Target
): Effect.fn.Return<Demand> {
  const estimate = estimatedDemand(catalog, t)
  const d =
    process.platform === "win32" && cpuOnlyBackend(t.backend)
      ? { ...estimate, hostBytes: Math.max(estimate.hostBytes, estimate.unifiedBytes), acceleratorBytes: 0 }
      : estimate
  const spec = catalog.byId(t.modelId)
  const sha = spec === undefined ? "" : (primary(spec)?.sha256 ?? "")
  if (spec === undefined || t.imported || sha === "" || store === undefined) return d
  const peaks = yield* Effect.result(store.observedPeaks(t.modelId, sha))
  if (Result.isFailure(peaks)) {
    yield* Effect.logWarning("Could not read what this model was seen to need; using its estimate.").pipe(
      Effect.annotateLogs({
        event: "memory.observed-read-failed",
        model: t.modelId,
        error: errorText(peaks.failure)
      })
    )
    return d
  }
  return raiseToObserved(d, peaks.success, mediaShape(t.backend.id))
})
