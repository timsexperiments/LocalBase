// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A model's launch plan and the memory it is admitted with. Nothing here starts anything. */
import { Effect, Result } from "effect"
import { statSync } from "node:fs"
import { basename, join } from "node:path"
import type { MemoryPeak } from "../catalog/annotations.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { primary, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { type Geometry, readGeometrySync } from "../gguf/gguf.ts"
import { feedDemand } from "../memory/catalogEstimate.ts"
import { type Demand, launchShape } from "../memory/estimate.ts"
import { CPU_ONLY, type Device } from "../placement/placement.ts"
import type { Config } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import { applyObserved, type LLMPlan, planLLM, type Reduction, reductionsOf, withoutPromptCache } from "./plan.ts"
import { declaredDemand, projectorFile, type Target, targetTask, weights } from "./target.ts"

export interface PlannerDeps {
  readonly catalog: Catalog
  readonly modelsDir: string
  readonly memoryGB: number
  readonly ctxOverride: number
  readonly modelFileOverride: string
  readonly portOverride: number
  readonly store: Pick<Store, "observedPeaks"> | undefined
  readonly reads?: Pick<Store, "observedPeaks"> | undefined
}

/** What changes after the planner is made. */
export interface PlannerState {
  readonly config: () => Config
  readonly device: (t: Target | undefined) => Effect.Effect<Device | undefined>
}

export class LlmPlanner {
  private readonly geometry = new Map<string, { mtime: number; g: Geometry | undefined }>()

  constructor(
    private readonly deps: PlannerDeps,
    private readonly state: PlannerState
  ) {}

  /** GGUF geometry, cached by path and modification time. */
  private geometryFor(path: string): Geometry | undefined {
    let mtime: number
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      return undefined
    }
    const e = this.geometry.get(path)
    if (e !== undefined && e.mtime === mtime) return e.g
    const g = readGeometrySync(path)
    this.geometry.set(path, { mtime, g })
    return g
  }

  /** A model's catalog entry, unless it runs as an import. */
  specFor(modelId: string, t: Target | undefined): Spec | undefined {
    return t?.imported === true ? undefined : this.deps.catalog.byId(modelId)
  }

  readonly plan = Effect.fnUntraced(
    { self: this },
    function* (
      modelId: string,
      t: Target | undefined,
      reduction?: Reduction
    ): Effect.fn.Return<LLMPlan, RuntimeFailure> {
      const s = this.deps
      const device = yield* this.state.device(t)
      const config = this.state.config()
      const common = {
        cpuOnly: device?.platform === CPU_ONLY,
        config,
        modelId,
        memoryGB: s.memoryGB,
        ctxOverride: s.ctxOverride,
        reduction,
        port: s.portOverride > 0 ? s.portOverride : config.llmPort
      }
      const plan =
        t?.imported === true
          ? planLLM({ ...common, ...(yield* this.imported(t)) })
          : planLLM({ ...common, ...this.cataloged(modelId) })
      return plan instanceof Error ? yield* plan : plan
    }
  )

  /** The smaller launches to try before plan is refused for memory, largest first. */
  reductions(plan: LLMPlan, t: Target | undefined): ReadonlyArray<Reduction> {
    // Its launch is its own, so nothing here makes it smaller.
    if (t?.backend.adapter === "process-openai/v1") return []
    return reductionsOf(plan, this.state.config().ctxMode === "explicit" || this.deps.ctxOverride > 0)
  }

  private cataloged(modelId: string) {
    const { catalog, modelsDir, modelFileOverride } = this.deps
    const spec = catalog.byId(modelId)
    const override = modelId === this.state.config().active["llm"] ? modelFileOverride : ""
    const file = override !== "" ? override : ((spec && primary(spec)?.filename) ?? `${modelId}.gguf`)
    return {
      spec,
      modelsDir,
      modelFile: override === "" ? undefined : override,
      geometry: this.geometryFor(join(modelsDir, file))
    }
  }

  private readonly imported = Effect.fnUntraced({ self: this }, function* (t: Target) {
    if (t.variant === undefined) {
      const first = t.model?.variants[0]
      if (first === undefined) return yield* failure("the model has no variant")
      t.variant = first // listing a model without a selection
    }
    const w = weights(t)
    if (typeof w !== "string") return yield* w
    let artifactBytes = 0
    for (const a of t.variant.artifacts) {
      if (a.role !== "weights") continue
      try {
        artifactBytes += statSync(join(t.dir, a.filename)).size
      } catch {
        // a missing file counts nothing
      }
    }
    const projector = projectorFile(t)
    return {
      modelsDir: t.dir,
      modelFile: w,
      task: targetTask(t),
      geometry: this.geometryFor(join(t.dir, w)),
      projector: projector === "" ? undefined : join(t.dir, projector),
      artifactBytes
    }
  })

  demandFor(modelId: string, plan: LLMPlan, t: Target | undefined): Effect.Effect<Demand> {
    if (t !== undefined && t.backend.adapter === "process-openai/v1") {
      return Effect.succeed(declaredDemand(plan.artifactBytes, t.backend))
    }
    return this.admissionDemand(this.specFor(modelId, t), plan)
  }

  /**
   * Most trusted first: this machine's observed peak, the checked-in measurement, a feed peak for
   * exactly this file and launch shape, then the estimate. Evidence applies only when the launch
   * loads the catalog's primary file.
   */
  readonly admissionDemand = Effect.fnUntraced(
    { self: this },
    function* (spec: Spec | undefined, plan: LLMPlan): Effect.fn.Return<Demand> {
      const p = spec === undefined ? undefined : primary(spec)
      if (spec === undefined || basename(plan.modelPath) !== (p?.filename ?? "")) return plan.demand
      const shape = launchShape(plan.launch)
      const sha = p?.sha256 ?? ""
      const store = this.deps.store ?? this.deps.reads
      if (sha !== "" && store !== undefined) {
        const peaks = yield* Effect.result(store.observedPeaks(spec.modelId, sha))
        if (Result.isSuccess(peaks)) {
          const d = applyObserved(plan.demand, peaks.success, shape)
          if (d.confidence === "observed") return plan.reduced ? withoutPromptCache(d, plan.demand) : d
        }
      }
      if (plan.demand.confidence === "measured") return plan.demand
      let best: MemoryPeak | undefined
      for (const fp of this.deps.catalog.plannableFeedPeaks(spec)) {
        if (fp.launchShape === shape && (best === undefined || fp.peakBytes > best.peakBytes)) best = fp
      }
      if (best === undefined) return plan.demand
      const catalogBytes = totalArtifactBytes(spec)
      const feed = feedDemand(spec, best, catalogBytes, plan.launch.promptCacheBytes)
      // The feed measured the catalog file; a larger local file adds its extra.
      const extra = Math.max(plan.artifactBytes, catalogBytes) - catalogBytes
      return {
        ...feed,
        unifiedBytes: feed.unifiedBytes + extra,
        hostBytes: feed.hostBytes + extra,
        acceleratorBytes: feed.acceleratorBytes + extra
      }
    }
  )
}
