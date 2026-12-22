// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A database's shape, compared with what this build creates (internal/store/schema.go). A backup is
 * input from someone else (DESIGN §34.5), so its shape comes from SQLite's own view of each table,
 * not the text it was created with: the builds write the same definitions with different quoting and
 * spacing, and a false refusal would make a real backup useless.
 */
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { StoreError } from "./errors.ts"
import { LOCAL_SCHEMA } from "./localSchema.ts"
import { DRIZZLE_TABLE, DRIZZLE_TABLE_NAME, loadMigrations, statements } from "./migrations.ts"
import { makeClient } from "./sqlite.ts"

type Sql = SqlClient.SqlClient

/** What pragma_table_xinfo says about a column. hidden is non-zero for a generated column. */
export interface Column {
  readonly name: string
  readonly type: string
  readonly default: string
  readonly notNull: boolean
  readonly primaryKey: number
  readonly hidden: number
}

/** What pragma_index_list and pragma_index_info say about an index. */
export interface Index {
  readonly name: string
  readonly origin: string
  readonly unique: boolean
  readonly partial: boolean
  readonly columns: ReadonlyArray<string>
}

/** One row of pragma_foreign_key_list. */
export interface ForeignKey {
  readonly table: string
  readonly from: string
  readonly to: string
  readonly onUpdate: string
  readonly onDelete: string
}

/** One table's shape. */
export interface Table {
  readonly columns: ReadonlyArray<Column>
  readonly indexes: ReadonlyArray<Index>
  readonly foreignKeys: ReadonlyArray<ForeignKey>
}

/** A table's or an index's statement as SQLite keeps it, with whitespace collapsed. */
export interface Definition {
  readonly type: string
  readonly name: string
  readonly table: string
  readonly sql: string
}

/** A database's tables, and the other objects it holds. */
export interface Shape {
  readonly tables: Map<string, Table>
  /** By "type name". They hold what no pragma says: a CHECK, a COLLATE, an index's order or condition. */
  readonly definitions: Map<string, Definition>
  /** Refused outright. This build creates neither. */
  readonly triggers: Array<string>
  readonly views: Array<string>
}

/**
 * Runs together only the whitespace SQLite's tokenizer skips. SQLite reads other spaces, such as a
 * non-breaking one, as part of a word, so collapsing those too could make two different definitions
 * look the same.
 */
export const collapse = (sql: string): string =>
  sql
    .split(/[ \t\n\f\r]+/)
    .filter((s) => s !== "")
    .join(" ")

const readTable = Effect.fn("store.readTable")(function* (sql: Sql, name: string) {
  const cols = yield* sql<{
    name: string
    type: string
    notnull: number
    dflt: string
    pk: number
    hidden: number
  }>`SELECT name, type, "notnull", COALESCE(dflt_value, '') AS dflt, pk, hidden FROM pragma_table_xinfo(${name}) ORDER BY cid`
  const columns: Array<Column> = cols.map((c) => ({
    name: String(c.name),
    type: String(c.type).toUpperCase(),
    default: String(c.dflt),
    notNull: Number(c.notnull) !== 0,
    primaryKey: Number(c.pk),
    hidden: Number(c.hidden)
  }))
  const list = yield* sql<{
    name: string
    unique: number
    origin: string
    partial: number
  }>`SELECT name, "unique", origin, partial FROM pragma_index_list(${name})`
  const indexes: Array<Index> = []
  for (const i of list) {
    const info = yield* sql<{
      name: string
    }>`SELECT COALESCE(name, '') AS name FROM pragma_index_info(${i.name}) ORDER BY seqno`
    indexes.push({
      name: String(i.name),
      unique: Number(i.unique) !== 0,
      origin: String(i.origin),
      partial: Number(i.partial) !== 0,
      columns: info.map((c) => String(c.name))
    })
  }
  const fks = yield* sql<{
    table: string
    from: string
    to: string
    on_update: string
    on_delete: string
  }>`SELECT "table", "from", COALESCE("to", '') AS "to", on_update, on_delete FROM pragma_foreign_key_list(${name})`
  const foreignKeys: Array<ForeignKey> = fks.map((f) => ({
    table: String(f.table),
    from: String(f.from),
    to: String(f.to),
    onUpdate: String(f.on_update),
    onDelete: String(f.on_delete)
  }))
  return { columns, indexes, foreignKeys } satisfies Table
})

