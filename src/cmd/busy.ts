// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A busy, unreadable or unwritable database, in plain words. */
import { Data, Effect } from "effect"
import { ReasonedError } from "../cli/cli.ts"
import { findError } from "../cli/printable.ts"
import { errorText } from "../shared/errors.ts"
import { sqliteMessage } from "../store/sqlite.ts"
import * as Store from "../store/store.ts"
import { commandError } from "./errors.ts"

/** A failure that says which step met it: "<step>: <the busy message>". */
class StepError extends Data.TaggedError("StepError")<{ readonly step: string; readonly cause: unknown }> {
  override get message(): string {
    return `${this.step}: ${errorText(this.cause)}`
  }
}

/** Says a busy database, or a disk that failed it, in plain words, whichever command met it, and which step met it. */
export const explainError = (err: unknown): unknown => {
  if (Store.isDiskFailure(err)) {
    return commandError(
      `The database couldn't be read or written (${sqliteMessage(err)}). The disk may be full: free some space, then try again.`
    )
  }
  if (!Store.isBusy(err)) return err
  const busy = new Store.BusyError({ cause: err })
  const failed = findError(err, (x): x is Store.ReadError => x instanceof Store.ReadError)
  if (failed !== undefined) {
    return new ReasonedError({ err: new StepError({ step: failed.step, cause: busy }), reason: "database_busy" })
  }
  return new ReasonedError({ err: busy, reason: "database_busy" })
}

export const failedRead = (step: string, cause: unknown): Store.ReadError =>
  new Store.ReadError({ step, cause, kind: "" })

/**
 * Reads the stored settings for a listing command. A database with none yet leaves the defaults to
 * stand in (undefined). Any other failure means there are settings it couldn't read, and defaults
 * reported as if they were those would be wrong, and exit 0.
 */
export const persistedConfig = (st: Store.Store): Effect.Effect<Store.Config | undefined, Store.ReadError> =>
  st
    .loadConfig()
    .pipe(
      Effect.catch((err) =>
        err instanceof Store.NotConfiguredError
          ? Effect.succeed(undefined)
          : Effect.fail(failedRead("reading the saved settings", err))
      )
    )
