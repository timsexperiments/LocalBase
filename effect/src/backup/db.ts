// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The raw reads this unit makes of a database, outside the store: read-only, with the schema's
 * functions untrusted, and a busy wait of its own (internal/backup/secrets.go's openReadOnly,
 * retryBusy, tableExists and the like). A failed read is always an error, never an answer of "none".
 */
import type { Database } from "bun:sqlite"
import { Effect } from "effect"
import * as fs from "node:fs"
import type { SqlClient, SqlError } from "effect/sql"
import { dsn } from "../store/handle.ts"
import { connect, makeClient } from "../store/sqlite.ts"
import { isBusy as storeIsBusy } from "../store/errors.ts"
import { inWAL } from "../store/walFiles.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import { busyWaitFor, type Options, readBusyMillisFor } from "./options.ts"

/** A connection of this unit's own: the SQL client, and the connection under it. */
export interface Conn {
  readonly sql: SqlClient.SqlClient
  readonly db: Database
}

/** SQLITE_READONLY_ROLLBACK: a journal left by a process that stopped mid-write. */
export const SQLITE_READONLY_ROLLBACK = 8 | (3 << 8)

/** SQLite's extended result code somewhere in err's chain of causes. */
export const sqliteErrno = (err: unknown): number | undefined => {
  const seen = new Set<unknown>()
  let e: unknown = err
  while (typeof e === "object" && e !== null && !seen.has(e)) {
    seen.add(e)
    if (e instanceof Error && e.name === "SQLiteError" && "errno" in e && typeof e.errno === "number") return e.errno
    e =
      "reason" in e && typeof e.reason === "object" && e.reason !== null ? e.reason : "cause" in e ? e.cause : undefined
  }
  return undefined
}

/** A database that is busy or locked, found anywhere in the chain of causes. */
export const isBusy = (err: unknown): boolean => err !== undefined && storeIsBusy(err)

/**
 * isUnfinishedWrite is a database whose journal was left by a process that stopped mid-write. Its file
 * can't be trusted until SQLite plays that journal back, which takes opening it for writing. A process
 * still writing holds a lock, so its journal doesn't count.
 */
export const isUnfinishedWrite = (err: unknown): boolean => sqliteErrno(err) === SQLITE_READONLY_ROLLBACK

const closeQuietly = (db: Database): void => {
  try {
    db.close(false)
  } catch {
    // nothing was written
  }
}

/** Opens a connection with query in its URI, and runs pragmas before anything reads it. */
export const openConn = (
  path: string,
  query: string,
  readonly: boolean,
  pragmas: ReadonlyArray<string>
): Effect.Effect<Conn, SqlError.SqlError> =>
  Effect.gen(function* () {
    const db = yield* connect(dsn(path, query), readonly)
    const ready = Effect.gen(function* () {
      const sql = yield* makeClient(db, readonly)
      for (const p of pragmas) yield* sql.unsafe(p).raw
      return { sql, db }
    })
    return yield* ready.pipe(Effect.tapError(() => Effect.sync(() => closeQuietly(db))))
  })

export const closeConn = (c: Conn): Effect.Effect<void> => Effect.sync(() => closeQuietly(c.db))

/**
 * openReadOnly: mode=ro, the wait a test may shorten, and the schema's functions untrusted.
 *
 * A database in write-ahead logging with no -shm beside it is a private copy (readRoot reads an original
 * like that only through one). The system SQLite Bun uses can't open such a file read-only: it won't
 * make the -shm and -wal a read needs, where the Go build's SQLite does. So a copy is opened read-write,
 * which only ever changes the copy, and is still only read.
 */
export const openReadOnly = (path: string, o: Options): Effect.Effect<Conn, SqlError.SqlError> => {
  const pragmas = [`PRAGMA busy_timeout = ${readBusyMillisFor(o)}`, "PRAGMA trusted_schema = OFF"]
  if (inWAL(path) && !fs.existsSync(path + "-shm")) return openConn(path, "", false, pragmas)
  return openConn(path, "mode=ro", true, pragmas)
}

