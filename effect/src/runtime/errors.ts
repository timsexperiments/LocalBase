// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The runtime's failures (internal/runtime llm.go, unload.go, target.go, service.go). Go's sentinel
 * errors are tagged errors here; `isStartupFailed` and `isUnavailable` stand in for errors.Is.
 * Messages are Go's Error() text.
 */
import { Data } from "effect"
import type { AdmissionError } from "../memory/admission.ts"
import type { PlacementError } from "../placement/placement.ts"

/** ErrQueueFull. */
export class QueueFullError extends Data.TaggedError("QueueFullError")<{}> {
  override get message(): string {
    return "inference queue is full"
  }
}

/** ErrQueueTimeout. */
export class QueueTimeoutError extends Data.TaggedError("QueueTimeoutError")<{}> {
  override get message(): string {
    return "inference request exceeded its queue wait deadline"
  }
}

/**
 * ErrUnavailable. `emergency` is ErrMemoryEmergency (TS "Inference rejected by memory emergency.",
 * a 503 for "Inference"), which wraps it.
 */
export class UnavailableError extends Data.TaggedError("UnavailableError")<{ readonly emergency: boolean }> {
  override get message(): string {
    return this.emergency ? "runtime unavailable: inference rejected by memory emergency" : "runtime unavailable"
  }
}

export const unavailable = (): UnavailableError => new UnavailableError({ emergency: false })
export const memoryEmergency = (): UnavailableError => new UnavailableError({ emergency: true })

/** ErrModelNotFound. */
export class ModelNotFoundError extends Data.TaggedError("ModelNotFoundError")<{}> {
  override get message(): string {
    return "model not found"
  }
}

/** ErrNotConfigured: the modality has no active model. */
export class NotConfiguredError extends Data.TaggedError("NotConfiguredError")<{}> {
  override get message(): string {
    return "modality not configured"
  }
}

/** ErrStartupFailed, with Go's `%w: %v` detail when there is one. */
export class StartupFailedError extends Data.TaggedError("StartupFailedError")<{ readonly detail: string }> {
  override get message(): string {
    return this.detail === "" ? "runtime failed to start" : `runtime failed to start: ${this.detail}`
  }
}

/**
 * A startup failure of a backend the person chose or an imported model; its cause is reported
 * instead of a generic outage. errors.Is(err, ErrStartupFailed) holds for it.
 */
export class BackendStartError extends Data.TaggedError("BackendStartError")<{
  readonly backendId: string
  readonly detail: string
}> {
  override get message(): string {
    return `backend ${this.backendId} failed to start: ${this.detail}`
  }
}

/** A selection problem found before anything starts. */
export class LaunchError extends Data.TaggedError("LaunchError")<{
  /** backend_not_selected | backend_unavailable | model_assets_missing | model_hardware_ineligible */
  readonly code: string
  readonly message: string
}> {}

/** The model's files are missing or incomplete and serve may not download them. */
export class NotInstalledError extends Data.TaggedError("NotInstalledError")<{ readonly modelId: string }> {
  override get message(): string {
    return `Model "${this.modelId}" is not installed. Install it with "local-base models install ${this.modelId}" or restart serve with --install-missing.`
  }
}

/** ErrNotLoaded: the model is not the one running on this runtime. */
export class NotLoadedError extends Data.TaggedError("NotLoadedError")<{}> {
  override get message(): string {
    return "model not loaded"
  }
}

/** ErrUnloading: the model is draining for an explicit unload. */
export class UnloadingError extends Data.TaggedError("UnloadingError")<{}> {
  override get message(): string {
    return "model unloading"
  }
}

/** An unload that could not drain. */
export class BusyError extends Data.TaggedError("BusyError")<{ readonly modelId: string; readonly inFlight: number }> {
  override get message(): string {
    return `${this.modelId} has ${this.inFlight} request(s) in flight`
  }
}

/** Any other failure: Go's errors.New and fmt.Errorf text. */
export class RuntimeError extends Data.TaggedError("RuntimeError")<{ readonly message: string }> {}

export const failure = (message: string): RuntimeError => new RuntimeError({ message })

/** What the runtime fails with. */
export type RuntimeFailure =
  | QueueFullError
  | QueueTimeoutError
  | UnavailableError
  | ModelNotFoundError
  | NotConfiguredError
  | StartupFailedError
  | BackendStartError
  | LaunchError
  | NotInstalledError
  | NotLoadedError
  | UnloadingError
  | BusyError
  | RuntimeError
  | AdmissionError
  | PlacementError

/** errors.Is(err, ErrStartupFailed). */
export const isStartupFailed = (e: unknown): e is StartupFailedError | BackendStartError =>
  e instanceof StartupFailedError || e instanceof BackendStartError

/** errors.Is(err, ErrUnavailable). */
export const isUnavailable = (e: unknown): e is UnavailableError => e instanceof UnavailableError

/** An error's text, as Go's err.Error(). */
export const errorText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : String(e)
