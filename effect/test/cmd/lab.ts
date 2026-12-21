// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The parts of Go's reliability lab (test/lab) the command tests use: a scratch root with a model of
 * every modality installed as sparse files, the Go fake backend under each runtime's name, and a real
 * `local-base serve` process on it, with a scrubbed environment, a fake memory host, and free ports.
 *
 * Everything is under the workspace directory the caller gives: the root, HOME, XDG_RUNTIME_DIR, the
 * fake binaries' links and the log. Nothing reaches the user's root or service.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import * as net from "node:net"
import { join, resolve } from "node:path"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { loadWithFormer } from "../../src/catalog/catalog.ts"
import { defaultConfig } from "../../src/conf/conf.ts"
import * as root from "../../src/root/root.ts"
import { saveConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { writeGGUF } from "../models/helpers.ts"
import { run } from "./harness.ts"

export const CHAT_SMALL = "qwen3.5-4b-q4_k_m"
export const CHAT_LARGE = "qwen3.8-27b-q4_k_m"
export const EMBEDDING = "qwen3-embedding-0.6b-q8_0"
export const DECISION = "clef-flash-q4_k_m"
export const STT = "whisper-base-q8_0"
export const TTS = "qwen3-tts-1.7b-base-q4_k_m"
export const IMAGE = "dreamshaper-8-lcm"

export const EDIT = "juggernaut-xl-v9"
const FIXTURE_MODELS = [CHAT_SMALL, CHAT_LARGE, EMBEDDING, DECISION, STT, TTS, IMAGE]

/** The lab's backend for each model, used only where automatic selection found none. */
const LAB_BACKEND_FOR: Record<string, string> = {
  [CHAT_SMALL]: "lab-llama",
  [CHAT_LARGE]: "lab-llama",
  [EMBEDDING]: "lab-llama",
  [DECISION]: "lab-llama",
  [IMAGE]: "lab-sd",
  [EDIT]: "lab-sd",
  [TTS]: "lab-tts",
  [STT]: "lab-whisper"
}

const MAIN = resolve(import.meta.dir, "../../src/main.ts")
const GIB = 2 ** 30

/** Whether port is free on loopback now. */
const portFree = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const s = net.createServer()
    s.once("error", () => done(false))
    s.listen(port, "127.0.0.1", () => s.close(() => done(true)))
  })

/** A port the system says is free. */
const freePort = (): Promise<number> =>
  new Promise((done) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port // listening on TCP: an AddressInfo
      s.close(() => done(port))
    })
  })

/** testutil.FreeRun: n free ports in a row, or undefined. */
export const freeRun = async (n: number): Promise<number | undefined> => {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 30000 + Math.floor(Math.random() * 25000)
    let all = true
    for (let i = 0; i < n && all; i++) all = await portFree(base + i)
    if (all) return base
  }
  return undefined
}

/** The fake backend under each runtime's executable name, in dir (Go's Workspace.Build). */
const linkFakes = (dir: string): string => {
  const fake = ensureFakeBackend()
  fs.mkdirSync(dir, { recursive: true })
  for (const name of ["llama-server", "sd-server", "tts-server", "whisper-server"]) {
    const dest = join(dir, name)
    try {
      fs.linkSync(fake, dest)
    } catch (error) {
      // Linux often mounts /tmp separately from the checkout.
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
      fs.copyFileSync(fake, dest, fs.constants.COPYFILE_EXCL)
    }
  }
  return dir
}

/** writeLabBackends: the fake backends for this platform, out of automatic selection. */
const writeLabBackends = (rootDir: string, bin: string) => {
  const dir = join(rootDir, "backends.d")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const arch = process.arch === "x64" ? "x64" : process.arch
  const platform = [{ os: process.platform, arch, accelerator: "cpu" }]
  for (const [id, adapter, executable, tasks, formats, archs] of [
    ["lab-llama", "llama-server/v1", "llama-server", ["chat", "embeddings", "decision"], ["gguf"], ["qwen3"]],
    ["lab-sd", "sd-server/v1", "sd-server", ["image"], ["gguf", "safetensors"], ["sd1", "sdxl"]],
    ["lab-tts", "tts-server/v1", "tts-server", ["speech"], ["gguf"], ["qwen3-tts"]],
    ["lab-whisper", "whisper-server/v1", "whisper-server", ["transcription"], ["ggml", "gguf"], ["whisper"]]
  ] as const) {
    const def = {
      schema: "localbase.backend/v1",
      id,
      name: "Lab " + executable,
      engine: "lab-fake",
      adapter,
      tasks,
      capabilities: [],
      formats,
      architectures: { supported: archs },
      platforms: platform,
      automatic: false,
      launch: { command: join(bin, executable), args: [] }
    }
    fs.writeFileSync(join(dir, `${id}.json`), JSON.stringify(def, null, 2), { mode: 0o600 })
  }
}

