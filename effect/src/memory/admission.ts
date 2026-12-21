// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A refused reservation and the figures behind it (internal/memory/controller.go AdmissionError). */
import { Data } from "effect"
import { goFixed1 } from "../obs/read.ts"
import { GIB } from "./estimate.ts"

/**
 * TS's RuntimeMemoryAdmissionError diagnostics. Byte figures of -1 are "unavailable" (the GPU
 * working set is not sampled).
 */
export interface AdmissionDiagnostics {
  /** the sample, crediting releasing runtimes */
  readonly measuredAvailable: number
  readonly reserve: number
  /** starting runtimes not yet in the sample */
  readonly pending: number
  readonly requested: number
  /** measured less pending */
  readonly effectiveAvailable: number
  /** epoch milliseconds */
  readonly capturedAt: number
  /** the provider's own reading */
  readonly measuredPressure: string
  /** the hysteresis state */
  readonly safetyState: string
  readonly recoverySamples: number
  readonly confidence: string
}

export interface AdmissionFields {
  /** system-memory, accelerator-memory, memory-pressure, measurement-unavailable, gpu-memory */
  readonly reason: string
  readonly poolId: string
  readonly requestedBytes: number
  readonly availableBytes: number
  readonly reserveBytes: number
  readonly pendingBytes: number
  /** What LocalBase's other runtimes have reserved: a promise, not a measurement. */
  readonly reservedBytes: number
  readonly confidence: string
  /** The demand can never fit on this host, even idle. */
  readonly permanent: boolean
  /** The pool's total when permanent; availableBytes is then what the pool can ever give it, after the reserve. */
  readonly capacityBytes: number
  /** The figures behind the refusal (undefined when the error was not made by admission). */
  readonly diagnostics: AdmissionDiagnostics | undefined
  /**
   * Whether the refusing host has an NVIDIA GPU, for the refusal's log line (GPU memory is admitted
   * in gpu:0 there). It is never shown to a client.
   */
  readonly nvidiaPresent: boolean
}

const gib = (b: number) => goFixed1(b / GIB)

/** A rejected reservation. */
export class AdmissionError extends Data.TaggedError("AdmissionError")<AdmissionFields> {
  override get message(): string {
    if (this.permanent) {
      return `model needs ${gib(this.requestedBytes)} GiB but ${this.poolId} can hold at most ${gib(this.availableBytes)} GiB`
    }
    return `insufficient memory (${this.reason}): needs ${gib(this.requestedBytes)} GiB, ${gib(this.availableBytes - this.reserveBytes - this.pendingBytes)} GiB available above the ${gib(this.reserveBytes)} GiB reserve`
  }

  /** Go's json.Marshal of the error: its exported fields, without nvidiaPresent. */
  override toJSON(): Record<string, unknown> {
    const g = this.diagnostics
    return {
      Reason: this.reason,
      PoolID: this.poolId,
      RequestedBytes: this.requestedBytes,
      AvailableBytes: this.availableBytes,
      ReserveBytes: this.reserveBytes,
      PendingBytes: this.pendingBytes,
      ReservedBytes: this.reservedBytes,
      Confidence: this.confidence,
      Permanent: this.permanent,
      CapacityBytes: this.capacityBytes,
      Diagnostics:
        g === undefined
          ? null
          : {
              MeasuredAvailable: g.measuredAvailable,
              Reserve: g.reserve,
              Pending: g.pending,
              Requested: g.requested,
              EffectiveAvailable: g.effectiveAvailable,
              CapturedAt: new Date(g.capturedAt).toISOString(),
              MeasuredPressure: g.measuredPressure,
              SafetyState: g.safetyState,
              RecoverySamples: g.recoverySamples,
              Confidence: g.confidence
            }
    }
  }
}

/** An AdmissionError with zero values for what is not given. */
export const admissionError = (f: Partial<AdmissionFields>): AdmissionError =>
  new AdmissionError({
    reason: "",
    poolId: "",
    requestedBytes: 0,
    availableBytes: 0,
    reserveBytes: 0,
    pendingBytes: 0,
    reservedBytes: 0,
    confidence: "",
    permanent: false,
    capacityBytes: 0,
    diagnostics: undefined,
    nvidiaPresent: false,
    ...f
  })

/**
 * The runtime.memory-admission-rejected attributes, in TS order (memoryAdmissionRejectedAttributes),
 * as key, value pairs.
 */
export const admissionAttributes = (e: AdmissionError, now = Date.now()): Array<readonly [string, string | number]> => {
  const attrs: Array<readonly [string, string | number]> = [
    ["reason", e.reason],
    ["pool", e.poolId]
  ]
  const g = e.diagnostics
  if (g === undefined) return attrs
  const bytes = (v: number): string | number => (v < 0 ? "unavailable" : v)
  attrs.push(
    ["measured_available_bytes", bytes(g.measuredAvailable)],
    ["reserve_bytes", bytes(g.reserve)],
    ["pending_bytes", bytes(g.pending)],
    ["requested_bytes", bytes(g.requested)],
    ["effective_available_bytes", bytes(g.effectiveAvailable)],
    ["sample_captured_at_ms", g.capturedAt],
    ["sample_age_ms", Math.max(0, now - g.capturedAt)],
    ["measured_pressure", g.measuredPressure],
    ["safety_state", g.safetyState],
    ["recovery_samples", g.recoverySamples],
    ["demand_confidence", g.confidence]
  )
  return attrs
}
