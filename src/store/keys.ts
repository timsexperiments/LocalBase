// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `api_keys` rows. The raw key (`lb_` + 32 base64url characters) is never stored, only its sha256. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { parseRFC3339 } from "../shared/time.ts"
import { errorText } from "../shared/errors.ts"
import { KeyNotFoundError, StoreError } from "./errors.ts"
import { now } from "./settings.ts"
import { dropOrphans } from "./tools.ts"
import { transaction } from "./transactions.ts"
import { COMPUTER, type KeyMaker, recordKeyMaker } from "./keyMakers.ts"
import { KEY_LOOKUP, KEY_ROW_COLUMNS } from "./keyQuery.ts"

type Sql = SqlClient.SqlClient

/** An `api_keys` row. */
export interface APIKey {
  id: string
  name: string
  prefix: string
  keyHash: string
  scopes: Array<string>
  createdAt: string
  lastRotatedAt: string
  expiresAt: string | undefined
  revokedAt: string | undefined
}

export const hashKey = (raw: string): string => createHash("sha256").update(raw).digest("hex")

/** Whether k is usable at nowMs: not revoked, and not past an expiry that parses as RFC 3339. */
export const keyActive = (k: APIKey, nowMs: number = Date.now()): boolean => {
  if (k.revokedAt !== undefined) return false
  if (k.expiresAt === undefined) return true
  const t = parseRFC3339(k.expiresAt)
  return t !== undefined && t > nowMs
}

export const uuid = (): string => randomUUID()

/** `lb_` + base64url(24 random bytes); the prefix is the first eight characters after `lb_`. */
export const newRawKey = (): { readonly raw: string; readonly prefix: string } => {
  const body = randomBytes(24).toString("base64url")
  return { raw: "lb_" + body, prefix: body.slice(0, 8) }
}

interface KeyRow {
  readonly id: string
  readonly name: string
  readonly prefix: string
  readonly key_hash: string
  readonly scopes: string
  readonly created_at: string
  readonly last_rotated_at: string
  readonly expires_at: string | null
  readonly revoked_at: string | null
}

/** One row of KEY_ROW_COLUMNS; a row whose scopes aren't a JSON list fails, naming the key. */
const scanAPIKey = (r: KeyRow): Effect.Effect<APIKey, StoreError> =>
  Effect.try({
    try: () => {
      const scopes: unknown = JSON.parse(r.scopes)
      if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === "string")) {
        throw new Error("not a list of strings")
      }
      return {
        id: r.id,
        name: r.name,
        prefix: r.prefix,
        keyHash: r.key_hash,
        scopes,
        createdAt: r.created_at,
        lastRotatedAt: r.last_rotated_at,
        expiresAt: r.expires_at ?? undefined,
        revokedAt: r.revoked_at ?? undefined
      }
    },
    catch: (cause) => new StoreError({ message: `api key ${r.id}: invalid scopes: ${errorText(cause)}`, cause })
  })

/** Every key, oldest first. */
export const listAPIKeys = Effect.fnUntraced(function* (sql: Sql) {
  const rows = yield* sql.unsafe<KeyRow>(`SELECT ${KEY_ROW_COLUMNS} FROM api_keys ORDER BY created_at, id`)
  const out: Array<APIKey> = []
  for (const r of rows) out.push(yield* scanAPIKey(r))
  return out
})

/**
 * The active key whose hash matches, or undefined. It reads that key's own rows, so another row that
 * can't be read doesn't stop it working. The raw key is random, so finding it by its hash tells a
 * caller nothing a guess could use.
 */
export const resolveAPIKey = Effect.fnUntraced(function* (sql: Sql, presented: string) {
  if (presented === "") return undefined
  const rows = yield* sql.unsafe<KeyRow>(KEY_LOOKUP, [hashKey(presented)])
  const t = Date.now()
  for (const r of rows) {
    const k = yield* scanAPIKey(r)
    if (keyActive(k, t)) return k
  }
  return undefined
})

