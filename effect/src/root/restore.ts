// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A root a restore left half done (internal/root/restore.go). */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as lease from "../lease/lease.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { printable } from "../termsafe/termsafe.ts"
import { canonical, defaultRootNote } from "./canonical.ts"
import { RESTORE_JOURNAL_NAME } from "./files.ts"
import { shellQuote, UnsafeRootError } from "./secure.ts"

/**
 * Whether a live process holds this root's operation lease for a restore. Whatever can't be read
 * isn't running: the journal is still there, and the undo takes the lease itself.
 */
export const restoreRunning = (dir: string): Effect.Effect<boolean> =>
  canonical(dir).pipe(
    Effect.flatMap((c) => lease.running(c, "restore")),
    Effect.orElseSucceed(() => false)
  )

/**
 * Refuses a root a restore left half done. It is asked separately from secure, which asks whether a
 * root can be trusted, and after it, so that a journal someone else planted gets that refusal first.
 */
export const unfinishedRestore = (dir: string): Effect.Effect<void, UnsafeRootError | FileSystemError> =>
  Effect.gen(function* () {
    const path = join(dir, RESTORE_JOURNAL_NAME)
    try {
      fs.lstatSync(path)
    } catch (e) {
      const err = FileSystemError.from(path, e)
      if (err.code === "ENOENT") return
      return yield* err
    }
    // Telling someone to undo a restore that's still running would be wrong, and the undo would refuse.
    if (yield* restoreRunning(dir)) {
      const note = yield* defaultRootNote(dir)
      return yield* new UnsafeRootError({
        path: "",
        problem: `A restore is running on ${shellQuote(printable(dir))}.${note} Wait for it to finish, then run this again.`,
        fix: ""
      })
    }
    return yield* new UnsafeRootError({
      path,
      problem: "a restore did not finish",
      fix: `Run: local-base --root ${shellQuote(dir)} restore --undo`
    })
  })
