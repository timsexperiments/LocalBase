// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The store's typed failures (internal/store's errors, busy.go, read_error.go). */
import { Data } from "effect"
import { SQLITE_BUSY, SQLITE_LOCKED, sqliteCode, sqliteMessage } from "./sqlite.ts"

/** A failure of the store's own, with Go's message. cause is the error underneath, if any. */
export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** Go's ErrInUse: something else held the database for longer than the busy timeout while it was opened. */
export const IN_USE_MESSAGE = "Another LocalBase process is using this root. Stop it or wait, then try again."

export class InUseError extends Data.TaggedError("InUseError")<{ readonly cause?: unknown }> {
  override get message(): string {
    return IN_USE_MESSAGE
  }
}

/** Go's ErrNotConfigured, and an unusable config row. */
export const NOT_CONFIGURED_MESSAGE = "LocalBase is not configured; run `local-base configure`"

export class NotConfiguredError extends Data.TaggedError("NotConfiguredError")<{ readonly message: string }> {}

/** A -wal beside the database that may not be its own: checkWALBelongs' refusal, in Go's words. */
export class WALRefusedError extends Data.TaggedError("WALRefusedError")<{ readonly message: string }> {}

/** Go's ErrKeyNotFound. */
export class KeyNotFoundError extends Data.TaggedError("KeyNotFoundError")<{ readonly id: string }> {
  override get message(): string {
    return `API key not found: ${this.id}`
  }
}

/**
 * IsBusy: whether a failure was only the database being locked by someone else (SQLITE_BUSY or
 * SQLITE_LOCKED), so that a caller can say so rather than treat it as a broken or empty database.
 * Only SQLite's own error counts, found anywhere in the chain of causes.
 */
export const isBusy = (err: unknown): boolean => {
  const code = sqliteCode(err)
  return code === SQLITE_BUSY || code === SQLITE_LOCKED
}

const BUSY_MESSAGE =
  "The database is busy: the gateway or another command is writing to it. Try again in a moment. If it keeps happening, stop the gateway, or whatever else is writing."

/** A database that stayed locked past SQLite's wait. Its message is what a person should read; the raw error is its cause. */
export class BusyError extends Data.TaggedError("BusyError")<{ readonly cause: unknown }> {
  override get message(): string {
    return BUSY_MESSAGE
  }
}

/** What a ReadError was reading, for the warning a listing carries. */
export const READ_PEAKS = "peak-read-failed"
export const READ_CAPABILITIES = "capability-read-failed"
export const READ_LIBRARY = "library-read-failed"

/** A read something needed and couldn't do, naming which, so nothing goes on as if there were nothing there. */
export class ReadError extends Data.TaggedError("ReadError")<{
  readonly step: string
  readonly cause: unknown
  /** One of the READ_ constants, when a listing reports it. */
  readonly kind: string
}> {
  override get message(): string {
    // SQLite's own message ("database is locked"), as Go's err.Error() carries the driver's.
    return `${this.step}: ${sqliteMessage(this.cause)}`
  }

  /** Why, in words that are safe to show: never the database's own. */
  reason(): string {
    return isBusy(this.cause) ? "the database is busy" : "the read failed"
  }
}
