// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The stored placement choice of a model on this device. A change applies on the next load: the runtime
 * is never restarted here, and a change is refused while the model is loading.
 */
import { Effect, Result } from "effect"
import { MAX_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS } from "../conf/environment.ts"
import { AUTO, CUSTOM, PlacementError, type Request as PlacementRequest } from "../placement/placement.ts"
import type { Actor } from "../shared/changeLog.ts"
import { Refused, refused, Unavailable } from "../shared/refusal.ts"
import type { Store } from "../store/handle.ts"
import type { ModelManagement } from "./management.ts"

/** The stored placement choice of this device. */
export interface Placement {
  readonly deviceId: string
  /** The stored choice for a model, layers left out when they are NULL; auto when there is none. */
  request(modelId: string): Effect.Effect<PlacementRequest>
}

/** The stored placement of deviceId in store. */
export const storedPlacement = (store: Pick<Store, "placement">, deviceId: string): Placement => ({
  deviceId,
  request: (modelId) =>
    Effect.map(Effect.result(store.placement(modelId, deviceId)), (r): PlacementRequest => {
      const p = Result.isSuccess(r) ? r.success : undefined
      if (p === undefined) return { mode: "auto" }
      return {
        mode: p.mode,
        ...(p.cpuMoeLayers !== undefined ? { cpuMoeLayers: p.cpuMoeLayers } : {}),
        ...(p.gpuLayers !== undefined ? { gpuLayers: p.gpuLayers } : {})
      }
    })
})

/** A new choice; a context size applies to all models. */
export interface PlacementChange {
  readonly mode: string
  readonly cpuMoeLayers: number | undefined
  readonly gpuLayers: number | undefined
  readonly contextSize: number | undefined
}

const unavailable = () => new Unavailable({ service: "Model management" })

const refuseWhileLoading = (models: ModelManagement, id: string) =>
  models.llm.loading(id)
    ? Effect.fail(
        refused(
          409,
          "model_loading",
          "The model is loading. Change its placement once it has loaded; the change then applies on the next load."
        )
      )
    : Effect.void

const audit = (models: ModelManagement, action: string, id: string, actor: Actor) =>
  models.opts.changes.changed("placement", actor, { action, targetKind: "model", targetId: id })

/** Returns a model to automatic placement. */
export const clearPlacement = Effect.fn("library.clearPlacement")(function* (
  models: ModelManagement,
  placement: Placement,
  id: string,
  actor: Actor
) {
  yield* refuseWhileLoading(models, id)
  yield* models.opts.store.resetPlacement(id, placement.deviceId).pipe(Effect.mapError(unavailable))
  yield* audit(models, "clear", id, actor)
}, Effect.uninterruptible)

/** Why a choice can't be stored on any device, if it can't. */
export const invalidPlacement = (change: PlacementChange): Refused | undefined => {
  if (change.mode !== CUSTOM && (change.cpuMoeLayers !== undefined || change.gpuLayers !== undefined)) {
    return refused(400, "placement_unsupported", "CPU expert layers and GPU layers apply to custom placement only.")
  }
  const ctx = change.contextSize
  if (ctx !== undefined && (ctx < MIN_CONTEXT_TOKENS || ctx > MAX_CONTEXT_TOKENS)) {
    return refused(
      400,
      "placement_unsupported",
      `The context size must be at least ${MIN_CONTEXT_TOKENS} tokens.`,
      "contextSize"
    )
  }
  return undefined
}

export const placementRequest = ({ mode, cpuMoeLayers, gpuLayers }: PlacementChange): PlacementRequest => ({
  mode,
  ...(cpuMoeLayers !== undefined ? { cpuMoeLayers } : {}),
  ...(gpuLayers !== undefined ? { gpuLayers } : {})
})

/** Stores a choice the device can run; an empty mode is auto. */
export const setPlacement = Effect.fn("library.setPlacement")(function* (
  models: ModelManagement,
  placement: Placement,
  id: string,
  body: PlacementChange,
  actor: Actor
) {
  yield* refuseWhileLoading(models, id)
  const change = { ...body, mode: body.mode === "" ? AUTO : body.mode }
  const invalid = invalidPlacement(change)
  if (invalid !== undefined) return yield* invalid
  const { contextSize, cpuMoeLayers, gpuLayers, mode } = change
  // Checked against this device before storing: unsupported is 400, cannot fit is 409, with the numbers.
  const preview = yield* Effect.result(models.llm.previewPlacement(id, placementRequest(change)))
  if (Result.isFailure(preview) && preview.failure instanceof PlacementError) {
    const { code, message } = preview.failure
    const status = code === "placement_does_not_fit" || code === "model_too_large" ? 409 : 400
    return yield* refused(status, code, message)
  }
  if (contextSize !== undefined) {
    yield* models
      .updateConfig((c) => {
        c.ctxSize = contextSize
        c.ctxMode = "explicit"
        return Result.succeed(undefined)
      })
      .pipe(Effect.mapError(unavailable))
  }
  yield* models.opts.store
    .setPlacement(id, placement.deviceId, { mode, gpuLayers, cpuMoeLayers })
    .pipe(Effect.mapError(unavailable))
  yield* Effect.logInfo(`Placement changed for ${id}; it applies on the next load.`).pipe(
    Effect.annotateLogs({ event: "models.placement-changed", model_id: id, mode })
  )
  yield* audit(models, "set", id, actor)
}, Effect.uninterruptible)
