// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A real gateway for the command tests: a scratch root with a model of every modality installed as sparse
 * files, the fake backend under each runtime's name, and `local-base serve` on it, with a scrubbed
 * environment, a fake memory host and free ports.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { defaultConfig } from "../../src/conf/conf.ts"
import * as root from "../../src/root/root.ts"
import { saveConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { loadWithFormer } from "../catalog/former.ts"
import { ensureFakeBackend, freePort, REPO, wav } from "../fixture.ts"
import { writeGGUF } from "../gguf/builder.ts"
import { run } from "./harness.ts"

export const CHAT_SMALL = "qwen3.5-4b-q4_k_m"
export const CHAT_LARGE = "qwen3.8-27b-q4_k_m"
export const EMBEDDING = "qwen3-embedding-0.6b-q8_0"
export const DECISION = "clef-flash-q4_k_m"
export const STT = "whisper-base-q8_0"
export const TTS = "qwen3-tts-1.7b-base-q4_k_m"
export const IMAGE = "dreamshaper-8-lcm"
export const EDIT = "juggernaut-xl-v9"

/** The lab's backend for each model, used only where automatic selection found none. */
const LAB_BACKEND_FOR: Record<string, string> = {
  ...Object.fromEntries([CHAT_SMALL, CHAT_LARGE, EMBEDDING, DECISION].map((id) => [id, "lab-llama"])),
  ...{ [IMAGE]: "lab-sd", [EDIT]: "lab-sd", [TTS]: "lab-tts", [STT]: "lab-whisper" }
}

const RUNTIMES = [
  ["lab-llama", "llama-server", ["chat", "embeddings", "decision"], ["gguf"], ["qwen3"]],
  ["lab-sd", "sd-server", ["image"], ["gguf", "safetensors"], ["sd1", "sdxl"]],
  ["lab-tts", "tts-server", ["speech"], ["gguf"], ["qwen3-tts"]],
  ["lab-whisper", "whisper-server", ["transcription"], ["ggml", "gguf"], ["whisper"]]
] as const

const HOST = {
  capacityBytes: 64 * 2 ** 30,
  unified: true,
  gpuWorkingSetBytes: 48 * 2 ** 30,
  availableBytes: 48 * 2 ** 30,
  pressure: "normal"
}

/** The fake backend under each runtime's executable name, in dir. */
const linkFakes = (dir: string) => {
  fs.mkdirSync(dir, { recursive: true })
  for (const [, name] of RUNTIMES) {
    try {
      fs.linkSync(ensureFakeBackend(), join(dir, name))
    } catch (error) {
      // Linux often mounts /tmp separately from the checkout.
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
      fs.copyFileSync(ensureFakeBackend(), join(dir, name))
    }
  }
}

const writePrivate = (dir: string, name: string, value: unknown) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 })
}

/** The fake backends for this platform, out of automatic selection. */
const writeLabBackends = (rootDir: string, bin: string) => {
  for (const [id, executable, tasks, formats, supported] of RUNTIMES)
    writePrivate(join(rootDir, "backends.d"), `${id}.json`, {
      ...{ schema: "localbase.backend/v1", id, name: `Lab ${executable}`, engine: "lab-fake", capabilities: [] },
      ...{ adapter: `${executable}/v1`, tasks, formats, architectures: { supported }, automatic: false },
      platforms: [{ os: process.platform, arch: process.arch, accelerator: "cpu" }],
      launch: { command: join(bin, executable), args: [] }
    })
}

