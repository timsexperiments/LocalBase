// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The CPU/GPU split of an LLM load: resolved before the launch, checked against its startup output. */
import { Effect, Result } from "effect"
import { kvCacheBytes } from "../gguf/gguf.ts"
import { hostExtraBytes, resolveShape } from "../memory/estimate.ts"
import type { Spec } from "../catalog/spec.ts"
import { check } from "../placement/check.ts"
import {
  type Device,
  describe,
  loadModel,
  PlacementError,
  type Request,
  resolve,
  UNIFIED
} from "../placement/placement.ts"
import type { LLMPlan } from "./plan.ts"
import type { Process } from "./process.ts"

/** How long the placement lines are awaited after llama-server answers its health check. */
export const PLACEMENT_SETTLE_MS = 2000
const CPU_PLACEMENT_SETTLE_MS = 250
const SETTLE_POLL_MS = 25
const OFFLOAD_MARKER = "layers to GPU"

export interface Placing {
  readonly modelId: string
  readonly plan: LLMPlan
  readonly spec: Spec | undefined
  readonly request: Request
  readonly device: Effect.Effect<Device>
  /** What admission will count for the whole model on this computer. */
  readonly admittedBytes: Effect.Effect<number>
}

/**
 * Sets plan.placement. A model without readable geometry, or an embedding model, launches without
 * one.
 */
export const applyPlacement = Effect.fn("llm.placement")(function* (o: Placing) {
  const { modelId, plan, request: req, spec } = o
  const layers = plan.geometry?.blockCount ?? 0
  if (plan.embedding || layers === 0) return
  const loaded = yield* Effect.result(loadModel(plan.modelPath, layers))
  if (Result.isFailure(loaded)) return
  const device = yield* o.device
  const model = {
    ...loaded.success,
    hostExtraBytes: hostExtraBytes(
      resolveShape(spec?.size ?? "", spec?.quant ?? "", plan.artifactBytes, plan.geometry),
      plan.launch
    )
  }
  const kv = kvCacheBytes(
    plan.geometry!,
    plan.launch.ctxTokens,
    Math.max(1, plan.launch.slots),
    plan.launch.cacheTypeK,
    plan.launch.cacheTypeV
  )
  const p = resolve(model, kv, device, req)
  if (p instanceof PlacementError) {
    yield* Effect.logWarning(`The placement for ${modelId} cannot be used: ${p.message}`).pipe(
      Effect.annotateLogs({
        event: "runtime.placement-refused",
        runtime: "llm",
        model_id: modelId,
        mode: req.mode,
        code: p.code
      })
    )
    return yield* p
  }
  // A CPU load reports the same figure admission asks for.
  if (p.gpuLayers === 0) {
    p.hostBytes = yield* o.admittedBytes
    p.note = describe(p, req.mode)
  }
  plan.placement = p
  plan.placedAt = Date.now()
  plan.placementRequest = req
  plan.logPlacement = !(device.noLogVerbosity ?? false) && !(p.platform === UNIFIED && p.args.length === 0)
  yield* Effect.logInfo(`Placement for ${modelId}: ${p.note}`).pipe(
    Effect.annotateLogs({
      event: "runtime.placement",
      runtime: "llm",
      model_id: modelId,
      mode: p.mode,
      platform: p.platform,
      gpu_layers: p.gpuLayers,
      total_layers: p.totalLayers,
      cpu_moe_layers: p.cpuMoeLayers,
      host_bytes: p.hostBytes,
      gpu_bytes: p.gpuBytes,
      free_vram_bytes: p.freeVramBytes
    })
  )
})

/** Compares the backend's startup output with the plan; a difference refuses the load. */
export const verifyPlacement = (proc: Process, plan: LLMPlan): Effect.Effect<PlacementError | undefined> => {
  const p = plan.placement
  if (p === undefined || (p.platform === UNIFIED && p.args.length === 0)) return Effect.succeed(undefined)
  return Effect.gen(function* () {
    // With no GPU layers the line may never come, so it is not waited for as long.
    const deadline = Date.now() + (p.gpuLayers === 0 ? CPU_PLACEMENT_SETTLE_MS : PLACEMENT_SETTLE_MS)
    let log = Buffer.from(proc.startupLog())
    while (!log.includes(OFFLOAD_MARKER) && Date.now() < deadline) {
      yield* Effect.sleep(SETTLE_POLL_MS)
      log = Buffer.from(proc.startupLog())
    }
    return check(log, p)
  })
}