/** ReadShape: a database's shape. It runs no SQL the database supplies. */
export const readShape = Effect.fn("store.readShape")(function* (sql: Sql) {
  const rows = yield* sql<{
    type: string
    name: string
    tbl_name: string
    sql: string
  }>`SELECT type, name, tbl_name, COALESCE(sql, '') AS sql FROM sqlite_master`
  const shape: Shape = { tables: new Map(), definitions: new Map(), triggers: [], views: [] }
  const tables: Array<string> = []
  for (const r of rows) {
    // An index SQLite makes for a constraint has no statement of its own: its table's says it.
    if ((r.type === "table" || r.type === "index") && r.sql !== "") {
      shape.definitions.set(`${r.type} ${r.name}`, {
        type: r.type,
        name: r.name,
        table: r.tbl_name,
        sql: collapse(r.sql)
      })
    }
    if (r.type === "table") tables.push(r.name)
    else if (r.type === "trigger") shape.triggers.push(r.name)
    else if (r.type === "view") shape.views.push(r.name)
  }
  for (const name of tables) {
    const t = yield* readTable(sql, name).pipe(
      Effect.mapError(
        (cause) =>
          new StoreError({ message: `table ${name}: ${cause instanceof Error ? cause.message : String(cause)}`, cause })
      )
    )
    shape.tables.set(name, t)
  }
  return shape
})

/**
 * CreateSchemaAt: makes what this build creates at a migration level, on an empty database, and
 * records that level in the migration journal.
 */