/** The configuration, the models' files and the keys. */
const writeRoot = (dir: string, images: ReadonlyArray<string>) =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const r = yield* root.init(dir)
        const st = yield* Effect.acquireRelease(Store.open(r.db), (s) => Effect.ignore(s.close))
        const cat = yield* loadWithFormer()
        const chats = [CHAT_SMALL, CHAT_LARGE, EMBEDDING, DECISION]
        yield* saveConfig(st.sql, {
          ...defaultConfig(r.dir, 64, cat),
          selected: { llm: chats, stt: [STT], tts: [TTS], image: [...images], video: [] },
          active: { llm: CHAT_SMALL, stt: STT, tts: TTS, image: IMAGE, video: "" },
          parallel: "1",
          allowExperimental: true
        })
        for (const modelId of [...chats, STT, TTS, ...images]) {
          const spec = cat.byId(modelId)!
          const models = r.modelsDir(spec.kind)
          fs.mkdirSync(models, { recursive: true, mode: 0o700 })
          for (const a of spec.artifacts) {
            const path = join(models, a.filename)
            // Automatic backend selection reads the GGUF header.
            const header = { "general.architecture": "qwen3", "general.file_type": 15, "qwen3.context_length": 262144 }
            if (spec.kind === "llm" && a.role === "primary") writeGGUF(path, header, 4096)
            else fs.writeFileSync(path, "", { mode: 0o600 })
            fs.truncateSync(path, a.expectedSizeBytes)
          }
          const artifacts = spec.artifacts.map(({ sourcePath, filename, expectedSizeBytes, role }) => ({
            ...{ sourcePath, filename, expectedSizeBytes, role }
          }))
          writePrivate(r.catalogDir, `${modelId}.json`, { modelId, artifacts })
        }
        writePrivate(r.dir, "catalog-feed.json", { url: null })
        const scopes = [...PERMISSIONS].filter((p) => p.startsWith("inference:") || p === "models:read")
        const user = yield* st.createAPIKey("lab", scopes)
        const admin = yield* st.createAPIKey("lab-admin", PERMISSIONS)
        return { user: user.raw, admin: admin.raw }
      })
    )
  )

/**
 * This process's environment without its LocalBase, telemetry, token or proxy settings, on a scratch home, with
 * no route off this machine.
 */
