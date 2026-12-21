// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The expected failures of commands that are only their words (Go's errors.New and fmt.Errorf in
 * cmd/localbase), and filesystem calls that failed, in the system's words.
 */
import { Data, Effect } from "effect"
import { errorText } from "../cli/printable.ts"

/** A command's failure, said in full by its message. */
export class CommandError extends Data.TaggedError("CommandError")<{ readonly msg: string }> {
  override get message(): string {
    return this.msg
  }
}

/** A CommandError with these words. */
export const commandError = (msg: string): CommandError => new CommandError({ msg })

/** A filesystem call that failed: its message is the system's, and its cause the error itself. */
export class FsError extends Data.TaggedError("FsError")<{ readonly cause: unknown }> {
  override get message(): string {
    return errorText(this.cause)
  }
}

/** Runs a synchronous filesystem call, failing with an FsError. */
export const fsTry = <A>(f: () => A): Effect.Effect<A, FsError> =>
  Effect.try({ try: f, catch: (cause) => new FsError({ cause }) })
