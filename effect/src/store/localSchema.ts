// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Go extension schema (internal/store/goschema.go): state the TS implementation does not have. It
 * is not a drizzle migration: TS rejects a database whose __drizzle_migrations rows differ from its
 * journal, which would break binary-swap rollback. These tables are created idempotently and
 * recorded in go_schema; TS ignores tables it does not know. The statements are Go's, byte for byte.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { changesOf } from "./sqlite.ts"
import { StoreError } from "./errors.ts"
import { errorText } from "../shared/errors.ts"

/**
 * The Go schema version this build writes and accepts. It stays 1 while tables are only added: a
 * deployed binary refuses a newer version, so raising it breaks rollback to it (DESIGN §20.8).
 */
export const LOCAL_SCHEMA_VERSION = 1

export const LOCAL_SCHEMA: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS go_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)`,
  // Imported logical models (models.Model JSON). Device-local choices are
  // never stored here.
  `CREATE TABLE IF NOT EXISTS imported_models (
		id TEXT PRIMARY KEY,
		definition TEXT NOT NULL,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	)`,
  // Manual backend choices, per model and device. Automatic mode is the
  // absence of a row.
  `CREATE TABLE IF NOT EXISTS model_backend_selections (
		model_id TEXT NOT NULL,
		device_id TEXT NOT NULL,
		backend_id TEXT NOT NULL,
		variant_id TEXT,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (model_id, device_id)
	)`,
  // One-time local sign-in (DESIGN §28): hashes only. Added without raising
  // LOCAL_SCHEMA_VERSION, like model_placements below.
  `CREATE TABLE IF NOT EXISTS local_login_links (
		token_hash TEXT PRIMARY KEY,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	)`,
  `CREATE TABLE IF NOT EXISTS local_sessions (
		id TEXT PRIMARY KEY,
		token_hash TEXT NOT NULL UNIQUE,
		created_at INTEGER NOT NULL,
		last_seen_at INTEGER NOT NULL,
		idle_expires_at INTEGER NOT NULL,
		absolute_expires_at INTEGER NOT NULL
	)`,
  // Usage (DESIGN §32): hourly totals, never content, and no per-request rows. Added
  // without raising LOCAL_SCHEMA_VERSION, like model_placements below.
  `CREATE TABLE IF NOT EXISTS usage_hourly (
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
  // Go-only settings: one row per key (for example speech.provenance-marking).
  `CREATE TABLE IF NOT EXISTS go_settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL,
		updated_at TEXT NOT NULL
	)`,
  // CPU/GPU placement per model and device (DESIGN §20). Added without
  // raising LOCAL_SCHEMA_VERSION: the deployed Go binary refuses a newer
  // version, and an unknown table is harmless to it and to TS (§20.8).
  `CREATE TABLE IF NOT EXISTS model_placements (
		model_id TEXT NOT NULL,
		device_id TEXT NOT NULL,
		mode TEXT NOT NULL,
		gpu_layers INTEGER,
		cpu_moe_layers INTEGER,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (model_id, device_id)
	)`,
  // Which sign-in provider vouches for an email or domain binding (DESIGN §13.6, item
  // 5b). The binding itself stays in its own table, which a rollback reads as it always
  // did. value is the address or the domain.
  `CREATE TABLE IF NOT EXISTS go_binding_issuers (
		kind TEXT NOT NULL,
		role_id TEXT NOT NULL,
		value TEXT NOT NULL,
		issuer TEXT NOT NULL,
		PRIMARY KEY (kind, role_id, value, issuer)
	)`,
  // Which sign-in provider a person was invited through.
  `CREATE TABLE IF NOT EXISTS go_invitation_issuers (
		user_id TEXT PRIMARY KEY,
		issuer TEXT NOT NULL
	)`
]

type Sql = SqlClient.SqlClient

