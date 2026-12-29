// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A real gateway for the browser checks: `local-base serve` on a scratch root, over the fake backends
 * and a fake memory host, with every model installed as a sparse file.
 */
import { Effect } from "effect"
import type { ChildProcess } from "node:child_process"
import { copyFileSync, linkSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { defaultConfig } from "../../src/conf/conf.ts"
import { init } from "../../src/root/root.ts"
import { saveConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { loadWithFormer } from "../catalog/former.ts"
import { ensureFakeBackend, REPO } from "../fixture.ts"
import { newGGUF, u32 } from "../gguf/builder.ts"
import { hasExited, type Processes, waitUntilServing } from "./processes.ts"

export const CHAT = "qwen3.5-4b-q4_k_m"
/** A chat model that reads pictures, which CHAT doesn't. */
export const SEEING = "qwen3.6-35b-a3b-iq4_nl_xl"
type Models = Record<"llm" | "stt" | "tts" | "image" | "video", Array<string>>
const NO_MODELS: Models = { llm: [], stt: [], tts: [], image: [], video: [] }
export const MODELS: Models = {
  llm: [
    CHAT,
    "qwen3.8-27b-q4_k_m",
    "qwen3-embedding-0.6b-q8_0",
    "qwen3-embedding-4b-q4_k_m",
    "clef-flash-q4_k_m",
    SEEING
  ],
  stt: ["whisper-base-q8_0"],
  tts: ["qwen3-tts-1.7b-base-q4_k_m"],
  image: ["dreamshaper-8-lcm", "juggernaut-xl-v9"],
  video: ["fastwan2.2-ti2v-5b-q6_k"]
}

const MAIN = join(REPO, "src/main.ts")
const GIB = 2 ** 30

/** The fake backend stands in for each of these; automatic selection never picks them. */
const FAKES = [
  {
    id: "fake-llama",
    executable: "llama-server",
    tasks: ["chat", "embeddings", "decision"],
    formats: ["gguf"],
    architectures: ["qwen3"],
    kind: "llm"
  },
  {
    id: "fake-sd",
    executable: "sd-server",
    tasks: ["image"],
    formats: ["gguf", "safetensors"],
    architectures: ["sd1"],
    kind: "image"
  },
  {
    id: "fake-tts",
    executable: "tts-server",
    tasks: ["speech"],
    formats: ["gguf"],
    architectures: ["qwen3-tts"],
    kind: "tts"
  },
  {
    id: "fake-whisper",
    executable: "whisper-server",
    tasks: ["transcription"],
    formats: ["ggml", "gguf"],
    architectures: ["whisper"],
    kind: "stt"
  }
] as const

export interface GatewayOptions {
  readonly processes: Processes
  readonly takePort: () => Promise<number>
  /** This gateway's own scratch directory. */
  readonly dir: string
  /** Where its fake backends go. */
  readonly bin: string
  readonly env?: Record<string, string>
  /** Starts with no models, as on the first run. */
  readonly withoutModels?: boolean
  /** `configure` refuses a saved video model where video can't run, which is everywhere but Apple Silicon. */
  readonly withoutVideo?: boolean
  /** Runs once the root exists, before the gateway starts. */
  readonly prepareRoot?: (root: string, cli: Cli) => Promise<void> | void
}

export type Cli = (...args: ReadonlyArray<string>) => Promise<string>

export interface Gateway {
  readonly base: string
  readonly root: string
  readonly logPath: string
  readonly keys: ReadonlyArray<string>
  /** Runs local-base against this root and returns what it printed; fails when it fails. */
  readonly cli: Cli
  readonly setAvailableMemory: (gib: number) => void
  /** Kills this gateway's backends of that name with SIGKILL and returns how many there were. */
  readonly killBackends: (executable: string) => Promise<number>
  /** Unloads model if it is loaded. */
  readonly unload: (model: string) => Promise<void>
  /** Asks the gateway to stop and returns its exit code, or null when it had to be killed. */
  readonly stop: () => Promise<number | null>
}

const linkFakeBackends = (bin: string) => {
  const fake = ensureFakeBackend()
  for (const { executable } of FAKES) {
    try {
      linkSync(fake, join(bin, executable))
    } catch (error) {
      // Linux often mounts /tmp apart from the checkout.
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
      copyFileSync(fake, join(bin, executable))
    }
  }
}

const defineFakeBackends = (root: string, bin: string) => {
  const dir = join(root, "backends.d")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const { id, executable, tasks, formats, architectures } of FAKES) {
    const definition = {
      schema: "localbase.backend/v1",
      id,
      name: `Fake ${executable}`,
      engine: "fake",
      adapter: `${executable}/v1`,
      tasks,
      capabilities: [],
      formats,
      architectures: { supported: architectures },
      platforms: [{ os: process.platform, arch: process.arch, accelerator: "cpu" }],
      automatic: false,
      launch: { command: join(bin, executable), args: [] }
    }
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(definition), { mode: 0o600 })
  }
}

