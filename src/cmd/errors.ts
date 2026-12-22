// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Commands' expected failures: those that are only their words, and filesystem calls. */
import { Data, Effect } from "effect"
import { unlinkSync } from "node:fs"
import { FileSystemError, isNotExist } from "../safefile/safefile.ts"

/** A command's failure, said in full by its message. */
export class CommandError extends Data.TaggedError("CommandError")<{ readonly msg: string }> {
  override get message(): string {
    return this.msg
  }
}

/** A CommandError with these words. */
export const commandError = (msg: string): CommandError => new CommandError({ msg })

/** Runs a synchronous filesystem call on `path`. */
export const onFile = <A>(path: string, call: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: call, catch: (cause) => FileSystemError.from(path, cause) })

/** Deletes a file, if it is there. */
export const removeFile = (path: string) =>
  onFile(path, () => unlinkSync(path)).pipe(Effect.catchIf(isNotExist, () => Effect.void))