/** Runs f on a connection, and closes it after. */
export const withConn = <A, E, R>(
  open: Effect.Effect<Conn, SqlError.SqlError>,
  f: (c: Conn) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, R> => Effect.acquireUseRelease(open, f, closeConn)

/** Runs f on a read-only connection to path. */
export const withReadOnly = <A, E, R>(path: string, o: Options, f: (c: Conn) => Effect.Effect<A, E, R>) =>
  withConn(openReadOnly(path, o), f)

/** One query's rows, as arrays of values in column order. */
export const rows = (
  sql: SqlClient.SqlClient,
  query: string,
  params: ReadonlyArray<unknown> = []
): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError.SqlError> => sql.unsafe(query, params).values

/** A statement that returns nothing, or whose rows don't matter. */
export const exec = (
  sql: SqlClient.SqlClient,
  query: string,
  params: ReadonlyArray<unknown> = []
): Effect.Effect<void, SqlError.SqlError> => Effect.asVoid(sql.unsafe(query, params).raw)

/** The first column of the first row, or undefined when there is no row (Go's sql.ErrNoRows). */
export const scalar = (sql: SqlClient.SqlClient, query: string, params: ReadonlyArray<unknown> = []) =>
  Effect.map(rows(sql, query, params), (r) => (r.length === 0 ? undefined : r[0]?.[0]))

/** A COUNT(*) or another integer, as a number. */
export const count = (sql: SqlClient.SqlClient, query: string, params: ReadonlyArray<unknown> = []) =>
  Effect.map(scalar(sql, query, params), (v) => Number(v ?? 0))

/** A value as Go scans it into a string: text as it is, a number in its decimal form, NULL as "". */
export const text = (v: unknown): string => {
  if (v === null || v === undefined) return ""
  if (typeof v === "string") return v
  if (v instanceof Uint8Array) return new TextDecoder().decode(v)
  return String(v)
}

/** A value as Go scans it into a sql.NullString: undefined for NULL. */
export const nullText = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : text(v))

/**
 * tableExists says so when it can't tell. An answer of "no" on a failed read once made a busy database
 * look like one with no migrations, no models and no revocations.
 */
export const tableExists = (sql: SqlClient.SqlClient, table: string) =>
  Effect.map(count(sql, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`, [table]), (n) => n > 0)

/**
 * tablesExist says whether a database has all of these. A root last opened by an older version lacks
 * the tables added since, which is having no rows in them, not a failed read.
 */
export const tablesExist = (sql: SqlClient.SqlClient, ...tables: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const t of tables) if (!(yield* tableExists(sql, t))) return false
    return true
  })

export const columnExists = (sql: SqlClient.SqlClient, table: string, column: string) =>
  Effect.map(count(sql, `SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, [table, column]), (n) => n > 0)

const BUSY_RETRY_PAUSE_MS = 100

/**
 * retryBusy runs a read until the database lets it, for up to the busy wait or a test's shorter one.
 * The read must be safe to run again. It succeeds with the read's success, or fails with its last
 * failure.
 */
export const retryBusy = <A, E, R>(read: Effect.Effect<A, E, R>, o: Options): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const deadline = Date.now() + busyWaitFor(o)
    const attempt: Effect.Effect<A, E, R> = Effect.catchIf(
      read,
      (e) => isBusy(e) && Date.now() < deadline,
      () => Effect.andThen(Effect.sleep(BUSY_RETRY_PAUSE_MS), attempt)
    )
    return attempt
  })

/** quoteName quotes an identifier for SQLite. */
export const quoteName = (name: string): string => `"${name.replaceAll(`"`, `""`)}"`

/** A value's text as Go's database/sql asString gives it before parsing a number, and its Go type. */
const goScanText = (v: unknown): { readonly type: string; readonly s: string } => {
  if (typeof v === "string") return { type: "string", s: v }
  if (v instanceof Uint8Array) return { type: "[]uint8", s: new TextDecoder().decode(v) }
  if (typeof v === "bigint") return { type: "int64", s: v.toString() }
  if (typeof v === "number") {
    // SQLite's integers fit an int64 exactly; anything else came back as a REAL, which Go formats with 'g'.
    const integer = Number.isSafeInteger(v)
    return { type: integer ? "int64" : "float64", s: String(v).replace(/e([+-])(\d)$/, "e$10$2") }
  }
  return { type: typeof v, s: String(v) }
}

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/**
 * scanInt is Go's Row.Scan of a column into an int: NULL, text that isn't a decimal integer, a REAL with a
 * fraction, or a number outside an int64 is an error, in Go's words.
 */
export const scanInt = (v: unknown, column: string): { readonly value: number } | { readonly err: string } => {
  const prefix = `sql: Scan error on column index 0, name ${goQuote(column)}: `
  if (v === null || v === undefined) return { err: prefix + "converting NULL to int is unsupported" }
  const { type, s } = goScanText(v)
  const bad = (why: string) => ({
    err: prefix + `converting driver.Value type ${type} (${goQuote(s)}) to a int: ${why}`
  })
  if (!/^[+-]?[0-9]+$/.test(s)) return bad("invalid syntax")
  const n = BigInt(s)
  if (n < INT64_MIN || n > INT64_MAX) return bad("value out of range")
  return { value: Number(n) }
}
