// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Why a runtime wasn't started, in words. */
import type { AdmissionError } from "./admission.ts"
import { gibText } from "./gib.ts"

/** The message, and for a figure raised to a peak seen here, how to clear that peak. */
export const withPeakAdvice = (e: AdmissionError, message: string): string =>
  e.confidence === "observed"
    ? `${message} The figure is the most this computer has seen the model use. If that came from an unusually large request, clear it with local-base models forget-peaks <model>.`
    : message

/**
 * Says why a runtime wasn't started, what has the memory and what to do. The figures are the
 * host's reserve, what is free and what LocalBase has reserved, never which models. Anything else
 * keeps the general sentence.
 */
export const refusalText = (e: AdmissionError, subject: string): string => {
  let free = ""
  let requested = e.requestedBytes
  const g = e.diagnostics
  if (g !== undefined) {
    requested = g.requested
    if (g.effectiveAvailable >= 0 && g.reserve >= 0) {
      free = `, and ${gibText(Math.max(0, g.effectiveAvailable - g.reserve))} is free after keeping ${gibText(g.reserve)} for your computer`
    }
  }
  let reserved = "LocalBase's loaded models have " + gibText(e.reservedBytes) + " reserved"
  let action = "Free memory from a loaded model or close other apps, then try again."
  if (e.reservedBytes === 0) {
    reserved = ""
    action = "LocalBase has nothing loaded, so other apps are using this memory. Close other apps, then try again."
  }
  switch (e.reason) {
    case "memory-pressure":
      if (requested > 0 && reserved !== "")
        action = "It needs " + gibText(requested) + ", and " + reserved + ". " + action
      else if (requested > 0) action = "It needs " + gibText(requested) + ". " + action
      else if (reserved !== "") action = reserved + ". " + action
      return `This computer is under memory pressure, so ${subject} wasn't started. ${action}`
    case "system-memory":
      if (reserved !== "") action = reserved + ". " + action
      if (requested <= 0) return `Not enough free memory to start ${subject}${free}. ${action}` // not known: the job's failure didn't carry it
      return `Not enough free memory to start ${subject}: it needs ${gibText(requested)}${free}. ${action}`
  }
  return "Insufficient available memory to start the requested runtime. Please try again shortly."
}
