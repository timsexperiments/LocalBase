// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Imported model definitions and this computer's backend and placement choices. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { now } from "./settings.ts"
import { changesOf } from "./sqlite.ts"

type Sql = SqlClient.SqlClient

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

/** A stored placement choice. The context size is the shared ctxSize setting, not part of this. */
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
