// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Whether `config apply` restarts the managed service (internal/conf/restart.go).
 */
import { Result } from "effect"
import { DocumentError } from "./conf.ts"

/**
 * Whether apply restarts the managed service, or why it refuses before saving (TS
 * applyConfiguration), as a DocumentError (bad input): auto restarts for restart-required changes
 * unless the gateway is foreground, unknown or stopping; always restarts; --wait needs a running
 * gateway or a restart.
 */
export const restartDecision = (
  policy: string,
  wait: boolean,
  restartRequired: boolean,
  state: string,
  managerAvailable: boolean
): Result.Result<boolean, DocumentError> => {
  let restart = policy === "always"
  const running = state === "running" || state === "starting"
  const unsafe = state === "foreground" || state === "unknown" || state === "stopping"
  const fail = (message: string) => Result.fail(new DocumentError({ message }))
  if (policy === "auto" && restartRequired) {
    if (unsafe) {
      return fail(
        "Cannot automatically restart this gateway. Use --restart never to save, then restart its owner explicitly."
      )
    }
    restart = true
  }
  if (restart && (!managerAvailable || unsafe)) {
    return fail("Cannot safely restart this gateway with the service manager.")
  }
  if (wait && !restart && (restartRequired || (!running && state !== "foreground"))) {
    return fail("--wait requires a running gateway without pending restart changes, or --restart always.")
  }
  return Result.succeed(restart)
}
