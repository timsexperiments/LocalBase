// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a running backend reported, what this computer saw a model use, and the stored custom voices. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { isObject } from "../shared/guards.ts"
import { now } from "./settings.ts"
import { changesOf, sqliteMessage } from "./sqlite.ts"

type Sql = SqlClient.SqlClient

/** A `model_runtime_capabilities` row: what a running backend reported for one exact artifact. */
export interface RuntimeCapabilities {
  readonly modelId: string
  readonly artifactSha256: string
  readonly capabilities: Readonly<Record<string, boolean>>
  readonly inputModalities: ReadonlyArray<string>
  readonly buildInfo: string
  /** Now, when "" or left out. */
  readonly observedAt?: string | undefined
}

const parseOr = <A>(text: string, ok: (v: unknown) => v is A, fallback: A): A => {
  try {
    const v: unknown = JSON.parse(text)
    return ok(v) ? v : fallback
  } catch {
    return fallback
  }
}

const isFlags = (v: unknown): v is Record<string, boolean> =>
  isObject(v) && Object.values(v).every((x) => typeof x === "boolean")

const isStrings = (v: unknown): v is Array<string> => Array.isArray(v) && v.every((x) => typeof x === "string")

/** What was recorded for a model's artifact, or undefined. */
export const runtimeCapabilitiesFor = (sql: Sql, modelId: string, sha: string) =>
  Effect.map(
    sql<{
      capabilities: string
      input_modalities: string
      build_info: string
      observed_at: string
    }>`SELECT capabilities, input_modalities, build_info, observed_at
		FROM model_runtime_capabilities WHERE model_id = ${modelId} AND artifact_sha256 = ${sha}`,
    (rows): RuntimeCapabilities | undefined => {
      const r = rows[0]
      if (r === undefined) return undefined
      return {
        modelId,
        artifactSha256: sha,
        capabilities: parseOr(r.capabilities, isFlags, {}),
        inputModalities: parseOr(r.input_modalities, isStrings, ["text"]),
        buildInfo: r.build_info,
        observedAt: r.observed_at
      }
    }
  )

const sortedFlags = (m: Readonly<Record<string, boolean>>): Record<string, boolean> =>
  Object.fromEntries(
    Object.keys(m)
      .sort()
      .map((k) => [k, m[k] === true])
  )

export const recordRuntimeCapabilities = (sql: Sql, r: RuntimeCapabilities) => {
  const observed = r.observedAt === undefined || r.observedAt === "" ? now() : r.observedAt
  return sql`INSERT INTO model_runtime_capabilities
		(model_id, artifact_sha256, capabilities, input_modalities, build_info, observed_at) VALUES (${r.modelId}, ${r.artifactSha256}, ${JSON.stringify(sortedFlags(r.capabilities))}, ${JSON.stringify(r.inputModalities)}, ${r.buildInfo}, ${observed})
		ON CONFLICT (model_id, artifact_sha256) DO UPDATE SET capabilities = excluded.capabilities,
			input_modalities = excluded.input_modalities, build_info = excluded.build_info, observed_at = excluded.observed_at`.pipe(
    Effect.asVoid
  )
}

/** One exact model file, as one engine runs it with one chat template. Another engine or template is tried anew. */
export interface ToolSubject {
  readonly modelId: string
  readonly artifactSha256: string
  readonly engine: string
  /** The chat template's SHA-256. */
  readonly template: string
}

/** A `model_tool_checks` row: what trying a model, or using it, showed of its tool calls. */
export interface ToolCheck {
  /** undefined while it isn't known. */
  readonly usesTools: boolean | undefined
  /** Clean answers without a call. */
  readonly misses: number
  /** Tries begun, however they ended. */
  readonly tries: number
}

/** This many clean answers without a call say that a model can't. */
export const TOOL_MISSES = 3

/** undefined, too, in a database that an older version made and that is only being read. */
export const toolCheckFor = (sql: Sql, modelId: string, sha: string) =>
  Effect.map(
    sql<{ uses_tools: number | null; misses: number; tries: number }>`SELECT uses_tools, misses, tries
		FROM model_tool_checks WHERE model_id = ${modelId} AND artifact_sha256 = ${sha}`.pipe(
      Effect.catchIf(
        (e) => sqliteMessage(e).includes("no such table: model_tool_checks"),
        () => Effect.succeed([])
      )
    ),
    ([row]): ToolCheck | undefined =>
      row && {
        usesTools: row.uses_tools === null ? undefined : row.uses_tools === 1,
        misses: Number(row.misses),
        tries: Number(row.tries)
      }
  )

/** Drops what another engine or chat template showed. */
export const forgetOtherToolChecks = (sql: Sql, s: ToolSubject) =>
  sql`DELETE FROM model_tool_checks WHERE model_id = ${s.modelId} AND artifact_sha256 = ${s.artifactSha256}
		AND (engine <> ${s.engine} OR template <> ${s.template})`.pipe(Effect.asVoid)

