// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Who made each API key and who last rotated it, so that a removed person's keys can be named. A key made by
 * an older version has no record.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"

type Sql = SqlClient.SqlClient

/** "computer" is anyone at the computer LocalBase runs on, "environment" the key in LOCALBASE_API_KEY. */
export interface KeyMaker {
  readonly kind: "person" | "api-key" | "computer" | "environment"
  /** The API key's id, for "api-key". */
  readonly keyId: string
  /** How a person signed in. */
  readonly issuer: string
  readonly subject: string
  readonly email: string
}

export const COMPUTER: KeyMaker = { kind: "computer", keyId: "", issuer: "", subject: "", email: "" }

type Act = "made" | "rotated"

export interface KeyMakers {
  readonly made?: KeyMaker
  readonly rotated?: KeyMaker
}

/** Only the last rotation is kept: whoever rotated a key before it no longer has its secret. */
export const recordKeyMaker = (sql: Sql, keyId: string, act: Act, m: KeyMaker) =>
  sql`INSERT INTO api_key_makers (key_id, act, kind, by_key, issuer, subject, email)
    VALUES (${keyId}, ${act}, ${m.kind}, ${m.keyId}, ${m.issuer}, ${m.subject}, ${m.email})
    ON CONFLICT (key_id, act) DO UPDATE SET kind = excluded.kind, by_key = excluded.by_key, issuer = excluded.issuer,
      subject = excluded.subject, email = excluded.email`.pipe(Effect.asVoid)

/** The makers of every key, by key id. None in a database from before they were kept. */
export const keyMakers = Effect.fnUntraced(function* (sql: Sql) {
  const out = new Map<string, KeyMakers>()
  const table = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'api_key_makers'`
  if (table.length === 0) return out
  const rows = yield* sql<{ key_id: string; act: Act } & KeyMaker>`
    SELECT key_id, act, kind, by_key AS keyId, issuer, subject, email FROM api_key_makers`
  for (const { key_id, act, ...maker } of rows) out.set(key_id, { ...out.get(key_id), [act]: maker })
  return out
})

/**
 * The ids of the keys a person may have the secret of: those they made or rotated, and those made or rotated
 * with one of them. Theirs is what an account linked to them did, or one with their address that is nobody else's.
 */
export const keyIdsOf = Effect.fnUntraced(function* (sql: Sql, user: { readonly id: string; readonly email: string }) {
  const rows = yield* sql<{ id: string }>`WITH RECURSIVE theirs(id) AS (
      SELECT m.key_id FROM api_key_makers m WHERE m.kind = 'person' AND (m.subject = ${user.id}
        OR EXISTS (SELECT 1 FROM auth_identities i
          WHERE i.issuer = m.issuer AND i.subject = m.subject AND i.user_id = ${user.id})
        OR LOWER(m.email) = ${user.email} AND NOT EXISTS (SELECT 1 FROM auth_identities i
          JOIN auth_users u ON u.id = i.user_id
          WHERE i.issuer = m.issuer AND i.subject = m.subject AND i.user_id <> ${user.id} AND u.status <> 'removed'))
      UNION SELECT m.key_id FROM api_key_makers m JOIN theirs t ON m.kind = 'api-key' AND m.by_key = t.id
    ) SELECT id FROM theirs`
  return new Set(rows.map((r) => r.id))
})