/** applyLocalSchema: creates the Go tables and records or checks the version, inside migrate's transaction. */
export const applyLocalSchema = Effect.fn("store.applyLocalSchema")(function* (sql: Sql) {
  for (const stmt of LOCAL_SCHEMA) {
    yield* sql
      .unsafe(stmt)
      .pipe(Effect.mapError((cause) => new StoreError({ message: `go schema: ${errorText(cause)}`, cause })))
  }
  const rows = yield* sql<{ version: number }>`SELECT version FROM go_schema WHERE id = 1`
  const row = rows[0]
  if (row === undefined) {
    yield* sql`INSERT INTO go_schema (id, version) VALUES (1, ${LOCAL_SCHEMA_VERSION})`
    return
  }
  if (Number(row.version) > LOCAL_SCHEMA_VERSION) {
    return yield* new StoreError({
      message: `database extension schema ${row.version} is newer than this build (${LOCAL_SCHEMA_VERSION})`
    })
  }
})

/** The ISO-8601 UTC timestamp TS stores (Date.toISOString), as Go's store.Now. */
export const now = (): string => new Date().toISOString()

/** A stored model definition (JSON). */
export interface ImportedModel {
  readonly id: string
  readonly definition: string
  readonly createdAt: string
  readonly updatedAt: string
}

interface ImportedRow {
  readonly id: string
  readonly definition: string
  readonly created_at: string
  readonly updated_at: string
}

const imported = (r: ImportedRow): ImportedModel => ({
  id: r.id,
  definition: r.definition,
  createdAt: r.created_at,
  updatedAt: r.updated_at
})

/** Inserts or replaces a model definition. */
export const saveImportedModel = (sql: Sql, id: string, definition: string) => {
  const t = now()
  return sql`INSERT INTO imported_models (id, definition, created_at, updated_at) VALUES (${id}, ${definition}, ${t}, ${t})
		ON CONFLICT (id) DO UPDATE SET definition = excluded.definition, updated_at = excluded.updated_at`.pipe(Effect.asVoid)
}

/** Stored definitions by id. */
export const importedModels = (sql: Sql) =>
  Effect.map(sql<ImportedRow>`SELECT id, definition, created_at, updated_at FROM imported_models ORDER BY id`, (rows) =>
    rows.map(imported)
  )

/** One definition, or undefined when id has none. */
export const importedModelById = (sql: Sql, id: string) =>
  Effect.map(
    sql<ImportedRow>`SELECT id, definition, created_at, updated_at FROM imported_models WHERE id = ${id}`,
    (rows) => (rows[0] === undefined ? undefined : imported(rows[0]))
  )

/** Removes a definition and every device's choice for it; whether there was one. */
export const deleteImportedModel = Effect.fn("store.deleteImportedModel")(function* (sql: Sql, id: string) {
  const res = yield* sql`DELETE FROM imported_models WHERE id = ${id}`.raw
  yield* sql`DELETE FROM model_backend_selections WHERE model_id = ${id}`
  return changesOf(res) > 0
})

/** A stored manual backend selection. variantId is "" when none was chosen. */
export interface BackendChoice {
  readonly backendId: string
  readonly variantId: string
  readonly updatedAt: string
}

/** This device's manual choice for a model, or undefined (automatic mode). */
export const backendChoice = (sql: Sql, modelId: string, deviceId: string) =>
  Effect.map(
    sql<{
      backend_id: string
      variant_id: string | null
      updated_at: string
    }>`SELECT backend_id, variant_id, updated_at FROM model_backend_selections WHERE model_id = ${modelId} AND device_id = ${deviceId}`,
    (rows): BackendChoice | undefined => {
      const r = rows[0]
      return r === undefined
        ? undefined
        : { backendId: r.backend_id, variantId: r.variant_id ?? "", updatedAt: r.updated_at }
    }
  )

/** Stores a manual choice for this device. An empty variant is stored as NULL. */
export const setBackendChoice = (sql: Sql, modelId: string, deviceId: string, backendId: string, variantId: string) =>
  sql`INSERT INTO model_backend_selections (model_id, device_id, backend_id, variant_id, updated_at)
		VALUES (${modelId}, ${deviceId}, ${backendId}, ${variantId === "" ? null : variantId}, ${now()}) ON CONFLICT (model_id, device_id) DO UPDATE SET backend_id = excluded.backend_id,
		variant_id = excluded.variant_id, updated_at = excluded.updated_at`.pipe(Effect.asVoid)

