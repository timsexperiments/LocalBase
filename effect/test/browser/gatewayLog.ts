// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

const KEY_SHAPE = /lb_[A-Za-z0-9_-]{32}/
const CRASH = /^(panic\b|error: |Uncaught )/

const crashEvent = (line: string) => {
  try {
    const event = JSON.parse(line) as { readonly eventName?: unknown }
    return event.eventName === "http.panic"
  } catch {
    return false
  }
}

/**
 * What must never be in a gateway's log: an API key of any kind, or a crash. Returns the problem, or
 * undefined. It names the line and never quotes it, because the line may hold the key.
 */
export const logProblem = (log: string, secrets: ReadonlyArray<string> = []) => {
  let crash: string | undefined
  for (const [index, line] of log.split("\n").entries()) {
    if (KEY_SHAPE.test(line) || secrets.some((secret) => line.includes(secret))) {
      return `an API key is in the gateway log, line ${index + 1}`
    }
    if (CRASH.test(line) || crashEvent(line)) crash ??= `the gateway crashed: log line ${index + 1}`
  }
  return crash
}