/** writeFixture: the configuration, the models, catalog patches and the keys. */
const writeFixture = (dir: string, edit = false) =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const r = yield* root.init(dir)
        const st = yield* Effect.acquireRelease(Store.open(r.db), (s) => Effect.ignore(s.close))
        const cat = yield* loadWithFormer()
        const cfg = defaultConfig(r.dir, 64, cat)
        cfg.selected = {
          llm: [CHAT_SMALL, CHAT_LARGE, EMBEDDING, DECISION],
          stt: [STT],
          tts: [TTS],
          image: edit ? [IMAGE, EDIT] : [IMAGE],
          video: []
        }
        cfg.active = { llm: CHAT_SMALL, stt: STT, tts: TTS, image: IMAGE, video: "" }
        cfg.parallel = "1"
        cfg.allowExperimental = true
        yield* saveConfig(st.sql, cfg)
        fs.mkdirSync(r.catalogDir, { recursive: true, mode: 0o700 })
        for (const id of edit ? [...FIXTURE_MODELS, EDIT] : FIXTURE_MODELS) {
          const spec = cat.byId(id)
          if (spec === undefined) return yield* Effect.die(new Error(`no catalog entry ${id}`))
          const models = r.modelsDir(spec.kind)
          fs.mkdirSync(models, { recursive: true, mode: 0o700 })
          const arts = []
          for (const a of spec.artifacts) {
            const path = join(models, a.filename)
            if (spec.kind === "llm" && a.role === "primary") {
              // Automatic backend selection reads the GGUF header.
              writeGGUF(
                path,
                { "general.architecture": "qwen3", "general.file_type": 15, "qwen3.context_length": 262144 },
                4096
              )
            }
            if (!fs.existsSync(path)) fs.writeFileSync(path, "", { mode: 0o600 })
            fs.truncateSync(path, a.expectedSizeBytes)
            arts.push({
              sourcePath: a.sourcePath,
              filename: a.filename,
              expectedSizeBytes: a.expectedSizeBytes,
              role: a.role
            })
          }
          fs.writeFileSync(
            join(r.catalogDir, `${id}.json`),
            JSON.stringify({ modelId: id, artifacts: arts }, null, 2),
            {
              mode: 0o600
            }
          )
        }
        fs.writeFileSync(join(r.dir, "catalog-feed.json"), `{"url":null}`, { mode: 0o600 })
        const scopes = [
          "inference:chat",
          "inference:embeddings",
          "inference:decision",
          "inference:image",
          "inference:video",
          "inference:speech",
          "inference:transcription",
          "models:read"
        ]
        const user = yield* st.createAPIKey("lab", scopes)
        const admin = yield* st.createAPIKey("lab-admin", PERMISSIONS)
        return { user: user.raw, admin: admin.raw }
      })
    )
  )

export interface LabOptions {
  readonly edit?: boolean
  readonly ctxSize?: number
  /** --runtime-port-base instead of a port flag per runtime. */
  readonly runtimePortBase?: number
}

export interface Gateway {
  readonly root: string
  readonly base: string
  readonly logPath: string
  readonly keys: { readonly user: string; readonly admin: string }
  /** SIGTERM, then SIGKILL after graceMs; the exit code. */
  readonly stop: (graceMs?: number) => Promise<number | null>
  /** The JSON events serve printed (a foreground gateway mirrors each). */
  readonly events: () => ReadonlyArray<Record<string, unknown>>
}

