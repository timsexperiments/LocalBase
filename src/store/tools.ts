// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * People's own tool servers, and what each offers. Every read and write names the owner, so nobody
 * reaches another person's.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { sealChanged } from "../secrets/vault.ts"
import { type SecretDatabase, toolSecret } from "./secrets.ts"
import { now } from "./settings.ts"
import { transaction } from "./transactions.ts"

type Sql = SqlClient.SqlClient

/** A `tools` row. */
export interface StoredTool {
  readonly name: string
  /** What the server says of it, as JSON. */
  readonly definition: string
  readonly digest: string
  readonly on: boolean
  /** The digest its owner last agreed to, or "" for a tool they haven't looked at. */
  readonly seen: string
  /** The digest that runs without asking, or "". */
  readonly allowed: string
}

/** What a person sets of a `tool_servers` row. */
export interface ServerFields {
  readonly name: string
  readonly address: string
  readonly ownNetwork: boolean
  readonly header: string
  /** Still encrypted when its key isn't here. */
  readonly secret: string
}

/** Whose a server is, and who they signed in as: "" for a key, or when the provider vouches for no address. */
export interface Owner {
  readonly id: string
  readonly issuer: string
  readonly subject: string
  /** In lower case. */
  readonly email: string
}

/** A `tool_servers` row with its tools. */
export interface StoredServer extends ServerFields {
  readonly id: string
  readonly email: string
  readonly leftOut: number
  readonly checkedAt: string
  readonly tools: ReadonlyArray<StoredTool>
}

/** What a server offered when it was last asked. */
export interface Offered {
  readonly tools: ReadonlyArray<Pick<StoredTool, "name" | "definition" | "digest">>
  readonly leftOut: number
}

interface ServerRow {
  id: string
  email: string
  name: string
  address: string
  own_network: number
  header: string
  secret: string
  left_out: number
  checked_at: string
}
interface ToolRow {
  server_id: string
  name: string
  definition: string
  digest: string
  is_on: number
  seen: string
  allowed: string
}

/** A person's tool servers in the order they were added, or the one with an id. */
export const toolServers = Effect.fnUntraced(function* ({ sql, secrets }: SecretDatabase, owner: string, id?: string) {
  const mine = id === undefined ? sql`owner = ${owner}` : sql`owner = ${owner} AND id = ${id}`
  const servers = yield* sql<ServerRow>`SELECT * FROM tool_servers WHERE ${mine} ORDER BY created_at, id`
  const tools = yield* sql<ToolRow>`SELECT * FROM tools
    WHERE server_id IN (SELECT id FROM tool_servers WHERE ${mine}) ORDER BY position`
  const opened = yield* Effect.forEach(servers, (s) => secrets.open(s.secret, toolSecret(owner, s.id, s.address)))
  return servers.map((s, i): StoredServer => ({
    id: s.id,
    email: s.email,
    name: s.name,
    address: s.address,
    ownNetwork: s.own_network === 1,
    header: s.header,
    secret: opened[i]!,
    leftOut: s.left_out,
    checkedAt: s.checked_at,
    tools: tools
      .filter((t) => t.server_id === s.id)
      .map((t) => ({
        name: t.name,
        definition: t.definition,
        digest: t.digest,
        on: t.is_on === 1,
        seen: t.seen,
        allowed: t.allowed
      }))
  }))
})

export const hasToolServers = (sql: Sql, owner: string) =>
  Effect.map(sql`SELECT id FROM tool_servers WHERE owner = ${owner} LIMIT 1`, (rows) => rows.length > 0)

/** Keeps what a server offers. A tool that wasn't there before is off until its owner turns it on. */
const writeOffered = Effect.fnUntraced(function* (sql: Sql, id: string, offered: Offered, first: boolean) {
  yield* sql`UPDATE tool_servers SET left_out = ${offered.leftOut}, checked_at = ${now()} WHERE id = ${id}`
  const names = new Set(offered.tools.map((t) => t.name))
  const had = yield* sql<{ name: string }>`SELECT name FROM tools WHERE server_id = ${id}`
  for (const { name } of had)
    if (!names.has(name)) yield* sql`DELETE FROM tools WHERE server_id = ${id} AND name = ${name}`
  for (const [position, t] of offered.tools.entries()) {
    yield* sql`INSERT INTO tools (server_id, name, position, definition, digest, is_on, seen, allowed)
      VALUES (${id}, ${t.name}, ${position}, ${t.definition}, ${t.digest}, ${first ? 1 : 0}, ${first ? t.digest : ""}, '')
      ON CONFLICT (server_id, name) DO UPDATE SET
        position = excluded.position, definition = excluded.definition, digest = excluded.digest`
  }
})

/**
 * Drops the servers of keys that are gone or revoked, and of people who are removed. A person is who their
 * sign-in is linked to, and otherwise whose address they signed in with: the order a policy looks in, so this
 * reaches exactly those a removal keeps out. Without a policy, a removal keeps nobody out.
 */
