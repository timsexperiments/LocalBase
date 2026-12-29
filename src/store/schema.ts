// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The database schema and its migrations. To change the schema, append a migration to MIGRATIONS;
 * never edit one that has shipped. `schema_version` records how many a database has had.
 */
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import * as fs from "node:fs"
import { StoreError } from "./errors.ts"
import { sqliteMessage } from "./sqlite.ts"

type Sql = SqlClient.SqlClient

const INITIAL: ReadonlyArray<string> = [
  `CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)`,

  `CREATE TABLE config (
    id TEXT PRIMARY KEY NOT NULL,
    root TEXT NOT NULL,
    gateway_host TEXT NOT NULL DEFAULT '127.0.0.1',
    gateway_port INTEGER NOT NULL DEFAULT 2273,
    llm_host TEXT NOT NULL,
    llm_port INTEGER NOT NULL,
    ctx_size INTEGER NOT NULL,
    ctx_mode TEXT NOT NULL DEFAULT 'auto',
    stt_host TEXT NOT NULL,
    stt_port INTEGER NOT NULL,
    selected_llm_models TEXT NOT NULL,
    selected_stt_models TEXT NOT NULL,
    selected_tts_models TEXT NOT NULL,
    selected_image_models TEXT NOT NULL,
    selected_video_models TEXT NOT NULL DEFAULT '[]',
    active_llm_model TEXT NOT NULL,
    active_stt_model TEXT NOT NULL,
    active_tts_model TEXT NOT NULL,
    active_image_model TEXT NOT NULL,
    active_video_model TEXT NOT NULL DEFAULT '',
    allow_experimental INTEGER NOT NULL DEFAULT 0,
    hf_token TEXT NOT NULL,
    install_missing_models INTEGER NOT NULL DEFAULT 0,
    parallel TEXT NOT NULL DEFAULT 'auto',
    otel_endpoint TEXT NOT NULL DEFAULT '',
    otel_headers TEXT NOT NULL DEFAULT '',
    otel_sample_ratio INTEGER NOT NULL DEFAULT 100,
    memory_system_reserve_percent REAL NOT NULL,
    memory_system_reserve_minimum_gb REAL NOT NULL,
    memory_accelerator_reserve_percent REAL NOT NULL,
    memory_accelerator_reserve_minimum_gb REAL NOT NULL
  )`,
  // The settings a restart has yet to apply.
  `CREATE TABLE config_activation (id TEXT PRIMARY KEY NOT NULL, pending_static_config TEXT NOT NULL)`,
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`,

  `CREATE TABLE api_keys (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    scopes TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    last_rotated_at TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT
  )`,

  `CREATE TABLE auth_users (
    id TEXT PRIMARY KEY NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE auth_user_emails (
    user_id TEXT PRIMARY KEY NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    email TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX auth_user_emails_email_unique ON auth_user_emails (email)`,
  `CREATE TABLE auth_identities (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    verified_email TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX auth_identities_issuer_subject_unique ON auth_identities (issuer, subject)`,

  `CREATE TABLE auth_roles (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX auth_roles_name_unique ON auth_roles (name)`,
  `CREATE TABLE auth_role_permissions (
    role_id TEXT NOT NULL REFERENCES auth_roles(id) ON DELETE CASCADE,
    permission TEXT NOT NULL,
    PRIMARY KEY (role_id, permission)
  )`,
  `CREATE TABLE auth_user_roles (
    user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    role_id TEXT NOT NULL REFERENCES auth_roles(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, role_id)
  )`,
  `CREATE TABLE auth_settings (
    id TEXT PRIMARY KEY NOT NULL,
    default_role_id TEXT REFERENCES auth_roles(id) ON DELETE SET NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE auth_email_role_bindings (
    id TEXT PRIMARY KEY NOT NULL,
    role_id TEXT NOT NULL REFERENCES auth_roles(id) ON DELETE CASCADE,
    email TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX auth_email_role_bindings_unique ON auth_email_role_bindings (role_id, email)`,
  `CREATE TABLE auth_domain_role_bindings (
    id TEXT PRIMARY KEY NOT NULL,
    role_id TEXT NOT NULL REFERENCES auth_roles(id) ON DELETE CASCADE,
    domain TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX auth_domain_role_bindings_unique ON auth_domain_role_bindings (role_id, domain)`,
  `CREATE TABLE auth_subject_role_bindings (
    id TEXT PRIMARY KEY NOT NULL,
    role_id TEXT NOT NULL REFERENCES auth_roles(id) ON DELETE CASCADE,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX auth_subject_role_bindings_unique ON auth_subject_role_bindings (role_id, issuer, subject)`,
  // Which sign-in provider vouches for an email or domain binding; value is the address or domain.
  `CREATE TABLE binding_issuers (
    kind TEXT NOT NULL,
    role_id TEXT NOT NULL,
    value TEXT NOT NULL,
    issuer TEXT NOT NULL,
    PRIMARY KEY (kind, role_id, value, issuer)
  )`,
  `CREATE TABLE invitation_issuers (user_id TEXT PRIMARY KEY, issuer TEXT NOT NULL)`,

  `CREATE TABLE auth_magic_link_tokens (
    user_id TEXT PRIMARY KEY NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX auth_magic_link_tokens_hash_unique ON auth_magic_link_tokens (token_hash)`,
  `CREATE TABLE auth_browser_sessions (
    token_hash TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    verified_email TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    idle_expires_at INTEGER NOT NULL,
    absolute_expires_at INTEGER NOT NULL
  )`,
  // One-time local sign-in links and the sessions they open. Hashes only.
  `CREATE TABLE local_login_links (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE local_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    idle_expires_at INTEGER NOT NULL,
    absolute_expires_at INTEGER NOT NULL
  )`,

  // Hourly totals only: never content, and no per-request rows.
  `CREATE TABLE usage_hourly (
    hour INTEGER NOT NULL,
    principal_kind TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    route TEXT NOT NULL,
    model_id TEXT NOT NULL,
    status INTEGER NOT NULL,
    requests INTEGER NOT NULL,
    with_tokens INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    queue_ms INTEGER NOT NULL,
    latency TEXT NOT NULL,
    PRIMARY KEY (hour, principal_kind, principal_id, route, model_id, status)
  ) WITHOUT ROWID`,

  `CREATE TABLE imported_models (
    id TEXT PRIMARY KEY,
    definition TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  // Manual choices per model and device; no row means automatic.
  `CREATE TABLE model_backend_selections (
    model_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    backend_id TEXT NOT NULL,
    variant_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (model_id, device_id)
  )`,
  `CREATE TABLE model_placements (
    model_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    gpu_layers INTEGER,
    cpu_moe_layers INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (model_id, device_id)
  )`,
  `CREATE TABLE model_runtime_capabilities (
    model_id TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    input_modalities TEXT NOT NULL,
    build_info TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (model_id, artifact_sha256)
  )`,
  `CREATE TABLE model_observed_memory (
    model_id TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL,
    launch_shape TEXT NOT NULL,
    peak_bytes INTEGER NOT NULL,
    method TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (model_id, artifact_sha256, launch_shape)
  )`,
  `CREATE TABLE tts_custom_voices (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    consent_statement TEXT NOT NULL,
    consent_attested_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX tts_custom_voices_name_key ON tts_custom_voices (name_key)`
]

/**
 * People's own tool servers, and what each offers. issuer, subject and email say who signed in to add one, so
 * that it goes when that person is removed; they are "" for a key's.
 */
const TOOLS: ReadonlyArray<string> = [
  `CREATE TABLE tool_servers (
    id TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    address TEXT NOT NULL,
    own_network INTEGER NOT NULL,
    header TEXT NOT NULL,
    secret TEXT NOT NULL,
    left_out INTEGER NOT NULL,
    checked_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX tool_servers_owner ON tool_servers (owner)`,
  // seen and allowed hold the digest a person last agreed to, and the one that runs without asking.
  `CREATE TABLE tools (
    server_id TEXT NOT NULL REFERENCES tool_servers (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    definition TEXT NOT NULL,
    digest TEXT NOT NULL,
    is_on INTEGER NOT NULL,
    seen TEXT NOT NULL,
    allowed TEXT NOT NULL,
    PRIMARY KEY (server_id, name)
  )`
]

/** A row says that the file was rewritten after its secrets were encrypted, so no page still holds one as text. */
const SECRET_STORAGE: ReadonlyArray<string> = [
  `CREATE TABLE secret_storage (id INTEGER PRIMARY KEY CHECK (id = 1), rewritten_at TEXT NOT NULL)`
]

/** Whether a model calls tools, found by trying it or using it: see src/runtime/toolCheck.ts. */
const TOOL_CHECKS: ReadonlyArray<string> = [
  `CREATE TABLE model_tool_checks (
    model_id TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL,
    engine TEXT NOT NULL,
    template TEXT NOT NULL,
    uses_tools INTEGER,
    misses INTEGER NOT NULL,
    tries INTEGER NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY (model_id, artifact_sha256)
  )`
]

/**
 * Who made each key: see src/store/keyMakers.ts. The rest undoes what inviting a removed person again used to
 * leave: the old accounts linked to the new record, and their sessions. Only then is a pending record linked to
 * an account.
 */
const RETURNING = `SELECT u.id FROM auth_users u WHERE u.status = 'pending'
    AND EXISTS (SELECT 1 FROM auth_identities i WHERE i.user_id = u.id)`
const MOVED = `SELECT i.id, i.user_id FROM auth_identities i JOIN auth_users u ON u.id = i.user_id
    JOIN invitation_issuers v ON v.user_id = u.id
    WHERE u.status IN ('active', 'disabled') AND i.created_at < u.updated_at AND i.issuer <> v.issuer`
const PEOPLE: ReadonlyArray<string> = [
  `CREATE TABLE api_key_makers (
    key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    act TEXT NOT NULL,
    kind TEXT NOT NULL,
    by_key TEXT NOT NULL,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    email TEXT NOT NULL,
    PRIMARY KEY (key_id, act)
  )`,
  // Which sessions are an old account's can't be told, so everyone signs in again once.
  `DELETE FROM auth_browser_sessions`,
  // A record that still waits to be claimed becomes a new one, as inviting makes it now.
  `DELETE FROM auth_magic_link_tokens WHERE user_id IN (${RETURNING})`,
  `INSERT INTO auth_users (id, status, created_at, updated_at)
    SELECT id || '-2', 'pending', updated_at, updated_at FROM auth_users WHERE id IN (${RETURNING})`,
  `UPDATE auth_user_emails SET user_id = user_id || '-2' WHERE user_id IN (${RETURNING})`,
  `UPDATE auth_user_roles SET user_id = user_id || '-2' WHERE user_id IN (${RETURNING})`,
  `UPDATE invitation_issuers SET user_id = user_id || '-2' WHERE user_id IN (${RETURNING})`,
  `UPDATE auth_users SET status = 'removed' WHERE id IN (${RETURNING})`,
  // One already claimed keeps the account that claimed it. An older account at another provider than the
  // invitation's goes to a removed record of its own, so it stays out.
  `INSERT INTO auth_users (id, status, created_at, updated_at)
    SELECT id || '-1', 'removed', created_at, updated_at FROM auth_users WHERE id IN (SELECT user_id FROM (${MOVED}))`,
  `UPDATE auth_identities SET user_id = user_id || '-1' WHERE id IN (SELECT id FROM (${MOVED}))`,
  // Two accounts at the invitation's provider can also both be theirs, which can't be told, so the older is only
  // unlinked. It is linked again at a sign-in with the invited address, and is a stranger with any other.
  `DELETE FROM auth_identities AS old WHERE EXISTS (
    SELECT 1 FROM auth_users u JOIN invitation_issuers v ON v.user_id = u.id
    WHERE u.id = old.user_id AND u.status IN ('active', 'disabled') AND old.created_at < u.updated_at
      AND old.issuer = v.issuer AND EXISTS (SELECT 1 FROM auth_identities n
        WHERE n.user_id = u.id AND n.issuer = v.issuer AND n.created_at > old.created_at))`
]

export const MIGRATIONS: ReadonlyArray<ReadonlyArray<string>> = [INITIAL, TOOLS, SECRET_STORAGE, TOOL_CHECKS, PEOPLE]

export const SCHEMA_VERSION = MIGRATIONS.length

const recordVersion = (version: number) => `INSERT INTO schema_version (id, version) VALUES (1, ${version})
  ON CONFLICT (id) DO UPDATE SET version = excluded.version`

const unrecognised = () =>
  new StoreError({
    message:
      "This database was not made by this version of LocalBase, so it was left unchanged. Move it aside to start a new one."
  })

const failed = (cause: unknown) => new StoreError({ message: sqliteMessage(cause), cause })

/**
 * The database's schema version, or 0 when it holds nothing. Fails for a database LocalBase did not
 * make or that a newer version wrote. A config table of another shape means another build made it; any
 * other damage is left to the reads that meet it, so a damaged root can still be backed up and restored.
 * It only reads.
 */
export const schemaVersion = Effect.fnUntraced(function* (sql: Sql) {
  const tables = yield* sql<{ name: string; sql: string | null }>`SELECT name, sql FROM sqlite_master`.pipe(
    Effect.mapError(failed)
  )
  if (tables.length === 0) return 0
  if (!tables.some((t) => t.name === "schema_version")) return yield* unrecognised()
  const rows = yield* sql<Record<string, unknown>>`SELECT * FROM schema_version`.pipe(Effect.mapError(failed))
  const version = rows.find((r) => r["id"] === 1)?.["version"]
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return yield* unrecognised()
  if (version > SCHEMA_VERSION) {
    return yield* new StoreError({
      message: `A newer LocalBase wrote this database (schema ${version}; this version reads ${SCHEMA_VERSION}). Upgrade LocalBase.`
    })
  }
  const config = tables.find((t) => t.name === "config")?.sql
  if (config && collapse(config) !== expectedDefinitions(version).get("table config")?.sql) {
    return yield* unrecognised()
  }
  return version
})

/** Applies the pending migrations. Run it inside a write transaction. */
export const migrate = Effect.fnUntraced(function* (sql: Sql) {
  const version = yield* schemaVersion(sql)
  if (version === SCHEMA_VERSION) return
  for (const statement of MIGRATIONS.slice(version).flat()) {
    yield* sql.unsafe(statement).pipe(Effect.mapError(failed))
  }
  yield* sql.unsafe(recordVersion(SCHEMA_VERSION)).pipe(Effect.mapError(failed))
})

const apply = (db: Database, version: number) =>
  db.transaction(() => {
    for (const statement of MIGRATIONS.slice(0, version).flat()) db.run(statement)
    db.run(recordVersion(version))
  })()

/**
 * Creates an initialised database, readable by its owner only, at a path where there is none (tests: as
 * an older version made it).
 */
export const createDatabase = (path: string, version = SCHEMA_VERSION): void => {
  fs.closeSync(fs.openSync(path, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600))
  const db = new Database(path)
  try {
    apply(db, version)
  } finally {
    db.close()
  }
}

/** One table, index, trigger or view as SQLite keeps it. */
export interface Definition {
  readonly type: string
  readonly name: string
  readonly sql: string
}

/** Collapses only the whitespace SQLite's tokenizer skips: other spaces are part of a word to it. */
const collapse = (sql: string): string =>
  sql
    .split(/[ \t\n\f\r]+/)
    .filter((s) => s !== "")
    .join(" ")

const DEFINITIONS = `SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL`

/** SQLite's own bookkeeping tables. Nothing else is skipped, whatever its name. */
const isInternal = (d: Definition) => d.type === "table" && /^sqlite_(sequence|stat[1-4])$/.test(d.name)

const byKey = (rows: ReadonlyArray<Definition>): ReadonlyMap<string, Definition> =>
  new Map(rows.filter((d) => !isInternal(d)).map((d) => [`${d.type} ${d.name}`, { ...d, sql: collapse(d.sql) }]))

/** What a database of a version holds. */
const expectedDefinitions = (version: number): ReadonlyMap<string, Definition> => {
  const db = new Database(":memory:")
  try {
    apply(db, version)
    return byKey(db.query<Definition, []>(DEFINITIONS).all())
  } finally {
    db.close()
  }
}

/**
 * How a database differs from the schema of its own version, empty when it does not. It compares the
 * statements SQLite keeps and runs none of them, so it is safe on a database someone else made.
 */
export const schemaDifferences = Effect.fnUntraced(function* (sql: Sql) {
  const version = yield* schemaVersion(sql)
  const actual = byKey(yield* sql.unsafe<Definition>(DEFINITIONS))
  const expected = expectedDefinitions(version)
  const differences: Array<string> = []
  for (const [key, want] of expected) {
    const have = actual.get(key)
    if (have === undefined) differences.push(`a missing ${want.type}: ${want.name}`)
    else if (have.sql !== want.sql)
      differences.push(`${want.type === "index" ? "an" : "a"} ${want.type} defined differently: ${want.name}`)
  }
  for (const [key, have] of actual) {
    if (!expected.has(key)) differences.push(`an unknown ${have.type}: ${have.name}`)
  }
  return differences.sort()
})