/** Workspace.Start: a fixture root in dir and a gateway on it, once it answers /health. */
export const start = async (dir: string, o: LabOptions = {}): Promise<Gateway> => {
  fs.mkdirSync(join(dir, "home"), { recursive: true, mode: 0o700 })
  fs.mkdirSync(join(dir, "run"), { recursive: true, mode: 0o700 })
  const bin = linkFakes(join(dir, "bin"))
  const hostFile = join(dir, "host.json")
  fs.writeFileSync(
    hostFile,
    JSON.stringify({
      capacityBytes: 64 * GIB,
      unified: true,
      gpuWorkingSetBytes: 48 * GIB,
      availableBytes: 48 * GIB,
      pressure: "normal"
    }),
    { mode: 0o600 }
  )
  const rootDir = join(dir, "root")
  const keys = await writeFixture(rootDir, o.edit)
  writeLabBackends(rootDir, bin)
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const args = [
    "--root",
    rootDir,
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--inference-queue-capacity",
    "16",
    "--inference-queue-timeout-ms",
    "60000"
  ]
  if (o.runtimePortBase !== undefined) args.push("--runtime-port-base", String(o.runtimePortBase))
  else {
    for (const name of ["llm", "stt", "tts", "image", "video"]) args.push(`--${name}-port`, String(await freePort()))
  }
  if (o.ctxSize !== undefined) args.push("--ctx-size", String(o.ctxSize))
  // A scrubbed environment: none of the caller's LocalBase, telemetry, token or proxy settings, a
  // scratch home, and no route off this machine.
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    const up = k.toUpperCase()
    if (k.startsWith("LOCALBASE_") || k.startsWith("OTEL_") || up.startsWith("HF_")) continue
    if (["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "HOME"].includes(up)) continue
    env[k] = v
  }
  Object.assign(env, {
    HOME: join(dir, "home"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    LOCALBASE_ROOT: rootDir,
    LOCALBASE_LAB_HOST_FILE: hostFile,
    LOCALBASE_CATALOG_FEED_URL: "off",
    LOCALBASE_LLAMA_SERVER: join(bin, "llama-server"),
    LOCALBASE_SD_SERVER: join(bin, "sd-server"),
    LOCALBASE_TTS_SERVER: join(bin, "tts-server"),
    LOCALBASE_WHISPER_SERVER: join(bin, "whisper-server"),
    FAKE_DELAY_MS: "0",
    OTEL_SDK_DISABLED: "true",
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    https_proxy: "http://127.0.0.1:9",
    http_proxy: "http://127.0.0.1:9",
    no_proxy: "127.0.0.1,localhost"
  })
  const logPath = join(dir, "serve.log")
  const log = fs.openSync(logPath, "a", 0o600)
  const proc = Bun.spawn(["bun", MAIN, ...args], { env, stdout: log, stderr: log, stdin: "ignore" })
  fs.closeSync(log)
  const stop = async (graceMs = 30_000): Promise<number | null> => {
    if (proc.exitCode !== null || proc.signalCode !== null) return proc.exitCode
    proc.kill("SIGTERM")
    const timer = setTimeout(() => proc.kill("SIGKILL"), graceMs)
    const code = await proc.exited
    clearTimeout(timer)
    return code
  }
  const events = () =>
    fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .flatMap((l): Array<Record<string, unknown>> => {
        if (!l.startsWith("{")) return []
        try {
          const e: unknown = JSON.parse(l)
          return typeof e === "object" && e !== null && "eventName" in e ? [e as Record<string, unknown>] : [] // a JSON object
        } catch {
          return []
        }
      })
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      const r = await fetch(`${base}/health`)
      if (r.status === 200) break
    } catch {
      // not yet
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`gateway exited during startup: ${fs.readFileSync(logPath, "utf8")}`)
    }
    if (Date.now() > deadline) {
      await stop(1000)
      throw new Error(`gateway not healthy after 60s: ${fs.readFileSync(logPath, "utf8")}`)
    }
    await Bun.sleep(50)
  }
  const g: Gateway = { root: rootDir, base, logPath, keys, stop, events }
  try {
    await chooseBackends(g, o.edit)
  } catch (e) {
    await stop(5000)
    throw e
  }
  return g
}

/** chooseBackends: the lab backend for each fixture model automatic selection found none for. */
const chooseBackends = async (g: Gateway, edit = false) => {
  const auth = { authorization: `Bearer ${g.keys.admin}` }
  for (const id of edit ? [...FIXTURE_MODELS, EDIT] : FIXTURE_MODELS) {
    const r = await fetch(`${g.base}/_localbase/model-backend?model=${id}`, { headers: auth })
    const text = await r.text()
    if (r.status !== 200) throw new Error(`reading the backend of ${id}: ${r.status} ${text.slice(0, 300)}`)
    const got = JSON.parse(text) as { selection?: { backendId?: string } } // the endpoint's JSON
    const fallback = LAB_BACKEND_FOR[id]
    if ((got.selection?.backendId ?? "") !== "" || fallback === undefined) continue
    const set = await fetch(`${g.base}/_localbase/model-backend`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ action: "set", model: id, backendId: fallback })
    })
    if (set.status !== 200) {
      throw new Error(`choosing ${fallback} for ${id}: ${set.status} ${(await set.text()).slice(0, 300)}`)
    }
  }
}

/** A mono 16 kHz silence of n samples, enough for a transcription request to pass validation. */
export const wav = (samples: number): Uint8Array => {
  const data = samples * 2
  const b = new Uint8Array(44 + data)
  const v = new DataView(b.buffer)
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[at + i] = s.charCodeAt(i)
  }
  text(0, "RIFF")
  v.setUint32(4, 36 + data, true)
  text(8, "WAVEfmt ")
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  text(36, "data")
  v.setUint32(40, data, true)
  return b
}

/** The requests that bring up a runtime of every modality but video; each must answer 200. */
export const exerciseEveryModality = async (g: Gateway) => {
  const auth = { authorization: `Bearer ${g.keys.user}` }
  for (const [path, body] of [
    ["/v1/chat/completions", { model: CHAT_SMALL, messages: [{ role: "user", content: "hi" }] }],
    ["/v1/images/generations", { model: IMAGE, prompt: "a boat", n: 1, size: "512x512" }],
    ["/v1/audio/speech", { model: TTS, input: "hello there", voice: "default" }]
  ] as const) {
    const r = await fetch(g.base + path, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body)
    })
    const text = await r.text()
    if (r.status !== 200) throw new Error(`${path}: ${r.status} ${text.slice(0, 300)}`)
  }
  const form = new FormData()
  form.set("model", STT)
  form.set("file", new Blob([wav(8000)], { type: "audio/wav" }), "a.wav")
  const r = await fetch(g.base + "/v1/audio/transcriptions", { method: "POST", headers: auth, body: form })
  const text = await r.text()
  if (r.status !== 200) throw new Error(`transcription: ${r.status} ${text.slice(0, 300)}`)
}