export const beginToolTry = (sql: Sql, s: ToolSubject) =>
  sql`INSERT INTO model_tool_checks (model_id, artifact_sha256, engine, template, uses_tools, misses, tries, checked_at)
		VALUES (${s.modelId}, ${s.artifactSha256}, ${s.engine}, ${s.template}, NULL, 0, 1, ${now()})
		ON CONFLICT (model_id, artifact_sha256) DO UPDATE SET tries = tries + 1, checked_at = excluded.checked_at`.pipe(
    Effect.asVoid
  )

/** Counts a clean answer without a call. A call seen meanwhile stands. */
export const recordToolMiss = (sql: Sql, s: ToolSubject) =>
  sql`UPDATE model_tool_checks SET misses = misses + 1, checked_at = ${now()},
			uses_tools = CASE WHEN uses_tools IS NULL AND misses + 1 >= ${TOOL_MISSES} THEN 0 ELSE uses_tools END
		WHERE model_id = ${s.modelId} AND artifact_sha256 = ${s.artifactSha256}`.pipe(Effect.asVoid)

/** Records that a model called a tool. It outweighs every answer without a call. */
export const recordToolsWork = (sql: Sql, s: ToolSubject) =>
  sql`INSERT INTO model_tool_checks (model_id, artifact_sha256, engine, template, uses_tools, misses, tries, checked_at)
		VALUES (${s.modelId}, ${s.artifactSha256}, ${s.engine}, ${s.template}, 1, 0, 0, ${now()})
		ON CONFLICT (model_id, artifact_sha256) DO UPDATE SET uses_tools = 1, checked_at = excluded.checked_at`.pipe(
    Effect.asVoid
  )

/**
 * A `model_observed_memory` row: the highest footprint this machine saw while serving a model, keyed
 * by artifact digest and launch shape.
 */
export interface ObservedPeak {
  readonly modelId: string
  readonly artifactSha256: string
  readonly launchShape: string
  readonly peakBytes: number
  /** "footprint" (macOS) or "vmhwm" (Linux). */
  readonly method: string
  readonly observedAt?: string | undefined
}

/** What was seen for a model's artifact, newest first. */
export const observedPeaks = (sql: Sql, modelId: string, sha: string) =>
  Effect.map(
    sql<{
      model_id: string
      artifact_sha256: string
      launch_shape: string
      peak_bytes: number
      method: string
      observed_at: string
    }>`SELECT model_id, artifact_sha256, launch_shape, peak_bytes, method, observed_at
		FROM model_observed_memory WHERE model_id = ${modelId} AND artifact_sha256 = ${sha} ORDER BY observed_at DESC`,
    (rows): Array<ObservedPeak> =>
      rows.map((r) => ({
        modelId: r.model_id,
        artifactSha256: r.artifact_sha256,
        launchShape: r.launch_shape,
        peakBytes: Number(r.peak_bytes),
        method: r.method,
        observedAt: r.observed_at
      }))
  )

/** Keeps the larger of the stored and the new peak. */
export const recordObservedPeak = (sql: Sql, p: ObservedPeak) =>
  sql`INSERT INTO model_observed_memory (model_id, artifact_sha256, launch_shape, peak_bytes, method, observed_at)
		VALUES (${p.modelId}, ${p.artifactSha256}, ${p.launchShape}, ${p.peakBytes}, ${p.method}, ${now()})
		ON CONFLICT (model_id, artifact_sha256, launch_shape) DO UPDATE SET
			peak_bytes = excluded.peak_bytes, method = excluded.method, observed_at = excluded.observed_at
		WHERE excluded.peak_bytes > model_observed_memory.peak_bytes`.pipe(Effect.asVoid)

/** Removes what was seen for a model, for every file and launch shape: how many rows that was. */
export const forgetObservedPeaks = (sql: Sql, modelId: string) =>
  Effect.map(sql`DELETE FROM model_observed_memory WHERE model_id = ${modelId}`.raw, changesOf)

/** A `tts_custom_voices` row. */
export interface Voice {
  readonly id: string
  readonly name: string
  readonly nameKey: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly durationMs: number
  readonly createdAt: string
  readonly createdBy: string
  readonly consentStatement: string
  readonly consentedAt: string
}

/** Stored custom voices, oldest first. */
export const voices = (sql: Sql) =>
  Effect.map(
    sql<{
      id: string
      name: string
      name_key: string
      sha256: string
      size_bytes: number
      duration_ms: number
      created_at: string
      created_by: string
      consent_statement: string
      consent_attested_at: string
    }>`SELECT id, name, name_key, sha256, size_bytes, duration_ms, created_at, created_by,
		consent_statement, consent_attested_at FROM tts_custom_voices ORDER BY created_at, id`,
    (rows): Array<Voice> =>
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        nameKey: r.name_key,
        sha256: r.sha256,
        sizeBytes: Number(r.size_bytes),
        durationMs: Number(r.duration_ms),
        createdAt: r.created_at,
        createdBy: r.created_by,
        consentStatement: r.consent_statement,
        consentedAt: r.consent_attested_at
      }))
  )

/** How many custom voices are stored. */
export const countVoices = (sql: Sql) =>
  Effect.map(sql<{ n: number }>`SELECT count(*) AS n FROM tts_custom_voices`, (rows) => Number(rows[0]?.n ?? 0))
