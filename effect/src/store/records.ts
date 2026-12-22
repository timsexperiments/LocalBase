// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a running backend reported, what this machine saw a model use, and the stored custom voices
 * (internal/store/capabilities.go, observed.go, voices.go).
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { marshal } from "../lease/record.ts"
import { changesOf } from "./sqlite.ts"
import { now } from "./localSchema.ts"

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
  v === null ||
  (typeof v === "object" && !Array.isArray(v) && Object.values(v as object).every((x) => typeof x === "boolean"))

const isStrings = (v: unknown): v is Array<string> =>
  v === null || (Array.isArray(v) && v.every((x) => typeof x === "string"))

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
        capabilities: parseOr(r.capabilities, isFlags, {}) ?? {},
        inputModalities: parseOr(r.input_modalities, isStrings, ["text"]) ?? [],
        buildInfo: r.build_info,
        observedAt: r.observed_at
      }
    }
  )

/** A map as Go's json.Marshal writes one: keys sorted. */
const sortedFlags = (m: Readonly<Record<string, boolean>>): Record<string, boolean> =>
  Object.fromEntries(
    Object.keys(m)
      .sort()
      .map((k) => [k, m[k] === true])
  )

export const recordRuntimeCapabilities = (sql: Sql, r: RuntimeCapabilities) => {
  const observed = r.observedAt === undefined || r.observedAt === "" ? now() : r.observedAt
  return sql`INSERT INTO model_runtime_capabilities
		(model_id, artifact_sha256, capabilities, input_modalities, build_info, observed_at) VALUES (${r.modelId}, ${r.artifactSha256}, ${marshal(sortedFlags(r.capabilities))}, ${marshal(r.inputModalities)}, ${r.buildInfo}, ${observed})
		ON CONFLICT (model_id, artifact_sha256) DO UPDATE SET capabilities = excluded.capabilities,
			input_modalities = excluded.input_modalities, build_info = excluded.build_info, observed_at = excluded.observed_at`.pipe(
    Effect.asVoid
  )
}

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

/** A `tts_custom_voices` row (#366). */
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