const DAY_MS = 24 * 60 * 60 * 1000

/** Inserts a key expiring in expiresDays (0 = never). The raw secret is returned once. */
export const createAPIKey = Effect.fnUntraced(function* (
  sql: Sql,
  name: string,
  scopes: ReadonlyArray<string>,
  expiresDays = 0,
  maker: KeyMaker = COMPUTER
) {
  if (name.trim() === "") return yield* new StoreError({ message: "API key name must not be empty" })
  if (expiresDays < 0) {
    return yield* new StoreError({ message: "API key expiry must be a positive whole number of days." })
  }
  const { raw, prefix } = newRawKey()
  const created = now()
  const k: APIKey = {
    id: "key_" + uuid(),
    name,
    prefix,
    keyHash: hashKey(raw),
    scopes: [...scopes],
    createdAt: created,
    lastRotatedAt: created,
    expiresAt: expiresDays > 0 ? new Date(Date.now() + expiresDays * DAY_MS).toISOString() : undefined,
    revokedAt: undefined
  }
  const insert = sql`INSERT INTO api_keys (id, name, prefix, key_hash, scopes, created_at, last_rotated_at, expires_at, revoked_at)
		VALUES (${k.id}, ${k.name}, ${k.prefix}, ${k.keyHash}, ${JSON.stringify(scopes)}, ${k.createdAt}, ${k.lastRotatedAt}, ${k.expiresAt ?? null}, NULL)`
  yield* transaction(sql, Effect.andThen(insert, recordKeyMaker(sql, k.id, "made", maker)))
  return { key: k, raw }
})

/** A key by id, or KeyNotFoundError. */
export const apiKeyById = Effect.fnUntraced(function* (sql: Sql, id: string) {
  const keys = yield* listAPIKeys(sql)
  const k = keys.find((x) => x.id === id)
  if (k === undefined) return yield* new KeyNotFoundError({ id })
  return k
})

/** Ends a key for good, and drops the tool servers that were added with it. */
export const revokeAPIKey = (sql: Sql, id: string) =>
  transaction(
    sql,
    Effect.gen(function* () {
      const k = yield* apiKeyById(sql, id)
      const t = now()
      yield* sql`UPDATE api_keys SET revoked_at = ${t} WHERE id = ${id}`
      yield* dropOrphans(sql)
      k.revokedAt = t
      return k
    })
  )

/** Replaces the secret: the record and the new raw key. */
export const rotateAPIKey = Effect.fnUntraced(function* (sql: Sql, id: string, maker: KeyMaker = COMPUTER) {
  const k = yield* apiKeyById(sql, id)
  const { raw, prefix } = newRawKey()
  k.prefix = prefix
  k.keyHash = hashKey(raw)
  k.lastRotatedAt = now()
  const update = sql`UPDATE api_keys SET prefix = ${k.prefix}, key_hash = ${k.keyHash}, last_rotated_at = ${k.lastRotatedAt} WHERE id = ${id}`
  yield* transaction(sql, Effect.andThen(update, recordKeyMaker(sql, id, "rotated", maker)))
  return { key: k, raw }
})

/** Replaces a key's scopes (already canonical). */
export const setAPIKeyScopes = Effect.fnUntraced(function* (sql: Sql, id: string, scopes: ReadonlyArray<string>) {
  const k = yield* apiKeyById(sql, id)
  yield* sql`UPDATE api_keys SET scopes = ${JSON.stringify(scopes)} WHERE id = ${id}`
  k.scopes = [...scopes]
  return k
})

/** Removes a key outright (keys the CLI minted for itself), and the tool servers that were added with it. */
export const deleteAPIKey = (sql: Sql, id: string) =>
  transaction(sql, sql`DELETE FROM api_keys WHERE id = ${id}`.pipe(Effect.andThen(dropOrphans(sql))))
