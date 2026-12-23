// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Whether `config apply` restarts the managed service.
 */
import { Result } from "effect"
import type { Status } from "../service/status.ts"
import { DocumentError } from "./conf.ts"

/**
 * Whether apply restarts the managed service, or why it refuses before saving, as a DocumentError: auto
 * restarts for restart-required changes unless the gateway is foreground, unknown or stopping, and only
 * saves when no service is running or installed; always restarts, installing the service if there is none;
 * --wait needs a running gateway or a restart.
 */
export const restartDecision = (
  policy: string,
  wait: boolean,
  restartRequired: boolean,
  { state, managerAvailable, definitionInstalled }: Pick<Status, "state" | "managerAvailable" | "definitionInstalled">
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
    restart = running || definitionInstalled
  }
  if (restart && (!managerAvailable || unsafe)) {
    return fail("Cannot safely restart this gateway with the service manager.")
  }
  if (wait && !restart && (restartRequired || (!running && state !== "foreground"))) {
    return fail("--wait requires a running gateway without pending restart changes, or --restart always.")
  }
  return Result.succeed(restart)
}