/** Automatic backend selection reads the architecture from the file's header, and Chat what its template can do. */
const ggufHeader = () =>
  newGGUF(0, 3)
    .str("general.architecture")
    .put(u32(8))
    .str("qwen3")
    .str("qwen3.context_length")
    .put(u32(4), u32(262144))
    .kv(
      "tokenizer.chat_template",
      "{% for tool in tools %}{{ tool }}{% endfor %}{% if enable_thinking %}<think>{% endif %}"
    )
    .bytes()

/** What a model can be shown is read from its projector's header. */
const projectorHeader = () =>
  newGGUF(0, 2).kv("general.architecture", "clip").kv("clip.has_vision_encoder", true).bytes()

const createRoot = (dir: string, installed: Models) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* init(dir)
        const store = yield* Effect.acquireRelease(Store.open(root.db), (s) => Effect.ignore(s.close))
        const catalog = yield* loadWithFormer()
        const isEmpty = Object.values(installed).every((ids) => ids.length === 0)
        if (isEmpty) return (yield* store.createAPIKey("e2e", PERMISSIONS)).raw
        const config = defaultConfig(root.dir, 64, catalog)
        config.selected = installed
        config.active = Object.fromEntries(Object.entries(installed).map(([kind, ids]) => [kind, ids[0] ?? ""]))
        config.parallel = "1"
        config.allowExperimental = true
        yield* saveConfig(store, config)
        mkdirSync(root.catalogDir, { recursive: true, mode: 0o700 })
        for (const id of Object.values(installed).flat()) {
          const model = catalog.byId(id)!
          const models = root.modelsDir(model.kind)
          mkdirSync(models, { recursive: true, mode: 0o700 })
          for (const { filename, expectedSizeBytes } of model.artifacts) {
            const header = filename.includes("mmproj") ? projectorHeader() : ggufHeader()
            writeFileSync(join(models, filename), model.kind === "llm" ? header : "", { mode: 0o600 })
            truncateSync(join(models, filename), expectedSizeBytes)
          }
          // Without checksums no peak is recorded, so the fake's small footprint never replaces the
          // model's real demand and admission decides the same on every computer.
          const artifacts = model.artifacts.map(({ sourcePath, filename, expectedSizeBytes, role }) => ({
            sourcePath,
            filename,
            expectedSizeBytes,
            role
          }))
          writeFileSync(join(root.catalogDir, `${id}.json`), JSON.stringify({ modelId: id, artifacts }), {
            mode: 0o600
          })
        }
        return (yield* store.createAPIKey("e2e", PERMISSIONS)).raw
      })
    )
  )

/** None of the caller's LocalBase, telemetry, token or proxy settings, and no route off this computer. */
const scrubbedEnv = () => {
  const dropped = /^(LOCALBASE_|OTEL_|HF_|HOME$|(HTTP|HTTPS|NO)_PROXY$)/i
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !dropped.test(name)) env[name] = value
  }
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) env[name] = "http://127.0.0.1:9"
  for (const name of ["NO_PROXY", "no_proxy"]) env[name] = "127.0.0.1,localhost"
  return env
}

const writeHost = (path: string, availableGiB: number) => {
  const host = {
    capacityBytes: 64 * GIB,
    unified: true,
    gpuWorkingSetBytes: 48 * GIB,
    availableBytes: availableGiB * GIB,
    pressure: "normal"
  }
  writeFileSync(`${path}.next`, JSON.stringify(host), { mode: 0o600 })
  renameSync(`${path}.next`, path)
}

const management = (base: string, key: string, path: string, body?: unknown) =>
  fetch(`${base}/_localbase/${path}`, {
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
  })

