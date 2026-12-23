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

export const commandError = (msg: string): CommandError => new CommandError({ msg })

/** Says a full disk or a refused file in plain words, with its path and what to do. */
export const explainFileError = (err: unknown): unknown => {
  if (!(err instanceof FileSystemError)) return err
  switch (err.code) {
    case "ENOSPC":
    case "EDQUOT":
      return commandError(`There is no room left to write ${err.path}. Free some disk space, then try again.`)
    case "EACCES":
    case "EPERM":
      return commandError(`This account isn't allowed to use ${err.path}. Check who owns it and its permissions.`)
    case "EROFS":
      return commandError(`${err.path} can't be written, because its disk is read-only.`)
    default:
      return err
  }
}

/** Runs a synchronous filesystem call on `path`. */
export const onFile = <A>(path: string, call: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: call, catch: (cause) => FileSystemError.from(path, cause) })

/** Deletes a file, if it is there. */
export const removeFile = (path: string) =>
  onFile(path, () => unlinkSync(path)).pipe(Effect.catchIf(isNotExist, () => Effect.void))
