// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A throwaway LocalBase root for integration tests: the Go build's schema
 * (internal/store/migrations), a config row, API keys, a placeholder GGUF,
 * and the Go fake llama-server (internal/runtime/fakebackend) built once.
 */
import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Effect } from "effect"
import { init } from "../src/root/root.ts"
import { LOCAL_SCHEMA } from "../src/store/localSchema.ts"
import { loadMigrations } from "../src/store/migrations.ts"

export const REPO = resolve(import.meta.dir, "../..")
const BIN_DIR = join(REPO, ".scratch/bin")
export const FAKE_BACKEND = join(BIN_DIR, "fakebackend")

/**
 * The memory every gateway these tests start admits against (LOCALBASE_LAB_HOST_FILE, honoured by
 * development builds): a roomy unified host, so admission never depends on the machine running
 * the tests. Spawns pass process.env on, so setting it here reaches each gateway.
 */
export const LAB_HOST_FILE = (() => {
  const dir = mkdtempSync(join(tmpdir(), "lb-lab-host-"))
  const path = join(dir, "host.json")
  const GIB = 2 ** 30
  writeFileSync(
    path,
    JSON.stringify({
      capacityBytes: 256 * GIB,
      unified: true,
      gpuWorkingSetBytes: 192 * GIB,
      availableBytes: 240 * GIB,
      pressure: "normal"
    })
  )
  process.env.LOCALBASE_LAB_HOST_FILE = path
  return path
})()

/** Builds the Go fake backend if it is missing. */
export const ensureFakeBackend = () => {
  if (existsSync(FAKE_BACKEND)) return FAKE_BACKEND
  mkdirSync(BIN_DIR, { recursive: true })
  const r = Bun.spawnSync(["go", "build", "-o", FAKE_BACKEND, "./internal/runtime/fakebackend"], { cwd: REPO })
  if (r.exitCode !== 0) throw new Error(`go build fakebackend failed: ${r.stderr.toString()}`)
  return FAKE_BACKEND
}

export const MODEL = "qwen3.5-4b-q4_k_m"
export const OTHER_MODEL = "qwen3.8-27b-q4_k_m"

export interface Key {
  readonly raw: string
  readonly scopes?: ReadonlyArray<string>
  readonly expiresAt?: string | null
  readonly revokedAt?: string | null
}

export interface RootOptions {
  readonly parallel?: string
  readonly ctxSize?: number
  readonly selected?: ReadonlyArray<string>
  readonly keys?: ReadonlyArray<Key>
}

export const newKey = () => `lb_${randomBytes(24).toString("base64url")}`

const CHAT = ["inference:chat", "models:read"]

export const makeRoot = (options: RootOptions = {}) => {
  // A root as Go makes one: canonical, with its marker, or the real CLI refuses it.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lb-effect-")))
  Effect.runSync(init(root))
  const db = new Database(join(root, "local-base.db"), { create: true })
  // As the Go store opens it.
  db.run("PRAGMA journal_mode = WAL")
  db.run(`CREATE TABLE "__drizzle_migrations" (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)`)
  // Each migration and its journal row, as the store records them, so the store opens it as its own.
  for (const m of loadMigrations()) {
    for (const stmt of m.sql.split("--> statement-breakpoint")) {
      if (stmt.trim() !== "") db.run(stmt)
    }
    db.query(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`).run(m.hash, m.createdAt)
  }
  // Fill every NOT NULL column without a default, then set the ones that matter.
  const columns = db.query(`PRAGMA table_info(config)`).all() as Array<{
    name: string
    type: string
    notnull: number
    dflt_value: unknown
  }>
  const values: Record<string, unknown> = {}
  for (const c of columns) {
    if (c.notnull && c.dflt_value === null) values[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : ""
  }
  const selected = options.selected ?? [MODEL]
  Object.assign(values, {
    id: "default",
    root,
    gateway_host: "127.0.0.1",
    gateway_port: 2273,
    host: "127.0.0.1",
    port: 18000,
    ctx_size: options.ctxSize ?? 16384,
    ctx_mode: "explicit",
    parallel: options.parallel ?? "2",
    active_llm_model: selected[0],
    selected_llm_models: JSON.stringify(selected),
    selected_stt_models: "[]",
    selected_tts_models: "[]",
    selected_image_models: "[]",
    selected_video_models: "[]",
    otel_endpoint: "",
    otel_headers: "",
    otel_sample_ratio: 100
  })
  const names = Object.keys(values).filter((n) => columns.some((c) => c.name === n))
  db.query(`INSERT INTO config (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
    ...(names.map((n) => values[n]) as Array<string | number>)
  )
  const now = new Date().toISOString()
  for (const [i, k] of (options.keys ?? []).entries()) {
    db.query(
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, expires_at, revoked_at, scopes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `key_${i}`,
      `key ${i}`,
      k.raw.slice(3, 11),
      createHash("sha256").update(k.raw).digest("hex"),
      now,
      now,
      k.expiresAt ?? null,
      k.revokedAt ?? null,
      JSON.stringify(k.scopes ?? CHAT)
    )
  }
  // A CPU-only CI host has no automatic GPU backend. Pin the test process
  // explicitly so these HTTP tests do not depend on hardware discovery.
  if (process.platform === "linux") {
    for (const stmt of LOCAL_SCHEMA) db.run(stmt)
    for (const id of selected) {
      db.query(
        "INSERT INTO model_backend_selections(model_id, device_id, backend_id, updated_at) VALUES (?, ?, ?, ?)"
      ).run(id, "fixture-device", "llama.cpp-cpu", new Date().toISOString())
    }
  }
  db.run("PRAGMA wal_checkpoint(TRUNCATE)")
  db.close()
  // What a clean Go stop leaves: the database alone, no -wal or -shm.
  for (const side of ["-wal", "-shm"]) rmSync(join(root, `local-base.db${side}`), { force: true })
  const models = join(root, "models", "llm")
  mkdirSync(models, { recursive: true })
  // Sparse, at the catalog's sizes: the runtime checks an install by its files' sizes (llm_test.go installSparse).
  for (const [file, size] of [
    ["Qwen_Qwen3.5-4B-Q4_K_M.gguf", 3013027808],
    ["Qwen3.8-27B-Q4_K_M.gguf", 17772537440]
  ] as const) {
    writeFileSync(join(models, file), Buffer.alloc(4096))
    truncateSync(join(models, file), size)
  }
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

let nextPort = 23000 + Math.floor(Math.random() * 2000) * 2
/** Two free-ish ports: gateway and llama-server. */
export const ports = () => {
  nextPort += 2
  return { gateway: nextPort, llm: nextPort + 1 }
}
