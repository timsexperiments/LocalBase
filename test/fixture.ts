// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pieces integration tests are built from: temporary directories and cleanup, a LocalBase root with
 * its database, keys and placeholder models, and the fake llama-server. A gateway served in the
 * test's process is test/gateway/gatewaytest.ts.
 */
import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join, resolve } from "node:path"
import { Effect } from "effect"
import { init } from "../src/root/root.ts"
import { createDatabase } from "../src/store/schema.ts"
import { removeDir, tempDir } from "./tempDirs.ts"

export const REPO = resolve(import.meta.dir, "..")
const BIN_DIR = join(REPO, ".scratch/bin")
export const FAKE_BACKEND = join(BIN_DIR, "fakebackend")

export { removeDir, tempDir }

/**
 * What a test file has to undo: `afterEach(cleanup.run)` or `afterAll(cleanup.run)`. The last added
 * runs first.
 */
export const cleanupStack = () => {
  const pending: Array<() => unknown> = []
  return {
    add: (undo: () => unknown) => void pending.push(undo),
    /** A temporary directory removed with the rest. */
    dir: (prefix?: string) => {
      const dir = tempDir(prefix)
      pending.push(() => removeDir(dir))
      return dir
    },
    run: async () => {
      for (const undo of pending.splice(0).reverse()) await undo()
    }
  }
}

/**
 * The memory every gateway these tests start admits against (LOCALBASE_LAB_HOST_FILE, honoured by
 * development builds): a roomy unified host, so admission never depends on the machine running the
 * tests. Spawns pass process.env on, so setting it here reaches each gateway.
 */
export const LAB_HOST_FILE = (() => {
  const path = join(tempDir("lb-lab-host-"), "host.json")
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

const fakeBackendSources = () => {
  const dir = join(import.meta.dir, "support")
  const parts = readdirSync(join(dir, "fakebackend")).map((f) => join(dir, "fakebackend", f))
  return [join(dir, "fakebackend.ts"), ...parts.sort(), join(REPO, "src/gguf/gguf.ts")]
}

let fakeBackendBuilt = false

/** The fake backend's executable, compiled when it is missing or its source has changed. */
export const ensureFakeBackend = () => {
  if (fakeBackendBuilt) return FAKE_BACKEND
  const sources = fakeBackendSources()
  const hash = createHash("sha256")
  for (const source of sources) hash.update(readFileSync(source))
  const sum = hash.digest("hex")
  const stamp = `${FAKE_BACKEND}.sha256`
  if (!existsSync(FAKE_BACKEND) || !existsSync(stamp) || readFileSync(stamp, "utf8") !== sum) {
    mkdirSync(BIN_DIR, { recursive: true })
    // Built aside and renamed: other test processes may be spawning the old one.
    const next = `${FAKE_BACKEND}.${process.pid}`
    const flags = ["--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"]
    const r = Bun.spawnSync([process.execPath, "build", ...flags, sources[0]!, "--outfile", next], { cwd: BIN_DIR })
    if (r.exitCode !== 0) throw new Error(`building the fake backend failed: ${r.stderr.toString()}`)
    renameSync(next, FAKE_BACKEND)
    writeFileSync(stamp, sum)
  }
  fakeBackendBuilt = true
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

/** Writes the one config row: every required column filled, then the ones that matter. */
const insertConfig = (db: Database, root: string, options: RootOptions) => {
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
    llm_host: "127.0.0.1",
    llm_port: 18000,
    ctx_size: options.ctxSize ?? 16384,
    ctx_mode: "explicit",
    parallel: options.parallel ?? "2",
    active_llm_model: selected[0],
    selected_llm_models: JSON.stringify(selected),
    selected_stt_models: "[]",
    selected_tts_models: "[]",
    selected_image_models: "[]",
    selected_video_models: "[]"
  })
  const names = Object.keys(values).filter((n) => columns.some((c) => c.name === n))
  db.query(`INSERT INTO config (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
    ...(names.map((n) => values[n]) as Array<string | number>)
  )
}

const insertKeys = (db: Database, keys: ReadonlyArray<Key>) => {
  const now = new Date().toISOString()
  for (const [i, k] of keys.entries()) {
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
}

// A CPU-only host has no automatic GPU backend: pin one so these tests don't depend on the hardware.
const pinCpuBackend = (db: Database, models: ReadonlyArray<string>) => {
  if (process.platform !== "linux") return
  for (const id of models) {
    db.query(
      "INSERT INTO model_backend_selections(model_id, device_id, backend_id, updated_at) VALUES (?, ?, ?, ?)"
    ).run(id, "fixture-device", "llama.cpp-cpu", new Date().toISOString())
  }
}

/** Sparse files at the catalog's sizes: the runtime checks an install by its files' sizes. */
const installModels = (root: string) => {
  const dir = join(root, "models", "llm")
  mkdirSync(dir, { recursive: true })
  for (const [file, size] of [
    ["Qwen_Qwen3.5-4B-Q4_K_M.gguf", 3013027808],
    ["Qwen3.8-27B-Q4_K_M.gguf", 17772537440]
  ] as const) {
    writeFileSync(join(dir, file), Buffer.alloc(4096))
    truncateSync(join(dir, file), size)
  }
}

/** A configured root with both models installed. */
export const makeRoot = (options: RootOptions = {}) => {
  const root = tempDir("lb-effect-")
  Effect.runSync(init(root))
  const path = join(root, "local-base.db")
  createDatabase(path)
  const db = new Database(path)
  insertConfig(db, root, options)
  insertKeys(db, options.keys ?? [])
  pinCpuBackend(db, options.selected ?? [MODEL])
  db.close()
  installModels(root)
  return { root, cleanup: () => removeDir(root) }
}

/** Whether port is free on loopback now. */
export const portFree = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const s = createServer()
    s.once("error", () => done(false))
    s.listen(port, "127.0.0.1", () => s.close(() => done(true)))
  })

/**
 * The first of count free loopback ports in a row. They lie below the ranges Linux and macOS use for outgoing
 * connections, so nothing takes one before the test listens on it, and off LocalBase's own defaults.
 */
export const freePort = async (count = 1): Promise<number> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const first = 11_000 + Math.floor(Math.random() * (7_000 - count))
    const free = await Promise.all(Array.from({ length: count }, (_, i) => portFree(first + i)))
    if (free.every(Boolean)) return first
  }
  throw new Error(`no ${count} free ports in a row`)
}

let nextPort = 23000 + Math.floor(Math.random() * 2000) * 2
/** Two free-ish ports: gateway and llama-server. */
export const ports = () => {
  nextPort += 2
  return { gateway: nextPort, llm: nextPort + 1 }
}

/** A mono 16-bit WAV of n samples: silence, unless sample gives each one. */
export const wav = (samples: number, rate = 16_000, sample?: (i: number) => number): Uint8Array => {
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + samples * 2, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(samples * 2, 40)
  const data = Int16Array.from({ length: samples }, (_, i) => sample?.(i) ?? 0)
  return Buffer.concat([header, new Uint8Array(data.buffer)])
}
