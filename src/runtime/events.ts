// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The runtime's admission events and how a failure reaches a client. */
import { Effect } from "effect"
import * as ApiError from "../gateway/httpx/errors.ts"
import { AdmissionError, admissionAttributes } from "../memory/admission.ts"
import { PlacementError } from "../placement/placement.ts"
import { boundedText } from "../obs/event.ts"
import {
  BackendStartError,
  LaunchError,
  ModelNotFoundError,
  NotInstalledError,
  QueueFullError,
  QueueTimeoutError,
  UnavailableError,
  UnloadingError
} from "./errors.ts"
import type { Controller } from "../memory/controller.ts"
import { type Demand, GIB } from "../memory/estimate.ts"
import { isGpuPool } from "../memory/gpupool.ts"
import { refusalText, withPeakAdvice } from "../memory/refusal.ts"
import { redactUrl } from "../acquire/profiles.ts"
import { Group } from "../obs/handler.ts"
import { fixed1 } from "../obs/read.ts"
import { errorText } from "../shared/errors.ts"

export const MODALITY_COMPONENTS: Readonly<Record<string, string>> = {
  llm: "llama-server",
  stt: "whisper-server",
  tts: "llama-tts",
  image: "sd-server",
  video: "sd-server"
}

/**
 * A memory refusal with its figures, then the stage context: none for a start, else stage with
 * from_model and to_model.
 */
export const logAdmissionRejected = (
  modality: string,
  err: AdmissionError,
  context: ReadonlyArray<readonly [string, unknown]> = [],
  component: string = MODALITY_COMPONENTS[modality] ?? modality
): Effect.Effect<void> => {
  const message =
    err.poolId === "gpu-working-set" && !err.permanent
      ? "Insufficient GPU working set to start the requested runtime alongside the runtimes already loaded."
      : "Insufficient memory to start the requested runtime."
  const attrs: Array<readonly [string, unknown]> = [...admissionAttributes(err), ...context]
  // On an NVIDIA host, GPU memory is admitted in the GPU's own pool for discrete placements.
  if (err.nvidiaPresent) attrs.push(["nvidia_gpu_present", true], ["vram_admission", "separate"])
  return Effect.logWarning(message).pipe(
    Effect.annotateLogs({
      event: "runtime.memory-admission-rejected",
      category: "runtime",
      component,
      runtime: modality,
      attributes: new Group(attrs)
    })
  )
}

const gib = (b: number) => `${fixed1(b / GIB)} GiB`

/**
 * The answer to a refused start: 422 model_too_large when it can never fit (no Retry-After), else
 * 503 insufficient_memory with Retry-After 5.
 */
export const admissionApiError = (ae: AdmissionError): ApiError.ApiError => {
  if (ae.permanent) {
    const [what, where] = isGpuPool(ae.poolId)
      ? ["GPU memory", "models on this GPU"]
      : ["memory", "models on this host"]
    return new ApiError.ApiError({
      status: 422,
      type: "invalid_request_error",
      code: "model_too_large",
      message: withPeakAdvice(
        ae,
        `This model requires about ${gib(ae.requestedBytes)} of ${what}, but only ${gib(ae.availableBytes)} is available for ${where} (${gib(ae.capacityBytes)} total, after the safety reserve). It cannot be loaded here even when nothing else is running. Use a smaller quantization or a smaller model, a smaller context size, or keep less for the computer: set memory.systemReserve (percent and minimumGb) with local-base configure --config.`
      ),
      param: "model"
    })
  }
  let message = refusalText(ae, "this model")
  if (isGpuPool(ae.poolId)) {
    message = `Not enough free GPU memory to load this model with its placement right now: it needs ${fixed1(ae.requestedBytes / GIB)} GiB on the GPU, ${fixed1(ae.availableBytes / GIB)} GiB is free and ${fixed1(ae.reserveBytes / GIB)} GiB is kept free. Retry shortly, or choose a placement that keeps more in system memory.`
  }
  if (ae.poolId === "gpu-working-set") {
    message = `This model needs more GPU memory than the ${fixed1(ae.availableBytes / GIB)} GiB working-set limit leaves beside the models already loaded. Retry once another model is idle, or free memory from one.`
  }
  return new ApiError.ApiError({
    status: 503,
    type: "api_error",
    code: "insufficient_memory",
    message: withPeakAdvice(ae, message),
    headers: { "retry-after": "5" }
  })
}

