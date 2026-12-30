// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A failed video job's error code and its memory refusal text. */
import { AdmissionError } from "../memory/admission.ts"
import { gibText } from "../memory/gib.ts"
import { refusalText, withPeakAdvice } from "../memory/refusal.ts"
import { LaunchError, NotInstalledError } from "../runtime/errors.ts"

/** What to do when a video can't start for lack of memory. */
export const FREE_MEMORY_HINT = "Free memory from a loaded model or close other apps, then try again."

/** A failed job's error object: its code, and a message only for the codes a person can act on. */
export type FailureJson = { readonly code: string; readonly message?: string }

/** Names a failed job's error code. */
export const failureError = (err: unknown): FailureJson => {
  if (err instanceof AdmissionError) return { code: "insufficient_memory", message: memoryMessage(err) }
  if (err instanceof NotInstalledError) return { code: "model_install_consent_required", message: err.message }
  if (err instanceof LaunchError && err.code === "model_hardware_ineligible") {
    return { code: "model_hardware_ineligible", message: err.message }
  }
  if (err instanceof LaunchError && err.code === "experimental_model_not_allowed") {
    return { code: "experimental_model_not_allowed", message: err.message }
  }
  return { code: "video_generation_failed" }
}

/** Says why the video runtime wasn't started for lack of memory, with the figures. */
export const memoryMessage = (e: AdmissionError): string => {
  const accelerator = e.reason === "accelerator-memory"
  if (e.reason === "memory-pressure" || e.reason === "system-memory")
    return withPeakAdvice(e, refusalText(e, "video generation"))
  if (e.reason === "measurement-unavailable") {
    return "Available memory could not be measured reliably, so the video runtime was not started. Retry shortly."
  }
  if (e.poolId === "gpu-working-set" && !e.permanent) {
    const required = e.diagnostics !== undefined ? e.diagnostics.requested : e.requestedBytes
    const resident = e.requestedBytes - required
    return `Not enough GPU working set to start the video runtime alongside the models already loaded: it needs ${gibText(required)}, other loaded models use ${gibText(resident)}, and the GPU working-set limit is ${gibText(e.availableBytes)}. Free memory from a loaded model, then try again.`
  }
  const pool = accelerator ? "accelerator (GPU) memory" : "memory"
  let requested = -1
  let usable = -1
  const g = e.diagnostics
  if (g !== undefined) {
    requested = g.requested
    if (g.effectiveAvailable >= 0 && g.reserve >= 0) usable = Math.max(0, g.effectiveAvailable - g.reserve)
  }
  return withPeakAdvice(
    e,
    `Not enough free ${pool} to start the video runtime: it needs ${gibText(requested)} but only ${gibText(usable)} is usable after the safety reserve. ${FREE_MEMORY_HINT}`
  )
}
