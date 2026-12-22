// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Judging a backup's database before anything runs against it, and leaving the staged one as one file. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { compareBytes } from "../shared/order.ts"
import * as Store from "../store/store.ts"
import { closeConn, openReadOnly, quoteName, rows, text } from "./db.ts"
import { refuse } from "./errors.ts"
import { MAX_DATABASE_ROWS, MAX_DATABASE_TABLE_BYTES, MAX_DATABASE_VALUE_BYTES } from "./layout.ts"
import type { Options } from "./options.ts"

/** usage_hourly piles up, and a restore never reads it into memory, so only its values are limited. */
const USAGE_TABLE = "usage_hourly"

const unreadable = (e: unknown) => refuse("The database can't be read: %v", e)
const damaged = (e: unknown) => refuse("The database is damaged: %v", e)

/**
 * Judges the file before anything runs against it: read-only, with the schema's functions untrusted, and
 * before any migration. integrity_check alone would pass a trigger that adds a role binding after every
 * policy change, and no report would show it.
 */
export const checkDatabase = (dbPath: string, o: Options) =>
  Effect.acquireUseRelease(
    openReadOnly(dbPath, o).pipe(Effect.mapError(damaged)),
    ({ sql }) =>
      Effect.gen(function* () {
        const result = yield* rows(sql, `PRAGMA integrity_check(1)`).pipe(Effect.mapError(damaged))
        const first = text(result[0]?.[0])
        if (first !== "ok") return yield* refuse("The database is damaged: %s", first)
        yield* Store.schemaVersion(sql).pipe(Effect.mapError((e) => refuse("The database can't be used: %v", e)))
        const bad = yield* Store.schemaDifferences(sql).pipe(Effect.mapError(unreadable))
        if (bad.length > 0) {
          return yield* refuse(
            "The database holds what LocalBase does not make, so it was changed by something else: %s.",
            bad.join("; ")
          )
        }
        yield* checkDatabaseSize(sql)
        yield* checkForeignKeys(sql)
      }),
    closeConn
  ).pipe(Effect.withSpan("backup.checkDatabase"))

/**
 * Refuses a database holding more than a root could, before anything reads it into
 * memory. octet_length takes a value's size from its header, so a large value isn't read to find out that
 * it's large.
 */
const checkDatabaseSize = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const tables = yield* rows(sql, `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).pipe(
      Effect.mapError(unreadable)
    )
    for (const [table] of tables) {
      const name = text(table)
      const columns = (yield* rows(sql, `SELECT name FROM pragma_table_info(?)`, [name]).pipe(
        Effect.mapError(unreadable)
      )).map((r) => quoteName(text(r[0])))
      let query = `SELECT COUNT(*)`
      for (const column of columns) {
        query += `, COALESCE(MAX(octet_length(${column})), 0), COALESCE(SUM(octet_length(${column})), 0)`
      }
      const r = yield* rows(sql, query + ` FROM ${quoteName(name)}`).pipe(Effect.mapError(unreadable))
      const values = (r[0] ?? []).map((v) => Number(v ?? 0))
      let total = 0
      for (let i = 0; i < columns.length; i++) {
        const largest = values[1 + 2 * i] ?? 0
        if (largest > MAX_DATABASE_VALUE_BYTES) {
          return yield* refuse(
            "The database holds more than a root could, so it was changed by something else: a value of %d bytes in %s.",
            largest,
            name
          )
        }
        total += values[2 + 2 * i] ?? 0
      }
      if (name === USAGE_TABLE) continue
      const n = values[0] ?? 0
      if (n > MAX_DATABASE_ROWS) {
        return yield* refuse(
          "The database holds more than a root could, so it was changed by something else: %d rows in %s.",
          n,
          name
        )
      }
      if (total > MAX_DATABASE_TABLE_BYTES) {
        return yield* refuse(
          "The database holds more than a root could, so it was changed by something else: %d bytes in %s.",
          total,
          name
        )
      }
    }
  })

/** SQLite's own words for a journal mode, the only ones a refusal shows. */
export const JOURNAL_MODES: ReadonlyArray<string> = ["delete", "truncate", "persist", "memory", "wal", "off"]

/** A journal mode that didn't change. Its mode is always one of JOURNAL_MODES. */
export class ModeStayedError extends Error {
  override readonly name = "ModeStayedError"
  constructor(readonly mode: string) {
    super("its journal mode stayed " + mode)
  }
}

/**
 * modeAfterSettling says what SQLite's answer means. An answer that isn't one of its own words, which
 * SQLite doesn't give, is said without it.
 */
export const modeAfterSettling = (mode: string): Error | undefined => {
  const m = mode.toLowerCase()
  if (m === "delete") return undefined
  if (JOURNAL_MODES.includes(m)) return new ModeStayedError(m)
  return new Error("its journal mode didn't change")
}

/**
 * settleJournalMode leaves the staged database as one file. How a database is journaled is the store's to
 * decide, so a file doesn't get to choose it for the root by what its header claims, and nothing beside the
 * database has to move with it. It's the last thing done to the staged database.
 */
export const settleJournalMode = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const r = yield* rows(sql, `PRAGMA journal_mode=DELETE`)
    const err = modeAfterSettling(text(r[0]?.[0]))
    if (err !== undefined) return yield* Effect.fail(err)
  })

/**
 * Refuses a database with rows pointing at something that isn't there. LocalBase keeps foreign keys on,
 * so only an edit of the file can make one. It says how many rows, and nothing in them.
 */
const checkForeignKeys = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const r = yield* rows(sql, `PRAGMA foreign_key_check`).pipe(
      Effect.mapError((e) => refuse("The database can't be read: %v", e))
    )
    if (r.length === 0) return
    const counts = new Map<string, number>()
    for (const row of r) {
      const table = text(row[0])
      counts.set(table, (counts.get(table) ?? 0) + 1)
    }
    const found = [...counts].map(([t, n]) => `${t}: ${n}`).sort(compareBytes)
    return yield* refuse(
      "The database has rows pointing at something that isn't there, so it was changed by something else. %s.",
      found.join(", ")
    )
  })