export const MEMORY_SETTLE_TIMEOUT_MS = 10_000
export const MEMORY_SETTLE_INTERVAL_MS = 100

/**
 * Waits for memory to admit demand after the previous model stopped: the OS can return reclaimed
 * pages more slowly than the switch preflight assumed. Samples every 100 ms for up to 10 s; a
 * permanent shortfall answers at once.
 */
export const settleAfterStop = (
  memory: Controller,
  demand: Demand,
  limitMs = MEMORY_SETTLE_TIMEOUT_MS,
  stepMs = MEMORY_SETTLE_INTERVAL_MS
): Effect.Effect<void, AdmissionError> =>
  Effect.gen(function* () {
    const deadline = Date.now() + limitMs
    for (;;) {
      const r = yield* Effect.result(memory.checkAdmission(demand))
      if (r._tag === "Success") return
      if (r.failure.permanent || Date.now() >= deadline) return yield* r.failure
      yield* Effect.sleep(Math.min(stepMs, deadline - Date.now() + 1))
    }
  }).pipe(Effect.withTracerEnabled(false))

/** A model loaded smaller, or into the reserve, because too little memory was free. */
export const logSmallerLoad = (
  runtime: string,
  modelId: string,
  ctxSize: number | undefined,
  demand: Demand,
  intoReserve: boolean
) =>
  Effect.logInfo("Too little memory was free for the usual load, so a smaller or slower one was used.").pipe(
    Effect.annotateLogs({
      event: "runtime.load-reduced",
      category: "runtime",
      runtime,
      model_id: modelId,
      ...(ctxSize === undefined ? {} : { ctx_size: ctxSize }),
      demand_bytes: demand.unifiedBytes,
      into_reserve: intoReserve
    })
  )

/** A chat model runs fewer requests at once than asked for, because its context has no room for more. */
export const logFewerSlots = (modelId: string, asked: number, slots: number, ctxSize: number) =>
  Effect.logWarning("The context is too small for the parallel requests asked for, so fewer run at once.").pipe(
    Effect.annotateLogs({
      event: "runtime.slots-reduced",
      category: "runtime",
      runtime: "llm",
      model_id: modelId,
      asked_slots: asked,
      slots,
      ctx_size: ctxSize
    })
  )

/** A switch undone because memory did not settle. */
export const logRolledBack = (modality: string, from: string, to: string, err: AdmissionError) =>
  logAdmissionRejected(modality, err, [
    ["stage", "post-stop"],
    ["from_model", from],
    ["to_model", to]
  ]).pipe(
    Effect.andThen(
      Effect.logWarning("Memory did not settle after stopping the previous model; restored it.").pipe(
        Effect.annotateLogs({
          event: "model.switch-rolled-back",
          category: "runtime",
          component: MODALITY_COMPONENTS[modality] ?? modality,
          runtime: modality,
          attributes: new Group([
            ["from_model", from],
            ["to_model", to],
            ["reload", true]
          ])
        })
      )
    )
  )

/** A switch undone because the new model did not start. */
export const logSwitchRollback = (modality: string, from: string, to: string, err: unknown) =>
  Effect.logWarning("Switch failed; restoring the previous model.").pipe(
    Effect.annotateLogs({
      event: "runtime.switch-rollback",
      runtime: modality,
      model_id: to,
      previous_model_id: from,
      error: errorText(err)
    })
  )

export const logReloadFailed = (modality: string, modelId: string, err: unknown) =>
  Effect.logWarning("Restored model could not be reloaded; it will start on demand.").pipe(
    Effect.annotateLogs({
      event: "model.switch-restore-failed",
      category: "runtime",
      component: MODALITY_COMPONENTS[modality] ?? modality,
      runtime: modality,
      error: errorText(err),
      attributes: new Group([["model", modelId]])
    })
  )

