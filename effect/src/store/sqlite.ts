// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The SQLite connection under the store, and the Effect SQL client over it.
 *
 * One `bun:sqlite` connection per store. Go's pool of sixteen exists so that goroutines can read
 * while one writes; `bun:sqlite` is synchronous, so a second connection in this process would not
 * run anything at the same time as the first. The client's semaphore serializes statements and
 * holds a transaction's connection for the whole transaction, as Go's `_txlock=immediate` pool does
 * for a writer.
 *
 * Only the fixed credential lookup uses Bun’s connection-local statement cache. Database.close
 * finalizes it. Each request still reads current permissions, expiration and revocation from SQLite.
 */
import { constants, Database, SQLiteError } from "bun:sqlite"
import { KEY_LOOKUP } from "./keyQuery.ts"
import { Effect, Semaphore, Stream } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, SqlConnection, SqlError as SqlErrors, Statement } from "effect/sql"

// SQLite's primary result codes (the low byte of an extended one).
export const SQLITE_BUSY = 5
export const SQLITE_LOCKED = 6
export const SQLITE_READONLY = 8
export const SQLITE_CANTOPEN = 14

/** The primary SQLite result code somewhere in err's chain of causes, if SQLite's own error is there. */
export const sqliteCode = (err: unknown): number | undefined => {
  const seen = new Set<unknown>()
  let e: unknown = err
  while (typeof e === "object" && e !== null && !seen.has(e)) {
    seen.add(e)
    if (e instanceof SQLiteError && typeof e.errno === "number") return e.errno & 0xff
    const next: unknown =
      "reason" in e && typeof e.reason === "object" && e.reason !== null ? e.reason : "cause" in e ? e.cause : undefined
    e = next
  }
  return undefined
}

/** SQLite's own message for err, for a caller that wraps it: "database is locked", say. */
export const sqliteMessage = (err: unknown): string => {
  const seen = new Set<unknown>()
  let e: unknown = err
  while (typeof e === "object" && e !== null && !seen.has(e)) {
    seen.add(e)
    if (e instanceof SQLiteError) return e.message
    e =
      "reason" in e && typeof e.reason === "object" && e.reason !== null ? e.reason : "cause" in e ? e.cause : undefined
  }
  return err instanceof Error ? err.message : String(err)
}

const fail = (operation: string, message: string) => (cause: unknown) =>
  new SqlErrors.SqlError({ reason: SqlErrors.classifySqliteError(cause, { message, operation }) })

/** The flags `new Database` takes for a "file:" name. */
export const openFlags = (readonly: boolean): number =>
  constants.SQLITE_OPEN_URI |
  (readonly ? constants.SQLITE_OPEN_READONLY : constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE)

/** Opens a connection; SQLite's failure is the error. */
export const connect = (name: string, readonly: boolean): Effect.Effect<Database, SqlErrors.SqlError> =>
  Effect.try({ try: () => new Database(name, openFlags(readonly)), catch: fail("connect", "Failed to open database") })

/** Reuse only the fixed query, never the returned rows or arbitrary SQL. */
const run = (db: Database, sql: string, params: ReadonlyArray<unknown>, operation: string) =>
  Effect.try({
    try: () => {
      const cached = sql === KEY_LOOKUP
      const stmt = cached ? db.query(sql) : db.prepare(sql)
      try {
        // bun:sqlite binds what a SQLite value can be; the compiler passes nothing else.
        return stmt.all(...(params as Array<string | number | bigint | boolean | null | Uint8Array>)) as Array<
          Record<string, unknown>
        >
      } finally {
        if (!cached) stmt.finalize()
      }
    },
    catch: fail(operation, "Failed to execute statement")
  })

const runValues = (db: Database, sql: string, params: ReadonlyArray<unknown>) =>
  Effect.try({
    try: () => {
      const stmt = db.prepare(sql)
      try {
        return stmt.values(...(params as Array<string | number | bigint | boolean | null | Uint8Array>)) as Array<
          Array<unknown>
        >
      } finally {
        stmt.finalize()
      }
    },
    catch: fail("executeValues", "Failed to execute statement")
  })

/** What a statement changed, for `sql…raw`: `{ changes }`. */
export interface Changes {
  readonly changes: number
}

const runChanges = (db: Database, sql: string, params: ReadonlyArray<unknown>) =>
  Effect.try({
    try: (): Changes => {
      const stmt = db.prepare(sql)
      try {
        const r = stmt.run(...(params as Array<string | number | bigint | boolean | null | Uint8Array>))
        return { changes: r.changes }
      } finally {
        stmt.finalize()
      }
    },
    catch: fail("executeRaw", "Failed to execute statement")
  })

/** The rows changed, from what `sql…raw` returned. */
export const changesOf = (raw: unknown): number =>
  typeof raw === "object" && raw !== null && "changes" in raw && typeof raw.changes === "number" ? raw.changes : 0

const connection = (db: Database): SqlConnection.Connection => ({
  execute: (sql, params, transformRows) =>
    transformRows ? Effect.map(run(db, sql, params, "execute"), transformRows) : run(db, sql, params, "execute"),
  executeRaw: (sql, params) => runChanges(db, sql, params),
  executeValues: (sql, params) => runValues(db, sql, params),
  executeValuesUnprepared: (sql, params) => runValues(db, sql, params),
  executeUnprepared: (sql, params, transformRows) =>
    transformRows ? Effect.map(run(db, sql, params, "execute"), transformRows) : run(db, sql, params, "execute"),
  executeStream: () => Stream.die("executeStream is not implemented")
})

/**
 * The Effect SQL client over db. Transactions begin `BEGIN IMMEDIATE`, unless the connection is
 * read-only: Go's `_txlock=immediate`, so a write never meets the deferred read-to-write upgrade,
 * which fails at once with SQLITE_BUSY without consulting the busy handler.
 */
export const makeClient = (db: Database, readonly: boolean): Effect.Effect<SqlClient.SqlClient> =>
  Effect.map(makeClientWithLock(db, readonly), (c) => c.sql)

/**
 * makeClient, and the semaphore that hands out its connection. A statement or a transaction holds
 * it, so whoever closes the connection takes it first: a transaction under way ends, as Go's
 * DB.Close lets a connection a Tx holds finish before it closes.
 */
export const makeClientWithLock = (
  db: Database,
  readonly: boolean
): Effect.Effect<{ readonly sql: SqlClient.SqlClient; readonly lock: Semaphore.Semaphore }> =>
  Effect.gen(function* () {
    const conn = connection(db)
    const lock = yield* Semaphore.make(1)
    const { acquirer, borrower, isTransaction, onCommitFailure, transactionAcquirer } = SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(conn),
      semaphore: lock,
      isTransaction: () => db.inTransaction
    })
    const sql = yield* SqlClient.make({
      driver: "localbase-store",
      acquirer,
      borrower,
      compiler: Statement.makeCompilerSqlite(),
      transactionAcquirer,
      onCommitFailure,
      isTransaction,
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      beginTransaction: readonly ? "BEGIN" : "BEGIN IMMEDIATE",
      spanAttributes: [["db.system.name", "sqlite"]]
    }).pipe(Effect.provide(Reactivity.layer))
    return { sql, lock }
  })

/** SQLITE_FCNTL_PERSIST_WAL off: macOS's own SQLite keeps a -wal after the last close unless told. */
export const dropWALOnClose = (db: Database): void => {
  const value = new Int32Array(2)
  try {
    db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, value)
  } catch {
    // A connection SQLite can't ask: closing will say what it does.
  }
}
