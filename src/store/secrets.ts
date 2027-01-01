// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The columns that hold secrets: how each is written, and how a database made before they were encrypted is converted. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { type Context, isSealed } from "../secrets/envelope.ts"
import type { Vault } from "../secrets/vault.ts"
import { now, setting, WEB_SEARCH_KEY, WEB_SEARCH_SECRET_KEY } from "./settings.ts"
import { transaction } from "./transactions.ts"

type Sql = SqlClient.SqlClient

/** A database, and what encrypts the secrets in it. A {@link Store} is one. */
export interface SecretDatabase {
  readonly sql: Sql
  readonly secrets: Vault
  /** Why its secrets couldn't be encrypted when it was opened, or "". */
  readonly unprotected?: string
}

export const HF_TOKEN: Context = ["config", "hf_token"]
export const OTEL_HEADERS: Context = ["config", "otel_headers"]
/** A tool server's secret belongs to the site it is sent to as well, so that another address in its row doesn't get it. */
export const toolSecret = (owner: string, id: string, address: string): Context => [
  ...["tool_servers", "secret", owner, id],
  URL.parse(address)?.origin ?? address
]

/** A search service's key belongs to the whole address it is sent to, so that another one doesn't get it. */
export const searchKey = (address: string): Context => ["settings", WEB_SEARCH_SECRET_KEY, address]

/** A stored secret and where it is. */
export interface SecretColumn {
  readonly table: "config" | "tool_servers" | "settings"
  readonly column: "hf_token" | "otel_headers" | "secret" | "value"
  /** The row's id, or its key in `settings`. */
  readonly id: string
  readonly context: Context
  readonly value: string
}

const hasTable = (sql: Sql, name: string) =>
  Effect.map(sql`SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ${name}`, (rows) => rows.length > 0)

/** Every secret in a database, whichever version made it. */
export const secretColumns = Effect.fnUntraced(function* (sql: Sql) {
  const found: Array<SecretColumn> = []
  const config = yield* sql<{ id: string; hf_token: string; otel_headers: string }>`
    SELECT id, hf_token, otel_headers FROM config`
  for (const row of config) {
    found.push({ table: "config", column: "hf_token", id: row.id, context: HF_TOKEN, value: row.hf_token })
    found.push({ table: "config", column: "otel_headers", id: row.id, context: OTEL_HEADERS, value: row.otel_headers })
  }
  if (yield* hasTable(sql, "tool_servers")) {
    const servers = yield* sql<{ id: string; owner: string; address: string; secret: string }>`
      SELECT id, owner, address, secret FROM tool_servers ORDER BY id`
    for (const { id, owner, address, secret } of servers)
      found.push({
        table: "tool_servers",
        column: "secret",
        id,
        context: toolSecret(owner, id, address),
        value: secret
      })
  }
  const search = yield* setting(sql, WEB_SEARCH_SECRET_KEY)
  if (search !== undefined)
    found.push({
      table: "settings",
      column: "value",
      id: WEB_SEARCH_SECRET_KEY,
      context: searchKey((yield* setting(sql, WEB_SEARCH_KEY)) ?? ""),
      value: search
    })
  return found.filter((s) => typeof s.value === "string" && s.value !== "")
})

export const setSecretColumn = (sql: Sql, { table, column, id }: SecretColumn, value: string) =>
  sql`UPDATE ${sql(table)} SET ${sql(column)} = ${value} WHERE ${sql(table === "settings" ? "key" : "id")} = ${id}`.pipe(
    Effect.asVoid
  )

/**
 * Encrypts the secrets a database still holds as text, then rewrites its file, whose free pages and -wal would
 * keep the old text. The rewrite is recorded once it is done, so whatever interrupts this, the next open goes on
 * from there. Without a key the secrets stay as they were.
 */
export const protectSecrets = Effect.fnUntraced(function* ({ sql, secrets }: SecretDatabase) {
  if ((yield* secretColumns(sql)).some((s) => !isSealed(s.value))) {
    yield* secrets.ready
    yield* transaction(
      sql,
      Effect.gen(function* () {
        yield* sql`DELETE FROM secret_storage`
        for (const s of yield* secretColumns(sql))
          if (!isSealed(s.value)) yield* setSecretColumn(sql, s, yield* secrets.seal(s.value, s.context))
      })
    )
  }
})

/** Whether its secrets are encrypted, and its file may still hold what they were before. */
export const oldTextLeft = Effect.fnUntraced(function* (sql: Sql) {
  const values = (yield* secretColumns(sql)).map((s) => s.value)
  return values.length > 0 && values.every(isSealed) && (yield* hasTable(sql, "secret_storage"))
    ? !(yield* rewritten(sql))
    : false
})

/** Whether the database's file holds nothing from before its secrets were encrypted. */
const rewritten = (sql: Sql) => Effect.map(sql`SELECT id FROM secret_storage`, (rows) => rows.length > 0)

/** The rewrite can wait for the next open, so it doesn't hold this one up for long. */
const REWRITE_WAIT_MS = 500

/** Rewrites the file, unless it was, or still has to hold a secret as text. */
export const rewriteFile = Effect.fnUntraced(function* (sql: Sql, fresh: boolean) {
  if (yield* rewritten(sql)) return
  if (!fresh) {
    if ((yield* secretColumns(sql)).some((s) => !isSealed(s.value))) return
    const [wait] = yield* sql<{ timeout: number }>`PRAGMA busy_timeout`
    const result = yield* Effect.gen(function* () {
      yield* sql.unsafe(`PRAGMA busy_timeout = ${REWRITE_WAIT_MS}`)
      yield* sql`VACUUM`
      return yield* sql<{ busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`
    }).pipe(Effect.ensuring(Effect.ignore(sql.unsafe(`PRAGMA busy_timeout = ${wait?.timeout ?? 0}`))))
    // Another connection still reads the old pages, so they are still in the -wal.
    if (result[0]?.busy !== 0) return
  }
  yield* sql`INSERT INTO secret_storage (id, rewritten_at) VALUES (1, ${now()}) ON CONFLICT (id) DO NOTHING`
})