const OUTPUT_URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"<>]+/g

/**
 * Removes credentials, query values and fragments from URLs in a backend's output: llama-server logs
 * the image URLs requests send.
 */
export const redactOutputURLs = (line: string): string => line.replace(OUTPUT_URL_RE, (u) => redactUrl(u))

export const logStartFailed = (modality: string, error: string) =>
  Effect.logError("Backend startup failed.").pipe(
    Effect.annotateLogs({
      event: "backend.start-failed",
      category: "runtime",
      component: MODALITY_COMPONENTS[modality] ?? modality,
      runtime: modality,
      error
    })
  )

/** Why a runtime's backend stopped (runtime.stopped and runtime.evicted). */
export const STOP_MEMORY = "memory" // evicted for memory: idle recovery, pressure, critical memory
export const STOP_SWITCH = "switch" // replaced by another model
export const STOP_SHUTDOWN = "shutdown" // the gateway is stopping
export const STOP_CRASH = "crash" // the backend exited on its own (runtime.exited too)
export const STOP_CANCEL = "cancel" // a job was cancelled (video)
export const STOP_UNLOAD = "unload" // explicitly unloaded

/**
 * A backend stop: runtime.evicted for memory, else runtime.stopped, with the reserved memory it
 * freed.
 */
export const logStopped = (runtime: string, modelId: string, reason: string, freed: number, pid: number) => {
  const evicted = reason === STOP_MEMORY
  return Effect.logInfo(
    evicted ? `Evicted the ${runtime} runtime for memory.` : `Stopped the ${runtime} runtime (${reason}).`
  ).pipe(
    Effect.annotateLogs({
      event: evicted ? "runtime.evicted" : "runtime.stopped",
      runtime,
      model_id: modelId,
      reason,
      memory_freed_bytes: freed,
      pid
    })
  )
}

/** How a runtime failure reaches a client. Anything not listed is transient: a 503 for the service. */
export const runtimeApiError = (err: unknown, model: string, service = "LLM"): ApiError.ApiError => {
  if (err instanceof ApiError.ApiError) return err
  if (err instanceof QueueFullError) return ApiError.queueFull()
  if (err instanceof QueueTimeoutError) return ApiError.queueTimeout()
  if (err instanceof ModelNotFoundError) return ApiError.modelNotFound(model)
  if (err instanceof UnavailableError && err.emergency) return ApiError.serviceUnavailable("Inference")
  if (err instanceof UnloadingError) {
    return new ApiError.ApiError({
      status: 503,
      type: "api_error",
      code: "model_unloading",
      message: "This model is being unloaded. Retry shortly to load it again.",
      headers: { "retry-after": "2" }
    })
  }
  if (err instanceof NotInstalledError) {
    return new ApiError.ApiError({
      status: 409,
      type: "invalid_request_error",
      code: "model_install_consent_required",
      message: err.message,
      param: "model"
    })
  }
  if (err instanceof LaunchError) {
    return new ApiError.ApiError({
      status: 409,
      type: "invalid_request_error",
      code: err.code,
      message: err.message,
      param: "model"
    })
  }
  // A chosen or imported backend reports its own startup error; nothing else is substituted.
  if (err instanceof BackendStartError) return ApiError.backendStartupFailed(boundedText(err.message, 1024))
  if (err instanceof PlacementError) {
    if (err.code === "model_too_large") {
      return new ApiError.ApiError({
        status: 422,
        type: "invalid_request_error",
        code: err.code,
        message: err.message,
        param: "model"
      })
    }
    if (err.code === "placement_does_not_fit" || err.code === "placement_mismatch") {
      return new ApiError.ApiError({
        status: 503,
        type: "api_error",
        code: err.code,
        message: err.message,
        headers: { "retry-after": "5" }
      })
    }
    return new ApiError.ApiError({
      status: 409,
      type: "invalid_request_error",
      code: err.code,
      message: err.message,
      param: "model"
    })
  }
  if (err instanceof AdmissionError) return admissionApiError(err)
  // Transient (a crash, a start timeout): clients retry after Retry-After.
  return ApiError.serviceUnavailable(service)
}