export const dropOrphans = (sql: Sql) =>
  sql`DELETE FROM tool_servers WHERE
    (owner LIKE 'api-key:%' AND NOT EXISTS
      (SELECT 1 FROM api_keys k WHERE 'api-key:' || k.id = tool_servers.owner AND k.revoked_at IS NULL))
    OR EXISTS (SELECT 1 FROM auth_settings WHERE id = 'default') AND COALESCE(
      (SELECT u.status FROM auth_identities i JOIN auth_users u ON u.id = i.user_id
        WHERE i.issuer = tool_servers.issuer AND i.subject = tool_servers.subject),
      (SELECT u.status FROM auth_user_emails e JOIN auth_users u ON u.id = e.user_id
        WHERE e.email = tool_servers.email)) = 'removed'`.pipe(Effect.asVoid)

/** Keeps the address a person signs in with now. */
export const setOwnerEmail = (sql: Sql, { id, email }: Pick<Owner, "id" | "email">) =>
  sql`UPDATE tool_servers SET email = ${email} WHERE owner = ${id} AND email <> ${email}`.pipe(Effect.asVoid)

/** Adds a server. Nothing is kept for a key or a person who went while the server was asked. */
export const addToolServer = (
  { sql, secrets }: SecretDatabase,
  owner: Owner,
  id: string,
  f: ServerFields,
  offered: Offered
) =>
  transaction(
    sql,
    Effect.gen(function* () {
      const secret = yield* secrets.seal(f.secret, toolSecret(owner.id, id, f.address))
      yield* sql`INSERT INTO tool_servers
        (id, owner, issuer, subject, email, name, address, own_network, header, secret, left_out, checked_at, created_at)
        VALUES (${id}, ${owner.id}, ${owner.issuer}, ${owner.subject}, ${owner.email}, ${f.name}, ${f.address}, ${f.ownNetwork ? 1 : 0}, ${f.header}, ${secret}, 0, '', ${now()})`
      yield* writeOffered(sql, id, offered, true)
      yield* dropOrphans(sql)
    })
  )

/** Keeps what was refreshed, unless the server was changed or removed meanwhile. */
export const saveOffered = (sql: Sql, owner: string, s: StoredServer, offered: Offered) =>
  transaction(
    sql,
    Effect.gen(function* () {
      const same = yield* sql`SELECT id FROM tool_servers
        WHERE owner = ${owner} AND id = ${s.id} AND address = ${s.address} AND own_network = ${s.ownNetwork ? 1 : 0}`
      if (same.length > 0) yield* writeOffered(sql, s.id, offered, false)
    })
  )

/** Changes a server. At another address it is another server, so nothing there runs without asking. */
export const editToolServer = (
  { sql, secrets }: SecretDatabase,
  owner: string,
  id: string,
  f: ServerFields,
  offered: Offered | undefined
) =>
  transaction(
    sql,
    Effect.gen(function* () {
      const [before] = yield* sql<{ address: string; secret: string }>`
        SELECT address, secret FROM tool_servers WHERE owner = ${owner} AND id = ${id}`
      if (before === undefined) return
      const [was, is] = [before.address, f.address].map((address) => toolSecret(owner, id, address))
      const secret =
        was!.at(-1) === is!.at(-1)
          ? yield* sealChanged(secrets, f.secret, before.secret, is!)
          : yield* secrets.seal(f.secret, is!)
      yield* sql`UPDATE tools SET allowed = '' WHERE server_id IN
        (SELECT id FROM tool_servers WHERE owner = ${owner} AND id = ${id} AND address <> ${f.address})`
      const changed = yield* sql<{ id: string }>`UPDATE tool_servers SET name = ${f.name}, address = ${f.address},
        own_network = ${f.ownNetwork ? 1 : 0}, header = ${f.header}, secret = ${secret}
        WHERE owner = ${owner} AND id = ${id} RETURNING id`
      if (changed.length > 0 && offered !== undefined) yield* writeOffered(sql, id, offered, false)
    })
  )

export const removeToolServer = (sql: Sql, owner: string, id: string) =>
  sql`DELETE FROM tool_servers WHERE owner = ${owner} AND id = ${id}`.pipe(Effect.asVoid)

/** Keeps what a person chose for a tool, for exactly the definition they saw. */
export const setTool = (
  sql: Sql,
  id: string,
  name: string,
  digest: string,
  { on, always }: { readonly on?: boolean | undefined; readonly always?: boolean | undefined }
) =>
  sql`UPDATE tools SET seen = ${digest},
    is_on = ${on === undefined ? sql`is_on` : on ? 1 : 0},
    allowed = ${always === undefined ? sql`allowed` : always ? digest : ""}
    WHERE server_id = ${id} AND name = ${name} AND digest = ${digest}`.pipe(Effect.asVoid)
