// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The points in this unit a test reaches into (internal/backup/options.go). The empty object is how
 * the unit runs, and the exported functions pass that, so nothing here can be set from outside.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import * as fs from "node:fs"
import { fullSync } from "../safefile/safefile.ts"
import { BackupError, failure, messageOf } from "./errors.ts"

export interface Options {
  /** (tests) how long a step keeps trying a busy database, in ms; unset is {@link BUSY_WAIT_LIMIT_MS} */
  readonly busyWait?: number
  /** (tests) how long one read waits on SQLite, in ms; unset is {@link READ_BUSY_MILLIS_LIMIT} */
  readonly readBusyMillis?: number
  /** (tests) runs at each named step of a commit and its undo: an error returned is a failure, a throw a crash */
  readonly step?: (name: string) => Error | undefined
  /** (tests) unset is fsync of a directory: a failing disk can't be arranged any other way. It throws to fail. */
  readonly dirSync?: (dir: string, fd: number) => void
  /** (tests) unset is settleJournalMode, which no real file has been found to fail */
  readonly settle?: (sql: SqlClient.SqlClient) => Effect.Effect<void, unknown>
  /** (tests) runs just after the comparison's first read of the target: a writer arriving then */
  readonly targetRead?: () => void
  /** (tests) unset is fs.linkSync: a file system without links takes placeFile's copying path */
  readonly link?: (from: string, to: string) => void
  /** (tests) unset is fs.fchmodSync */
  readonly chmod?: (fd: number, mode: number) => void
  /** (tests) unset is LEAVE_WAL_PRAGMA: a test can see SQLite answer with another mode */
  readonly leaveWAL?: string
}

/** How long one read waits on SQLite, in ms. */
export const READ_BUSY_MILLIS_LIMIT = 5000
/** How long a step keeps trying a busy database, in ms. */
export const BUSY_WAIT_LIMIT_MS = 60_000

/** leaveWALPragma takes a database out of write-ahead logging. */
export const LEAVE_WAL_PRAGMA = "PRAGMA journal_mode=DELETE"

export const leaveWALStatement = (o: Options): string =>
  o.leaveWAL !== undefined && o.leaveWAL !== "" ? o.leaveWAL : LEAVE_WAL_PRAGMA

export const busyWaitFor = (o: Options): number =>
  o.busyWait !== undefined && o.busyWait > 0 ? o.busyWait : BUSY_WAIT_LIMIT_MS

export const readBusyMillisFor = (o: Options): number =>
  o.readBusyMillis !== undefined && o.readBusyMillis > 0 ? o.readBusyMillis : READ_BUSY_MILLIS_LIMIT

/** A test's step: its error is a failure, and a throw is a crash (a defect, which runs only finalizers). */
export const atStep = (o: Options, name: string): Effect.Effect<void, BackupError> =>
  Effect.suspend(() => {
    const err = o.step?.(name)
    return err === undefined ? Effect.void : Effect.fail(failure(err.message, err))
  })

const errnoOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : ""

/**
 * syncDir makes the renames in a directory last through a power cut. A file system that can't do that
 * for a directory says so with EINVAL or ENOTSUP, and there is nothing more to wait for there.
 */
export const syncDirSync = (o: Options, dir: string): BackupError | undefined => {
  let fd: number
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY)
  } catch (e) {
    return failure(messageOf(e), e)
  }
  try {
    if (o.dirSync !== undefined) o.dirSync(dir, fd)
    else fullSync(fd)
    return undefined
  } catch (e) {
    const code = errnoOf(e)
    if (code === "EINVAL" || code === "ENOTSUP" || code === "EOPNOTSUPP") return undefined
    return failure(messageOf(e), e)
  } finally {
    fs.closeSync(fd)
  }
}

export const syncDir = (o: Options, dir: string): Effect.Effect<void, BackupError> =>
  Effect.suspend(() => {
    const err = syncDirSync(o, dir)
    return err === undefined ? Effect.void : Effect.fail(err)
  })

export const targetReadDone = (o: Options): void => o.targetRead?.()

export const linkFile = (o: Options, from: string, to: string): void =>
  o.link !== undefined ? o.link(from, to) : fs.linkSync(from, to)

export const chmodFile = (o: Options, fd: number, mode: number): void =>
  o.chmod !== undefined ? o.chmod(fd, mode) : fs.fchmodSync(fd, mode)
