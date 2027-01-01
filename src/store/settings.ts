// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The `settings` table: one row per key. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"

type Sql = SqlClient.SqlClient

/** The current time as timestamps are stored: ISO 8601, UTC. */
export const now = (): string => new Date().toISOString()

/** Connection caps a service-managed gateway reads at start. */
export const MAX_CONNECTIONS_KEY = "gateway.max-connections"
export const MAX_CONNECTIONS_PER_IP_KEY = "gateway.max-connections-per-ip"

/**
 * The opt-ins for imports. Only the CLI on the host sets them, never an API route. Allowing a LAN
 * mirror does not allow reading this machine's files.
 */
export const PRIVATE_IMPORTS_KEY = "imports.allow-private"
export const LOCAL_PATH_IMPORTS_KEY = "imports.allow-local-paths"

/** What one import may cost, when this root sets its own limits. */
export const IMPORT_DEADLINE_KEY = "imports.deadline-hours"
export const IMPORT_MAX_UNKNOWN_KEY = "imports.max-unknown-gib"

/** The address of the service that Chat searches the web through. Unset or empty: no web search. */
export const WEB_SEARCH_KEY = "web-search.address"
/** How a service other than SearXNG is asked and answers, as JSON (websearch/other.ts). Unset or empty: it is a SearXNG. */
export const WEB_SEARCH_OTHER_KEY = "web-search.other"
/** The key such a service wants, encrypted. */
export const WEB_SEARCH_SECRET_KEY = "web-search.key"
/** The day of the last counted search, and how many there were on it. Never in a backup. */
export const WEB_SEARCH_COUNT_KEY = "web-search.count"
/** Set once the roles that may do everything else were let search, so that it happens once. */
export const WEB_SEARCH_ROLES_KEY = "web-search.roles"

/** Which permissions each role has had a say on, by role id (auth/roleAge.ts). An older version ignores it. */
export const ROLES_KNOWN_KEY = "access.roles-known"

export interface SettingValue {
  readonly key: string
  readonly value: string
}

/** A setting's value, or undefined when it is unset. */
export const setting = (sql: Sql, key: string) =>
  Effect.map(sql<{ value: string }>`SELECT value FROM settings WHERE key = ${key}`, (rows) => rows[0]?.value)

export const setSetting = (sql: Sql, key: string, value: string) =>
  sql`INSERT INTO settings (key, value, updated_at) VALUES (${key}, ${value}, ${now()})
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`.pipe(Effect.asVoid)

export const deleteSetting = (sql: Sql, key: string) => sql`DELETE FROM settings WHERE key = ${key}`.pipe(Effect.asVoid)

/** A positive whole-number setting; anything else, or a failed read, is unset. */
export const settingInt = (sql: Sql, key: string): Effect.Effect<number | undefined> =>
  setting(sql, key).pipe(
    Effect.map((v) => {
      if (v === undefined || !/^\+?\d+$/.test(v)) return undefined
      const n = Number(v)
      return Number.isSafeInteger(n) && n > 0 ? n : undefined
    }),
    Effect.orElseSucceed(() => undefined)
  )

const settingOn = (sql: Sql, key: string): Effect.Effect<boolean> =>
  setting(sql, key).pipe(
    Effect.map((v) => v === "on"),
    Effect.orElseSucceed(() => false)
  )

/** The opt-in to sources at private addresses. An unreadable setting means no. */
export const privateImportsAllowed = (sql: Sql) => settingOn(sql, PRIVATE_IMPORTS_KEY)

/** The opt-in to local paths through the API and pages. An unreadable setting means no. */
export const localPathImportsAllowed = (sql: Sql) => settingOn(sql, LOCAL_PATH_IMPORTS_KEY)
