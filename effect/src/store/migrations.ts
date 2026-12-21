// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The drizzle migrations, embedded as Go embeds them (internal/store/migrations). The files and the
 * journal stay the source of truth: they are imported as text, so a compiled binary carries their
 * exact bytes, and each `__drizzle_migrations` row is the file's sha256 and the journal's "when", as
 * the Go and TypeScript builds write them.
 */
import { createHash } from "node:crypto"
import journal from "../../../internal/store/migrations/meta/_journal.json" with { type: "json" }
import m0000 from "../../../internal/store/migrations/0000_useful_maggott.sql" with { type: "text" }
import m0001 from "../../../internal/store/migrations/0001_video_runtime.sql" with { type: "text" }
import m0002 from "../../../internal/store/migrations/0002_api_key_scopes.sql" with { type: "text" }
import m0003 from "../../../internal/store/migrations/0003_declarative_configuration.sql" with { type: "text" }
import m0004 from "../../../internal/store/migrations/0004_sturdy_dark_phoenix.sql" with { type: "text" }
import m0005 from "../../../internal/store/migrations/0005_bent_spencer_smythe.sql" with { type: "text" }
import m0006 from "../../../internal/store/migrations/0006_curvy_vivisector.sql" with { type: "text" }
import m0007 from "../../../internal/store/migrations/0007_romantic_puff_adder.sql" with { type: "text" }
import m0008 from "../../../internal/store/migrations/0008_majestic_spirit.sql" with { type: "text" }
import m0009 from "../../../internal/store/migrations/0009_third_whizzer.sql" with { type: "text" }
import m0010 from "../../../internal/store/migrations/0010_wooden_gamma_corps.sql" with { type: "text" }
import m0011 from "../../../internal/store/migrations/0011_same_miss_america.sql" with { type: "text" }
import m0012 from "../../../internal/store/migrations/0012_model_runtime_capabilities.sql" with { type: "text" }
import m0013 from "../../../internal/store/migrations/0013_model_observed_memory.sql" with { type: "text" }
import m0014 from "../../../internal/store/migrations/0014_tts_custom_voices.sql" with { type: "text" }

/** The embedded files by tag. A migration the journal names must be here. */
export const MIGRATION_FILES: Readonly<Record<string, string>> = {
  "0000_useful_maggott": m0000,
  "0001_video_runtime": m0001,
  "0002_api_key_scopes": m0002,
  "0003_declarative_configuration": m0003,
  "0004_sturdy_dark_phoenix": m0004,
  "0005_bent_spencer_smythe": m0005,
  "0006_curvy_vivisector": m0006,
  "0007_romantic_puff_adder": m0007,
  "0008_majestic_spirit": m0008,
  "0009_third_whizzer": m0009,
  "0010_wooden_gamma_corps": m0010,
  "0011_same_miss_america": m0011,
  "0012_model_runtime_capabilities": m0012,
  "0013_model_observed_memory": m0013,
  "0014_tts_custom_voices": m0014
}

export interface Migration {
  readonly tag: string
  readonly hash: string
  readonly createdAt: number
  readonly sql: string
}

/** The migrations in journal order, each with its file's sha256 and the journal's timestamp. */
export const loadMigrations = (): ReadonlyArray<Migration> =>
  journal.entries.map((e) => {
    const sql = MIGRATION_FILES[e.tag]
    if (sql === undefined) throw new Error(`migrations/${e.tag}.sql is not embedded`) // a build mistake
    return { tag: e.tag, hash: createHash("sha256").update(sql).digest("hex"), createdAt: e.when, sql }
  })

/** A migration's statements, split as drizzle splits them, empty ones left out. */
export const statements = (sql: string): ReadonlyArray<string> =>
  sql.split("--> statement-breakpoint").filter((s) => s.trim() !== "")

/** The migration journal, which the TypeScript build also makes. */
export const DRIZZLE_TABLE = `CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
		id SERIAL PRIMARY KEY,
		hash text NOT NULL,
		created_at numeric
	)`

/** The migration journal's table name. */
export const DRIZZLE_TABLE_NAME = "__drizzle_migrations"