/** Returns a model to automatic mode on this device; whether it had a choice. */
export const resetBackendChoice = (sql: Sql, modelId: string, deviceId: string) =>
  Effect.map(
    sql`DELETE FROM model_backend_selections WHERE model_id = ${modelId} AND device_id = ${deviceId}`.raw,
    (r) => changesOf(r) > 0
  )

/** Connection caps: Go-only settings a service-managed gateway reads at start. */
export const MAX_CONNECTIONS_KEY = "gateway.max-connections"
export const MAX_CONNECTIONS_PER_IP_KEY = "gateway.max-connections-per-ip"

/**
 * The opt-ins for imports (DESIGN §31.2). Only the CLI on the host sets them, never an API route.
 * Allowing a LAN mirror does not allow reading this machine's files.
 */
export const PRIVATE_IMPORTS_KEY = "imports.allow-private"
export const LOCAL_PATH_IMPORTS_KEY = "imports.allow-local-paths"

/** What one import may cost, when this root sets its own limits (DESIGN §31.3). */
export const IMPORT_DEADLINE_KEY = "imports.deadline-hours"
export const IMPORT_MAX_UNKNOWN_KEY = "imports.max-unknown-gib"

/** A Go-only setting's value, or undefined when it is unset. */
export const setting = (sql: Sql, key: string) =>
  Effect.map(sql<{ value: string }>`SELECT value FROM go_settings WHERE key = ${key}`, (rows) => rows[0]?.value)

/** Stores a Go-only setting. */
export const setSetting = (sql: Sql, key: string, value: string) =>
  sql`INSERT INTO go_settings (key, value, updated_at) VALUES (${key}, ${value}, ${now()})
		ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`.pipe(Effect.asVoid)

/** A Go-only setting to write with the config (saveConfigMarking). */
export interface SettingValue {
  readonly key: string
  readonly value: string
}

/** A positive whole-number setting (strconv.Atoi's syntax); anything else, or a failed read, is unset. */
export const settingInt = (sql: Sql, key: string): Effect.Effect<number | undefined> =>
  setting(sql, key).pipe(
    Effect.map((v) => {
      if (v === undefined || !/^[+-]?\d+$/.test(v)) return undefined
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

/**
 * A stored placement choice (DESIGN §20.1). The context size is not stored here: it is the shared
 * ctxSize/ctxMode setting (§20.8). undefined layers are NULL.
 */
export interface Placement {
  readonly mode: string
  readonly gpuLayers?: number | undefined
  readonly cpuMoeLayers?: number | undefined
  readonly updatedAt?: string | undefined
}

/** A model's placement on a device (undefined: auto). */
export const placement = (sql: Sql, modelId: string, deviceId: string) =>
  Effect.map(
    sql<{
      mode: string
      gpu_layers: number | null
      cpu_moe_layers: number | null
      updated_at: string
    }>`SELECT mode, gpu_layers, cpu_moe_layers, updated_at FROM model_placements WHERE model_id = ${modelId} AND device_id = ${deviceId}`,
    (rows): Placement | undefined => {
      const r = rows[0]
      if (r === undefined) return undefined
      return {
        mode: r.mode,
        gpuLayers: r.gpu_layers ?? undefined,
        cpuMoeLayers: r.cpu_moe_layers ?? undefined,
        updatedAt: r.updated_at
      }
    }
  )

/** Stores a placement choice. */
export const setPlacement = (sql: Sql, modelId: string, deviceId: string, p: Placement) =>
  sql`INSERT INTO model_placements (model_id, device_id, mode, gpu_layers, cpu_moe_layers, updated_at)
		VALUES (${modelId}, ${deviceId}, ${p.mode}, ${p.gpuLayers ?? null}, ${p.cpuMoeLayers ?? null}, ${now()}) ON CONFLICT (model_id, device_id) DO UPDATE SET mode = excluded.mode,
		gpu_layers = excluded.gpu_layers, cpu_moe_layers = excluded.cpu_moe_layers, updated_at = excluded.updated_at`.pipe(
    Effect.asVoid
  )

/** Returns a model to auto on a device; whether it had a placement. */
export const resetPlacement = (sql: Sql, modelId: string, deviceId: string) =>
  Effect.map(
    sql`DELETE FROM model_placements WHERE model_id = ${modelId} AND device_id = ${deviceId}`.raw,
    (r) => changesOf(r) > 0
  )