const manage = async (base: string, key: string, path: string, body?: unknown) => {
  const answer = await management(base, key, path, body)
  const text = await answer.text()
  if (!answer.ok) throw new Error(`${path}: ${answer.status} ${text.slice(0, 300)}`)
  return text
}

/** Selects the fake backend for each model that automatic selection found none for on this computer. */
const chooseMissingBackends = async (base: string, key: string, installed: Models) => {
  for (const { id, kind } of FAKES) {
    for (const model of installed[kind]) {
      const { selection } = JSON.parse(await manage(base, key, `model-backend?model=${model}`)) as {
        readonly selection?: { readonly backendId?: string }
      }
      if (!selection?.backendId) await manage(base, key, "model-backend", { action: "set", model, backendId: id })
    }
  }
}

const stopGateway = async (child: ChildProcess) => {
  if (hasExited(child)) return child.exitCode
  const exited = new Promise<number | null>((done) => child.once("exit", done))
  child.kill("SIGTERM")
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000)
  const code = await exited
  clearTimeout(timer)
  return code
}

export const startGateway = async (options: GatewayOptions): Promise<Gateway> => {
  const { dir, bin, processes, takePort } = options
  const installed = options.withoutModels ? NO_MODELS : options.withoutVideo ? { ...MODELS, video: [] } : MODELS
  const hostFile = join(dir, "host.json")
  for (const path of [dir, bin]) mkdirSync(path, { recursive: true, mode: 0o700 })
  linkFakeBackends(bin)
  writeHost(hostFile, 48)
  for (const name of ["home", "run"]) mkdirSync(join(dir, name), { mode: 0o700 })
  const root = join(dir, "root")
  const key = await createRoot(root, installed)
  defineFakeBackends(root, bin)

  const env = {
    ...scrubbedEnv(),
    HOME: join(dir, "home"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    LOCALBASE_LAB_HOST_FILE: hostFile,
    LOCALBASE_CATALOG_FEED_URL: "off",
    LOCALBASE_COMPUTER_NAME: "Mac Studio",
    LOCALBASE_LLAMA_SERVER: join(bin, "llama-server"),
    LOCALBASE_SD_SERVER: join(bin, "sd-server"),
    LOCALBASE_TTS_SERVER: join(bin, "tts-server"),
    LOCALBASE_WHISPER_SERVER: join(bin, "whisper-server"),
    GGML_FAKE_DELAY_MS: "20",
    OTEL_SDK_DISABLED: "true",
    ...options.env
  }
  const cli: Cli = async (...args) => {
    const child = Bun.spawn([process.execPath, MAIN, "--root", root, "--non-interactive", ...args], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    if ((await child.exited) !== 0) throw new Error(`local-base ${args.join(" ")}: ${err}${out}`)
    return out
  }
  await options.prepareRoot?.(root, cli)

  const port = await takePort()
  const args = ["--root", root, "serve", "--host", "127.0.0.1", "--port", String(port), "--ctx-size", "8192"]
  for (const kind of Object.keys(installed)) args.push(`--${kind}-port`, String(await takePort()))
  const logPath = join(dir, "serve.log")
  const child = await processes.start(process.execPath, [MAIN, ...args], { env, logPath })
  const base = `http://127.0.0.1:${port}`
  await waitUntilServing(`${base}/health`, child, logPath)
  await chooseMissingBackends(base, key, installed)

  return {
    base,
    root,
    logPath,
    keys: [key],
    cli,
    setAvailableMemory: (gib) => writeHost(hostFile, gib),
    killBackends: async (executable) => {
      const table = await new Response(Bun.spawn(["ps", "-A", "-o", "pid=,command="]).stdout).text()
      const pids = table.split("\n").flatMap((line) => {
        const [, pid, command] = /^\s*(\d+) (\S+)/.exec(line) ?? []
        return command === join(bin, executable) ? [Number(pid)] : []
      })
      for (const pid of pids) process.kill(pid, "SIGKILL")
      return pids.length
    },
    unload: async (model) => {
      const answer = await management(base, key, `models/${model}/unload`, {})
      const text = await answer.text()
      if (!answer.ok && !text.includes("model_not_loaded")) throw new Error(`unloading ${model}: ${text}`)
    },
    stop: () => stopGateway(child)
  }
}

export const readLog = (gateway: Gateway) => readFileSync(gateway.logPath, "utf8")