export const createSchemaAt = Effect.fn("store.createSchemaAt")(function* (sql: Sql, level: number) {
  const migrations = loadMigrations()
  const upTo = Math.min(level, migrations.length)
  yield* sql.unsafe(DRIZZLE_TABLE)
  for (const m of migrations.slice(0, upTo)) {
    for (const stmt of statements(m.sql)) {
      yield* sql.unsafe(stmt).pipe(
        Effect.mapError(
          (cause) =>
            new StoreError({
              message: `migration ${m.tag}: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause
            })
        )
      )
    }
    yield* sql`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (${m.hash}, ${m.createdAt})`
  }
  for (const stmt of LOCAL_SCHEMA) yield* sql.unsafe(stmt)
})

/** ExpectedShape: what this build creates at a migration level, Go tables included. */
export const expectedShape = (level: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(":memory:")),
        (db) => Effect.sync(() => db.close())
      )
      const sql = yield* makeClient(db, false)
      yield* createSchemaAt(sql, level)
      return yield* readShape(sql)
    })
  )

const GO_TABLE = /CREATE TABLE IF NOT EXISTS ([a-z_]+)/

/** GoTables: the tables this build adds on open, rather than through a migration. */
export const goTables = (): ReadonlyArray<string> =>
  LOCAL_SCHEMA.flatMap((stmt) => {
    const m = GO_TABLE.exec(stmt)
    return m?.[1] === undefined ? [] : [m[1]]
  })

/**
 * Whether this build adds a table on open. Those are added without raising a version, so an older
 * database at the same level can lack them, and opening it creates them.
 */
const goTable = (name: string): boolean => name === DRIZZLE_TABLE_NAME || goTables().includes(name)

const sameColumn = (a: Column, b: Column) =>
  a.name === b.name &&
  a.type === b.type &&
  a.default === b.default &&
  a.notNull === b.notNull &&
  a.primaryKey === b.primaryKey &&
  a.hidden === b.hidden

const sameKey = (a: ForeignKey, b: ForeignKey) =>
  a.table === b.table && a.from === b.from && a.to === b.to && a.onUpdate === b.onUpdate && a.onDelete === b.onDelete

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((x, i) => x === b[i])

const tableUnexpected = (table: string, t: Table, want: Table): Array<string> => {
  const out: Array<string> = []
  for (const c of t.columns) {
    const w = want.columns.find((x) => x.name === c.name)
    if (w === undefined) out.push(`a column this version does not make: ${table}.${c.name}`)
    else if (!sameColumn(w, c)) out.push(`a column defined differently: ${table}.${c.name}`)
  }
  for (const x of t.indexes) {
    // An automatic index's name depends on its table's history, so only its meaning is compared.
    // One someone created is compared by name too.
    const found = want.indexes.some(
      (w) =>
        !((x.origin === "c" && w.name !== x.name) || w.origin !== x.origin) &&
        w.unique === x.unique &&
        w.partial === x.partial &&
        sameList(w.columns, x.columns)
    )
    if (!found) out.push(`an index this version does not make: ${table}.${x.name}`)
  }
  for (const f of t.foreignKeys) {
    if (!want.foreignKeys.some((w) => sameKey(w, f)))
      out.push(`a foreign key this version does not make: ${table}.${f.from}`)
  }
  // Missing counts too: a table rebuilt without its foreign key can hold rows nothing would catch.
  for (const f of want.foreignKeys) {
    if (!t.foreignKeys.some((h) => sameKey(h, f)))
      out.push(`a foreign key this version needs is missing: ${table}.${f.from}`)
  }
  return out
}

/** Go's sort.Strings order: by UTF-8 bytes, which for these names is by UTF-16 code unit. */
const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Unexpected: how s differs from expected: a trigger or view, a table this build does not make, a
 * column or index it does not, or one that differs. A Go table may be missing, since opening the
 * database creates it. A table or column a migration makes may not.
 */
export const unexpected = (s: Shape, expected: Shape): Array<string> => {
  const out: Array<string> = []
  for (const [name, want] of expected.tables) {
    const t = s.tables.get(name)
    if (t === undefined) {
      if (!goTable(name)) out.push(`a table this version needs is missing: ${name}`)
      continue
    }
    if (goTable(name)) continue
    for (const c of want.columns) {
      if (!t.columns.some((have) => have.name === c.name))
        out.push(`a column this version needs is missing: ${name}.${c.name}`)
    }
  }
  for (const name of s.triggers) out.push(`a trigger: ${name}`)
  for (const name of s.views) out.push(`a view: ${name}`)
  // A table or index is made by the same statements wherever it was made, so its definition is the
  // same, apart from whitespace. Go's own tables have only ever been added to, never changed.
  for (const [key, want] of expected.definitions) {
    // TypeScript's migrator made this one, and other versions of it may have written it differently.
    if (want.table === DRIZZLE_TABLE_NAME) continue
    const have = s.definitions.get(key)
    const tableHere = s.tables.has(want.table)
    if (have === undefined && want.type === "index" && tableHere) {
      out.push(`an index this version needs is missing: ${want.name}`)
    } else if (have === undefined || have.sql === want.sql) {
      // A missing table is said above, and a missing Go table is allowed.
    } else if (want.type === "table") {
      out.push(`a table defined differently: ${want.name}`)
    } else {
      out.push(`an index defined differently: ${want.name}`)
    }
  }
  for (const [name, t] of s.tables) {
    if (name.startsWith("sqlite_")) continue // SQLite's own, such as sqlite_sequence
    const want = expected.tables.get(name)
    if (want === undefined) {
      out.push(`a table this version does not make: ${name}`)
      continue
    }
    out.push(...tableUnexpected(name, t, want))
  }
  return out.sort(byBytes)
}

/** How many migrations this build knows. */
export const migrationCount = (): number => loadMigrations().length
