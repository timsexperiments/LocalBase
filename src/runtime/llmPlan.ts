// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A model's launch plan and the memory it is admitted with. Nothing here starts anything. */
import { Effect, Result } from "effect"
import { statSync } from "node:fs"
import { basename, join } from "node:path"
import type { MemoryPeak } from "../catalog/annotations.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { primary, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { catalogGeometry } from "../catalog/geometry.ts"
import { type Geometry, readGeometrySync } from "../gguf/gguf.ts"
import { feedDemand } from "../memory/catalogEstimate.ts"
import { type Demand, launchShape } from "../memory/estimate.ts"
import type { ChatSettings, Machine } from "../memory/machine.ts"
import { CPU_ONLY, type Device } from "../placement/placement.ts"
import { type Config, emptyConfig } from "../store/config.ts"
import type { ObservedPeak } from "../store/records.ts"
import type { Store } from "../store/handle.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import { type LLMPlan, placedBeside, planLLM, raiseToChatPeak, type Reduction, reductionsOf } from "./plan.ts"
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

/**
 * What a catalog model's plan asks for: the checked-in measurement, else a feed peak for exactly this file and
 * launch shape, else the estimate. A peak seen on this machine raises it.
 */
const chatDemand = (
  spec: Spec,
  plan: LLMPlan,
  peaks: ReadonlyArray<ObservedPeak>,
  feed: ReadonlyArray<MemoryPeak>
): Demand => {
  const shape = launchShape(plan.launch)
  const planned = () => {
    if (plan.demand.confidence === "measured") return plan.demand
    let best: MemoryPeak | undefined
    for (const fp of feed) {
      if (fp.launchShape === shape && (best === undefined || fp.peakBytes > best.peakBytes)) best = fp
    }
    if (best === undefined) return plan.demand
    const catalogBytes = totalArtifactBytes(spec)
    const d = feedDemand(spec, best, catalogBytes, plan.launch.promptCacheBytes)
    // The feed measured the catalog file; a larger local file adds its extra.
    const extra = Math.max(plan.artifactBytes, catalogBytes) - catalogBytes
    return {
      ...d,
      unifiedBytes: d.unifiedBytes + extra,
      hostBytes: d.hostBytes + extra,
      acceleratorBytes: d.acceleratorBytes + extra
    }
  }
  return raiseToChatPeak(planned(), peaks, shape, plan.reduced)
}

/**
 * What each load of a chat model needs on this machine, largest first: what admission asks for, or on the CPU what
 * placement counts, if that is more.
 */
export const chatLoads = (
  spec: Spec,
  machine: Machine,
  geometry: Geometry | undefined,
  peaks: ReadonlyArray<ObservedPeak>,
  feed: ReadonlyArray<MemoryPeak>
): ReadonlyArray<Demand> => {
  const input = {
    // Only an NVIDIA GPU takes layers of a chat model.
    cpuOnly: !machine.unified && (machine.ownGpuBytes === 0 || machine.backendOf(spec)?.cpuOnly === true),
    config: { ...emptyConfig(), ...machine.chat },
    spec,
    modelId: spec.modelId,
    modelsDir: "",
    memoryGB: machine.totalGb,
    port: 0,
    geometry: geometry ?? catalogGeometry(spec)
  }
  const full = planLLM(input)
  if (full instanceof Error) return []
  const smaller = reductionsOf(full, machine.chat.ctxMode === "explicit").map((reduction) =>
    planLLM({ ...input, reduction })
  )
  const needs = (plan: LLMPlan): Demand => {
    const d = chatDemand(spec, plan, peaks, feed)
    const beside = input.cpuOnly ? placedBeside(plan, spec) : undefined
    if (beside === undefined) return d
    const placed = (primary(spec)?.expectedSizeBytes ?? 0) + beside.kv + beside.hostExtraBytes
    return { ...d, hostBytes: Math.max(d.hostBytes, placed) }
  }
  return [full, ...smaller].flatMap((p) => (p instanceof Error ? [] : [needs(p)]))
}

export class LlmPlanner {
  private readonly geometry = new Map<string, { mtime: number; g: Geometry | undefined }>()

  constructor(
    private readonly deps: PlannerDeps,
    private readonly state: PlannerState
  ) {}

  /** How chat models launch: the configuration, with this process's own context size. */
  chatSettings(): ChatSettings {
    const { ctxSize, ctxMode, parallel } = this.state.config()
    const { ctxOverride } = this.deps
    return ctxOverride > 0 ? { ctxSize: ctxOverride, ctxMode: "explicit", parallel } : { ctxSize, ctxMode, parallel }
  }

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

  /** The demand a plan is admitted with. Evidence applies only when the launch loads the catalog's primary file. */
  readonly admissionDemand = Effect.fnUntraced(
    { self: this },
    function* (spec: Spec | undefined, plan: LLMPlan): Effect.fn.Return<Demand> {
      const p = spec === undefined ? undefined : primary(spec)
      if (spec === undefined || basename(plan.modelPath) !== (p?.filename ?? "")) return plan.demand
      const sha = p?.sha256 ?? ""
      const store = this.deps.store ?? this.deps.reads
      const peaks =
        sha === "" || store === undefined ? undefined : yield* Effect.result(store.observedPeaks(spec.modelId, sha))
      const seen = peaks !== undefined && Result.isSuccess(peaks) ? peaks.success : []
      return chatDemand(spec, plan, seen, this.deps.catalog.plannableFeedPeaks(spec))
    }
  )
}
