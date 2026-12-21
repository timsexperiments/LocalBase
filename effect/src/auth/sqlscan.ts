// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reading rows as Go's database/sql Scan reads them into the auth package's variables: a string takes
 * text or a number, never NULL; a NullString takes NULL as unset. A failure names the column as Go's
 * does, so a row that can't be read stops what was reading it.
 */
import { Data, Effect } from "effect"
import type { SqlClient } from "effect/sql"
import type { Store } from "../store/handle.ts"

/** The parts of a store the auth package uses: its SQL client, and its note of a background write that failed. */
export type Db = Pick<Store, "sql" | "writeFailed">

export type Sql = SqlClient.SqlClient

export type Row = Readonly<Record<string, unknown>>

/** A row that couldn't be read into what Go reads it into. */
export class ScanError extends Data.TaggedError("ScanError")<{ readonly message: string }> {}

const scanFailed = (index: number, name: string, why: string) =>
  new ScanError({ message: `sql: Scan error on column index ${index}, name "${name}": ${why}` })

/** A column scanned into a Go string. */
export const scanString = (row: Row, name: string, index = 0): Effect.Effect<string, ScanError> => {
  const v = row[name]
  if (typeof v === "string") return Effect.succeed(v)
  if (typeof v === "number" || typeof v === "bigint") return Effect.succeed(String(v))
  if (v instanceof Uint8Array) return Effect.succeed(new TextDecoder().decode(v))
  return Effect.fail(scanFailed(index, name, "converting NULL to string is unsupported"))
}

/** A column scanned into a Go int64. */
export const scanInt = (row: Row, name: string, index = 0): Effect.Effect<number, ScanError> => {
  const v = row[name]
  if (typeof v === "number" && Number.isInteger(v)) return Effect.succeed(v)
  if (typeof v === "bigint") return Effect.succeed(Number(v))
  if (typeof v === "string" && /^[+-]?\d+$/.test(v)) return Effect.succeed(Number(v))
  if (v === null || v === undefined) {
    return Effect.fail(scanFailed(index, name, "converting NULL to int64 is unsupported"))
  }
  return Effect.fail(scanFailed(index, name, `converting driver.Value type to a int64: invalid syntax`))
}

/** A column scanned into a sql.NullString: undefined for NULL. */
export const scanNullString = (row: Row, name: string): string | undefined => {
  const v = row[name]
  if (v === null || v === undefined) return undefined
  if (v instanceof Uint8Array) return new TextDecoder().decode(v)
  return String(v)
}

/** Runs a query written with ? placeholders, as Go's are. */
export const query = (sql: Sql, statement: string, ...params: ReadonlyArray<unknown>) =>
  sql.unsafe<Row>(statement, params)

/** Runs a statement and gives the rows it changed. */
export const exec = (sql: Sql, statement: string, ...params: ReadonlyArray<unknown>) =>
  Effect.map(sql.unsafe(statement, params).raw, (raw) =>
    typeof raw === "object" && raw !== null && "changes" in raw && typeof raw.changes === "number" ? raw.changes : 0
  )