const labEnvironment = (dir: string, rootDir: string, bin: string): Record<string, string> => {
  const dropped = /^(LOCALBASE_|OTEL_|HF_|HTTPS?_PROXY$|NO_PROXY$|HOME$)/i
  const kept = Object.entries(process.env).filter(([k, v]) => v !== undefined && !dropped.test(k))
  const proxies = {
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost"
  }
  return {
    ...(Object.fromEntries(kept) as Record<string, string>),
    ...proxies,
    ...Object.fromEntries(Object.entries(proxies).map(([k, v]) => [k.toLowerCase(), v])),
    ...Object.fromEntries(
      RUNTIMES.map(([, exe]) => [`LOCALBASE_${exe.replace("-", "_").toUpperCase()}`, join(bin, exe)])
    ),
    HOME: join(dir, "home"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    LOCALBASE_ROOT: rootDir,
    LOCALBASE_LAB_HOST_FILE: join(dir, "host.json"),
    LOCALBASE_CATALOG_FEED_URL: "off",
    GGML_FAKE_DELAY_MS: "0",
    OTEL_SDK_DISABLED: "true"
  }
}

interface Keys {
  readonly user: string
  readonly admin: string
}

export interface Gateway {
  readonly root: string
  readonly base: string
  readonly keys: Keys
  readonly pid: number
  /** SIGTERM, then SIGKILL after 30 s; the exit code. */
  readonly stop: () => Promise<number | null>
  /** The JSON events serve printed (a foreground gateway mirrors each). */
  readonly events: () => ReadonlyArray<Record<string, unknown>>
}

export interface ServeOptions {
  readonly port?: number
  /** The first of the runtimes' ports. */
  readonly runtimePortBase?: number
  readonly env?: Record<string, string>
}

const pathsIn = (dir: string) => ({
  bin: join(dir, "bin"),
  rootDir: join(dir, "root"),
  logPath: join(dir, "serve.log")
})

/** A root in dir and a gateway on it, once it answers /health. */
export const start = async (dir: string, o: ServeOptions & { edit?: boolean } = {}): Promise<Gateway> => {
  const { bin, rootDir } = pathsIn(dir)
  for (const name of ["home", "run"]) fs.mkdirSync(join(dir, name), { recursive: true, mode: 0o700 })
  linkFakes(bin)
  writePrivate(dir, "host.json", HOST)
  const images = o.edit === true ? [IMAGE, EDIT] : [IMAGE]
  const keys = await writeRoot(rootDir, images)
  writeLabBackends(rootDir, bin)
  const g = await serve(dir, keys, o)
  try {
    for (const id of [CHAT_SMALL, CHAT_LARGE, EMBEDDING, DECISION, STT, TTS, ...images]) await ensureBackend(g, id)
    return g
  } catch (e) {
    await g.stop()
    throw e
  }
}

/** A gateway on the root that {@link start} made in dir, once it answers /health. */
export const serve = async (dir: string, keys: Keys, o: ServeOptions = {}): Promise<Gateway> => {
  const { bin, rootDir, logPath } = pathsIn(dir)
  const port = o.port ?? freePort()
  const base = `http://127.0.0.1:${port}`
  const flags = `--host 127.0.0.1 --port ${port} --runtime-port-base ${o.runtimePortBase ?? freePort(5)} --ctx-size 8192`
  const log = fs.openSync(logPath, "a", 0o600)
  const proc = Bun.spawn(
    [process.execPath, join(REPO, "src/main.ts"), "--root", rootDir, "serve", ...flags.split(" ")],
    { env: { ...labEnvironment(dir, rootDir, bin), ...o.env }, stdout: log, stderr: log, stdin: "ignore" }
  )
  fs.closeSync(log)
  const running = () => proc.exitCode === null && proc.signalCode === null
  const stop = async () => {
    if (!running()) return proc.exitCode
    proc.kill("SIGTERM")
    const timer = setTimeout(() => proc.kill("SIGKILL"), 30_000)
    const code = await proc.exited
    clearTimeout(timer)
    return code
  }
  const events = () =>
    fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("{") && l.includes('"eventName"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  const healthy = () =>
    fetch(`${base}/health`).then(
      (r) => r.status === 200,
      () => false
    )
  const g: Gateway = { root: rootDir, base, keys, pid: proc.pid, stop, events }
  try {
    for (const deadline = Date.now() + 60_000; !(await healthy()); await Bun.sleep(50))
      if (!running() || Date.now() > deadline)
        throw new Error(`the gateway did not start: ${fs.readFileSync(logPath, "utf8")}`)
    return g
  } catch (e) {
    await stop()
    throw e
  }
}

/** An answer that must be a 200. */
const expectOK = async (what: string, asked: Promise<Response>): Promise<string> => {
  const r = await asked
  const text = await r.text()
  if (r.status !== 200) throw new Error(`${what}: ${r.status} ${text.slice(0, 300)}`)
  return text
}

/** Chooses the lab's backend for the model when automatic selection found none. */
const ensureBackend = async (g: Gateway, model: string) => {
  const url = `${g.base}/_localbase/model-backend`
  const headers = { authorization: `Bearer ${g.keys.admin}`, "content-type": "application/json" }
  const chosen = JSON.parse(await expectOK(model, fetch(`${url}?model=${model}`, { headers }))) as {
    selection?: { backendId?: string }
  }
  if ((chosen.selection?.backendId ?? "") !== "") return
  const body = JSON.stringify({ action: "set", model, backendId: LAB_BACKEND_FOR[model] })
  await expectOK(model, fetch(url, { method: "POST", headers, body }))
}

/** The requests that bring up a runtime of every modality but video; each must answer 200. */
export const exerciseEveryModality = async (g: Gateway) => {
  const auth = { authorization: `Bearer ${g.keys.user}` }
  for (const [path, body] of [
    ["/v1/chat/completions", { model: CHAT_SMALL, messages: [{ role: "user", content: "hi" }] }],
    ["/v1/images/generations", { model: IMAGE, prompt: "a boat", n: 1, size: "512x512" }],
    ["/v1/audio/speech", { model: TTS, input: "hello there", voice: "default" }]
  ] as const) {
    const headers = { ...auth, "content-type": "application/json" }
    await expectOK(path, fetch(g.base + path, { method: "POST", headers, body: JSON.stringify(body) }))
  }
  const form = new FormData()
  form.set("model", STT)
  form.set("file", new Blob([wav(8000)], { type: "audio/wav" }), "a.wav")
  const path = "/v1/audio/transcriptions"
  await expectOK(path, fetch(g.base + path, { method: "POST", headers: auth, body: form }))
}
