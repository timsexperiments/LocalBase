// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Files that a gateway before this one left, each read once at the start. One that can't be read then is kept,
 * as it may be readable the next time, and goes once it is too old.
 */
import * as fs from "node:fs"
import { Effect } from "effect"
import { FileSystemError, isNotExist, readOwnedRegular } from "../../safefile/safefile.ts"
import type { CheckpointStore } from "./store.ts"

const writtenAt = (path: string): number | undefined => {
  try {
    return fs.lstatSync(path).mtimeMs
  } catch {
    return undefined
  }
}

export class LeftFiles {
  /** Those that couldn't be read, and when each was written (epoch ms). */
  private readonly unread = new Map<string, number>()
  private readonly codes = new Set<string>()

  constructor(private readonly store: CheckpointStore) {}

  /** A file's contents, or undefined when there is nothing to take back. What isn't this user's own plain file is removed. */
  read(path: string, now: number): Effect.Effect<Uint8Array | undefined> {
    return readOwnedRegular(path).pipe(
      Effect.catch((e) =>
        Effect.sync(() => {
          if (e._tag === "UnsafeFileError") this.store.remove(path)
          else if (!isNotExist(e)) {
            this.failed(e)
            // With a clock that was set back, one from the future would be kept until then.
            this.unread.set(path, Math.min(writtenAt(path) ?? now, now))
          }
          return undefined
        })
      )
    )
  }

  /** Counts an error towards the warning. */
  failed(e: FileSystemError): void {
    this.codes.add(e.code)
  }

  /** Removes the unread files written before a time. */
  sweep(before: number): void {
    for (const [path, written] of this.unread)
      if (written < before) {
        this.unread.delete(path)
        this.store.remove(path)
      }
  }

  /** Says once that some couldn't be read: only the kinds of error, never what or whose they are. */
  warn(event: string, message: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.codes.size === 0) return Effect.void
      const codes = [...this.codes].join(",")
      this.codes.clear()
      return Effect.logWarning(message).pipe(Effect.annotateLogs({ event, category: "run", codes }))
    })
  }
}
