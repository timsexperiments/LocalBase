// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The runtime's failures, as tagged errors. */
import { Data } from "effect"
import type { AdmissionError } from "../memory/admission.ts"
import type { PlacementError } from "../placement/placement.ts"

export class QueueFullError extends Data.TaggedError("QueueFullError")<{}> {
  override get message(): string {
    return "inference queue is full"
  }
}

export class QueueTimeoutError extends Data.TaggedError("QueueTimeoutError")<{}> {
  override get message(): string {
    return "inference request exceeded its queue wait deadline"
  }
}

/** `emergency` marks a request rejected because memory turned critical. */
export class UnavailableError extends Data.TaggedError("UnavailableError")<{ readonly emergency: boolean }> {
  override get message(): string {
    return this.emergency ? "runtime unavailable: inference rejected by memory emergency" : "runtime unavailable"
  }
}

export const unavailable = (): UnavailableError => new UnavailableError({ emergency: false })
export const memoryEmergency = (): UnavailableError => new UnavailableError({ emergency: true })

export class ModelNotFoundError extends Data.TaggedError("ModelNotFoundError")<{}> {
  override get message(): string {
    return "model not found"
  }
}

/** The modality has no active model. */
export class NotConfiguredError extends Data.TaggedError("NotConfiguredError")<{}> {
  override get message(): string {
    return "modality not configured"
  }
}

export class StartupFailedError extends Data.TaggedError("StartupFailedError")<{ readonly detail: string }> {
  override get message(): string {
    return this.detail === "" ? "runtime failed to start" : `runtime failed to start: ${this.detail}`
  }
}

/**
 * A startup failure of a backend the person chose or an imported model; its cause is reported instead of a
 * generic outage. {@link isStartupFailed} holds for it.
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

/** The model is not the one running on this runtime. */
export class NotLoadedError extends Data.TaggedError("NotLoadedError")<{}> {
  override get message(): string {
    return "model not loaded"
  }
}

/** The model is draining for an explicit unload. */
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

/** A startup failure, or an error that wraps one. */
export const isStartupFailed = (e: unknown): e is StartupFailedError | BackendStartError =>
  e instanceof StartupFailedError || e instanceof BackendStartError

/** An unavailable backend, or an error that wraps that. */
export const isUnavailable = (e: unknown): e is UnavailableError => e instanceof UnavailableError
