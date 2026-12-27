// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Runs a real model of every kind through a real gateway on this Mac, on a throwaway data directory.
 *
 *   bun test/platform/models-check.ts [--models <dir>] [--video] [--port 28200]
 *
 * It downloads about 15 GB, and 10 GB more with --video. --models names a `models` directory, such as
 * ~/.local/share/local-base/models, whose files are cloned instead. It never writes there. What the
 * models made is kept for you to look at and listen to.
 */
import * as fs from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import type { Spec } from "../../src/catalog/spec.ts"
import { groupAlive } from "../../src/runtime/survivors.ts"
import { hasExited, waitUntilServing, watchedProcesses } from "../browser/processes.ts"
import { REPO } from "../fixture.ts"
import { endRun, tempDir } from "../tempDirs.ts"

const CHAT = "qwen3.5-4b-q4_k_m"
const VISION = "smolvlm"
const EMBEDDINGS = "qwen3-embedding-0.6b-q8_0"
const DECISIONS = "clef-flash-q4_k_m"
const TRANSCRIPTION = "whisper-base-q8_0"
const SPEECH = "qwen3-tts-1.7b-base-q4_k_m"
const KOKORO = "kokoro-82m-v1.0-q8"
const IMAGE = "dreamshaper-8-lcm"
const VIDEO = "fastwan2.2-ti2v-5b-q6_k"

const VISION_REPO = "hf:ggml-org/SmolVLM-500M-Instruct-GGUF"
const VISION_FILE = "SmolVLM-500M-Instruct-Q8_0.gguf"
const SENTENCE = "The quick brown fox jumps over the lazy dog."
const GIB = 2 ** 30
const SPARE_DISK = 25 * GIB
/** Above what a gateway in daily use on this Mac keeps, so this one gives way first. */
const RESERVE_GIB = 12

const { values: options } = parseArgs({
  options: {
    models: { type: "string" },
    video: { type: "boolean", default: false },
    port: { type: "string", default: "28200" }
  }
})
const port = Number(options.port)
const base = `http://127.0.0.1:${port}`
const PORTS = { llm: port + 10, stt: port + 11, tts: port + 12, image: port + 13, video: port + 14 }
type Runtime = keyof typeof PORTS

const scratch = tempDir("localbase-models-check-")
const root = join(scratch, "root")
const made = fs.mkdtempSync("/tmp/localbase-models-check-output-")
const log = join(made, "gateway.log")
const memoryFile = join(scratch, "memory.json")
const binary = join(scratch, "bin", "local-base")
const processes = watchedProcesses(scratch)
const env = { ...process.env, HOME: join(scratch, "home") } as Record<string, string>

const rows: Array<{ kind: string; check: string; result: string; seconds: string; detail: string }> = []
const check = async (kind: string, what: string, run: () => Promise<string>) => {
  const started = Date.now()
  const [result, detail] = await run().then(
    (detail) => ["ok", detail] as const,
    (e: unknown) => ["FAIL", e instanceof Error ? e.message : String(e)] as const
  )
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  rows.push({ kind, check: what, result, seconds, detail: detail.replace(/\s+/g, " ").slice(0, 110) })
  console.log(`${result.padEnd(4)} ${kind}: ${what} (${seconds} s) ${detail}`)
}

const expect = (holds: boolean, otherwise: string) => {
  if (!holds) throw new Error(otherwise)
}

const until = async (what: string, holds: () => boolean | Promise<boolean>, seconds = 30) => {
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await Bun.sleep(100)) {
    if (await holds()) return
  }
  throw new Error(`${what} did not happen in ${seconds} s`)
}

const cli = async (...args: ReadonlyArray<string>) => {
  const p = Bun.spawn([binary, "--root", root, "--json", ...args], { env, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited])
  if (code !== 0) throw new Error(`local-base ${args.join(" ")}: ${out}${err}`)
  return JSON.parse(out.slice(out.lastIndexOf('{"data"'))).data
}

const freeDisk = () => {
  const { bavail, bsize } = fs.statfsSync(scratch)
  return bavail * bsize
}

const spec = (id: string): Spec => {
  const file = fs.globSync(`assets/catalog/*/${id}.json`, { cwd: REPO })[0]
  if (file === undefined) throw new Error(`${id} is not in the catalog`)
  return JSON.parse(fs.readFileSync(join(REPO, file), "utf8"))
}

const install = (id: string) =>
  check("install", id, async () => {
    const { kind, artifacts } = spec(id)
    const dir = join(root, "models", kind)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const missing = artifacts.filter(({ filename }) => {
      const have = options.models === undefined ? "" : join(options.models, kind, filename)
      if (!fs.existsSync(have)) return true
      fs.copyFileSync(have, join(dir, filename), fs.constants.COPYFILE_FICLONE_FORCE)
      return false
    })
    const bytes = missing.reduce((sum, a) => sum + (a.expectedSizeBytes ?? 0), 0)
    expect(freeDisk() - bytes > SPARE_DISK, "it would leave less than 25 GiB of disk free")
    await cli("models", "install", id)
    return `${(bytes / GIB).toFixed(1)} GiB downloaded`
  })

let key = ""
const send = (path: string, body?: object | FormData, init: RequestInit = {}) =>
  fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    body: body instanceof FormData ? body : JSON.stringify(body),
    headers: {
      authorization: `Bearer ${key}`,
      ...(body instanceof FormData ? {} : { "content-type": "application/json" })
    },
    ...init
  })

const answered = async (response: Response | Promise<Response>) => {
  const r = await response
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  return r
}
const json = async (response: Promise<Response>) => (await answered(response)).json() as Promise<any>
const said = (content: unknown) => [{ role: "user", content }]

const backend = (runtime: Runtime) => {
  const dir = join(root, "runtime", "backends")
  const file = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f.startsWith(`${runtime}-`)) : undefined
  return file === undefined ? undefined : (JSON.parse(fs.readFileSync(join(dir, file), "utf8")) as { pid: number })
}

const running = (runtime: Runtime) => {
  const found = backend(runtime)
  if (found === undefined) throw new Error(`no ${runtime} backend is running`)
  return found.pid
}

const unload = async (model: string, runtime: Runtime) => {
  await json(send(`/_localbase/models/${model}/unload`, {}))
  await until(`the ${runtime} backend's exit`, () => backend(runtime) === undefined)
}

const withoutSecret = async (runtime: Runtime, path: string) => {
  running(runtime)
  return (await fetch(`http://127.0.0.1:${PORTS[runtime]}${path}`, { method: "POST", body: "{}" })).status
}
const refusesStrangers = (runtime: Runtime, path: string, refusal: 401 | 404) =>
  check(runtime, "refuses a request without its secret", async () => {
    const status = await withoutSecret(runtime, path)
    expect(status === refusal, `${path} answered ${status}`)
    return `${path} answers ${status}`
  })
const knownOpen = (runtime: Runtime, path: string) =>
  check(runtime, "is still open, as docs/internals/threat-model.md says", async () => {
    const status = await withoutSecret(runtime, path)
    expect(status === 400, `${path} answered ${status}: if it asks for a key now, use refusesStrangers here`)
    return `${path} answers ${status}`
  })

const stream = async (body: object, signal?: AbortSignal) => {
  const r = await answered(send("/v1/chat/completions", { ...body, stream: true }, signal ? { signal } : {}))
  return r.body!.pipeThrough(new TextDecoderStream()).getReader()
}
const ESSAY = { model: CHAT, max_tokens: 3000, messages: said("Write a very long story about the sea.") }

const words = (text: string): Array<string> => text.toLowerCase().match(/[a-z]+/g) ?? []
const transcribe = async (wav: Uint8Array<ArrayBuffer>) => {
  const form = new FormData()
  form.set("model", TRANSCRIPTION)
  form.set("file", new File([wav], "speech.wav"))
  return (await json(send("/v1/audio/transcriptions", form))).text as string
}

const chat = async () => {
  await check("chat", "a plain answer, model load included", async () => {
    const body = { model: CHAT, max_tokens: 2000, messages: said("What is the capital of France?") }
    const { content } = (await json(send("/v1/chat/completions", body))).choices[0].message
    expect(/Paris/.test(content), `it said ${content}`)
    return content
  })
  await check("chat", "streaming", async () => {
    const reader = await stream({ ...ESSAY, max_tokens: 64 })
    let events = 0
    let text = ""
    for (let r = await reader.read(); !r.done; r = await reader.read()) (events++, (text += r.value))
    expect(events > 5 && text.includes("[DONE]"), `${events} reads, ending ${text.slice(-60)}`)
    return `${events} reads`
  })
  await check("chat", "cancelling frees the model", async () => {
    const cancel = new AbortController()
    const reader = await stream(ESSAY, cancel.signal)
    await reader.read()
    const busy = await send(`/_localbase/models/${CHAT}/unload?wait=false`, {})
    expect(busy.status === 409, `the model was not busy: ${busy.status}`)
    cancel.abort()
    await until("a free model", async () => (await send(`/_localbase/models/${CHAT}/unload?wait=false`, {})).ok, 5)
    return "idle and unloaded within 5 s"
  })
  await check("chat", "a tool call", async () => {
    const parameters = { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
    const tools = [{ type: "function", function: { name: "get_weather", description: "Weather now", parameters } }]
    const body = { model: CHAT, max_tokens: 2000, tools, messages: said("What is the weather in Oslo?") }
    const call = (await json(send("/v1/chat/completions", body))).choices[0].message.tool_calls?.[0]?.function
    expect(call?.name === "get_weather" && JSON.parse(call.arguments).city === "Oslo", JSON.stringify(call))
    return `${call.name}(${call.arguments})`
  })
  await check("chat", "a JSON schema", async () => {
    const properties = { name: { type: "string" }, population: { type: "integer" } }
    const schema = { type: "object", properties, required: ["name", "population"], additionalProperties: false }
    const body = {
      ...{ model: CHAT, max_tokens: 2000, messages: said("Describe the city of Rome.") },
      response_format: { type: "json_schema", json_schema: { name: "city", strict: true, schema } }
    }
    const { content } = (await json(send("/v1/chat/completions", body))).choices[0].message
    const { name, population } = JSON.parse(content)
    expect(/rom/i.test(name) && Number.isInteger(population), content)
    return content
  })
  await refusesStrangers("llm", "/v1/chat/completions", 401)
  await check("chat", "a detached run", async () => {
    const body = { model: CHAT, max_tokens: 2000, stream: true, messages: said("Say hello.") }
    const { id } = await json(send("/_localbase/runs/v1/chat/completions", body))
    const run = async () => json(send(`/_localbase/runs/${id}`))
    await until("the run's end", async () => !["queued", "in_progress"].includes((await run()).status), 120)
    const { status } = await run()
    expect(status === "completed", `it ended ${status}`)
    return status
  })
  await check("chat", "a backend killed during a request", async () => {
    const reader = await stream(ESSAY)
    await reader.read()
    const pid = running("llm")
    process.kill(pid, "SIGKILL")
    let ending = ""
    for (let r = await reader.read(); !r.done; r = await reader.read()) ending = r.value
    expect(!ending.includes("[DONE]") && ending.includes("error"), `the stream ended ${ending.slice(-200)}`)
    await answered(send("/v1/chat/completions", { model: CHAT, max_tokens: 8, messages: said("Hi") }))
    expect(running("llm") !== pid, "the old backend is still recorded")
    return "the stream ends with an error, and the next request starts a new backend"
  })
}

const embeddings = async () => {
  await check("embeddings", "switching to another model, and near and far meanings", async () => {
    const input = ["A cat sleeps on the sofa.", "A kitten naps on the couch.", "Interest rates rose in March."]
    const { data } = await json(send("/v1/embeddings", { model: EMBEDDINGS, input }))
    const [cat, kitten, rates] = data.map((d: { embedding: Array<number> }) => d.embedding) as Array<Array<number>>
    const dot = (a: Array<number>, b: Array<number>) => a.reduce((sum, x, i) => sum + x * b[i]!, 0)
    const [near, far] = [dot(cat!, kitten!), dot(cat!, rates!)]
    expect(near > far + 0.2, `near ${near}, far ${far}`)
    return `${cat!.length} dimensions, near ${near.toFixed(2)}, far ${far.toFixed(2)}`
  })
  await check("embeddings", "manual unload", async () => {
    await unload(EMBEDDINGS, "llm")
    return "the backend is gone"
  })
}

const speech = async () => {
  const speak = (model: string, voice: string) =>
    check("speech", `${model}, ${voice}, heard back by ${TRANSCRIPTION}`, async () => {
      const wav = new Uint8Array(
        await (await answered(send("/v1/audio/speech", { model, voice, input: SENTENCE }))).arrayBuffer()
      )
      fs.writeFileSync(join(made, `speech-${model}-${voice}.wav`), wav)
      const heard = await transcribe(wav)
      const found = words(SENTENCE).filter((w) => words(heard).includes(w)).length
      expect(found >= 7, `it heard ${heard}`)
      return heard.trim()
    })
  for (const voice of ["default", "harbor", "willow"]) await speak(SPEECH, voice)
  await check("speech", "a custom voice", async () => {
    const recording = join(root, "models", "tts", "qwen3-tts-harbor.wav")
    return (await cli("voices", "add", recording, "--name", "Check", "--consent")).voice.id
  })
  const custom = rows.at(-1)!
  if (custom.result === "ok") await speak(SPEECH, custom.detail)
  await knownOpen("tts", "/v1/generate")
  await refusesStrangers("stt", "/inference", 404)
  await unload(SPEECH, "tts")
  await speak(KOKORO, "af_heart")
  await refusesStrangers("tts", "/v1/audio/speech", 401)
  await unload(KOKORO, "tts")
}

const picture = (name: string) => `data:image/png;base64,${fs.readFileSync(join(made, name)).toString("base64")}`

const images = async () => {
  const save = async (name: string, response: Promise<Response>) => {
    const { b64_json } = (await json(response)).data[0]
    fs.writeFileSync(join(made, name), Buffer.from(b64_json, "base64"))
    return name
  }
  const common = { model: IMAGE, size: "512x512", response_format: "b64_json" }
  await check("images", "generation", () => {
    const prompt = "a red apple on a white table, photograph"
    return save("image.png", send("/v1/images/generations", { ...common, prompt }))
  })
  await check("images", "an edit is refused by a model that can't", async () => {
    const form = new FormData()
    for (const [name, value] of Object.entries({ ...common, prompt: "a green apple" })) form.set(name, value)
    form.set("image", new File([fs.readFileSync(join(made, "image.png"))], "image.png", { type: "image/png" }))
    const r = await send("/v1/images/edits", form)
    const answer = await r.text()
    expect(r.status === 400 && answer.includes("does not support"), `${r.status} ${answer}`)
    return "400"
  })
  await knownOpen("image", "/v1/images/generations")
  await unload(IMAGE, "image")
  await check("chat", `${VISION} describes the image`, async () => {
    const content = [
      { type: "text", text: "What fruit is this?" },
      { type: "image_url", image_url: { url: picture("image.png") } }
    ]
    const body = { model: VISION, max_tokens: 60, messages: said(content) }
    const answer = (await json(send("/v1/chat/completions", body))).choices[0].message.content
    expect(/apple/i.test(answer), `it said ${answer}`)
    return answer
  })
}

const decisions = async () => {
  await check("decisions", "a choice, a score and a yes or no", async () => {
    const body = {
      model: DECISIONS,
      state: { invoice: "INV-104", due: "2020-01-01", today: "2026-01-01", paid: false },
      questions: {
        status: { type: "choice", criteria: { overdue: "Past the due date and unpaid", paid: null } },
        urgency: { type: "score", criteria: ["low", "medium", "high"] },
        late: { type: "noul", instructions: "Is the invoice late?" }
      }
    }
    const answer = await json(send("/v1/systemone", body))
    expect(JSON.stringify(answer).includes('"choice":"overdue"'), JSON.stringify(answer))
    return JSON.stringify(answer.answers ?? answer)
  })
  await unload(DECISIONS, "llm")
}

const video = async () => {
  await check("video", "480x832, 81 frames", async () => {
    const body = {
      ...{ model: VIDEO, prompt: "a sailing boat on a blue sea, sunny day", input: { kind: "text" } },
      ...{ width: 480, height: 832, frames: 81, fps: 16 }
    }
    const { id } = await json(send("/v1/videos", body))
    const job = async () => json(send(`/v1/videos/${id}`))
    await until("the video's end", async () => !["queued", "in_progress"].includes((await job()).status), 660)
    const done = await job()
    expect(done.status === "completed", JSON.stringify(done))
    const content = await answered(send(`/v1/videos/${id}/content`))
    fs.writeFileSync(join(made, "video.mp4"), await content.bytes())
    return "video.mp4"
  })
  await knownOpen("video", "/v1/images/generations")
  await unload(VIDEO, "video")
}

const pretendFree = (gib: number) => {
  const host = { capacityBytes: 64 * GIB, unified: true, gpuWorkingSetBytes: 48 * GIB, pressure: "normal" }
  fs.writeFileSync(memoryFile, JSON.stringify({ ...host, availableBytes: gib * GIB }))
}

const shortMemory = async () => {
  await check("memory", "an idle model stops when memory runs short", async () => {
    await answered(send("/v1/embeddings", { model: EMBEDDINGS, input: "hello" }))
    pretendFree(RESERVE_GIB + 2)
    await until("the eviction", () => backend("llm") === undefined)
    return "stopped"
  })
  await check("memory", "a model is refused while memory is short", async () => {
    const r = await send("/v1/embeddings", { model: EMBEDDINGS, input: "hello" })
    const { error } = (await r.json()) as { error: { code: string; message: string } }
    expect(r.status === 503 && error.code === "insufficient_memory", `${r.status} ${JSON.stringify(error)}`)
    return error.message
  })
  await check("memory", "it loads once memory is back", async () => {
    pretendFree(40)
    const embed = () => send("/v1/embeddings", { model: EMBEDDINGS, input: "hello" })
    await until("a load", async () => (await embed()).ok, 60)
    return "loaded"
  })
}

const serve = async (extra: Record<string, string>, ...more: ReadonlyArray<string>) => {
  const flags = ["--port", String(port), "--runtime-port-base", String(PORTS.llm)]
  const child = await processes.start(binary, ["--root", root, "--non-interactive", "serve", ...flags, ...more], {
    ...{ logPath: log, env: { ...env, ...extra } }
  })
  await waitUntilServing(`${base}/health`, child, log)
  return async () => {
    const groups = (Object.keys(PORTS) as Array<Runtime>).flatMap((r) => backend(r)?.pid ?? [])
    child.kill("SIGTERM")
    await until("the gateway's exit", () => hasExited(child), 20)
    expect(child.exitCode === 0, `it exited with ${child.exitCode}`)
    expect(groups.length > 0 && !groups.some(groupAlive), `of the backends ${groups}, some are still running`)
    return `${groups.length} backends stopped with it`
  }
}

const prepare = async () => {
  fs.mkdirSync(env.HOME!)
  const flags = ["--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--outfile", binary]
  const sources = ["src/main.ts", "src/gateway/runs/storeWorker.ts"]
  const built = Bun.spawnSync([process.execPath, "build", ...sources, ...flags], { cwd: REPO })
  if (built.exitCode !== 0) throw new Error(built.stderr.toString())
  await cli("configure", "--defaults", "--no-create-key", "--ctx-size", "8192")
  const saved = Bun.spawnSync([binary, "--root", root, "config", "show"], { env }).stdout.toString()
  const experimental = saved.replace("allowExperimental = false", "allowExperimental = true")
  const config = join(scratch, "config.toml")
  fs.writeFileSync(config, experimental.replace("minimumGb = 8", `minimumGb = ${RESERVE_GIB}`))
  await cli("config", "apply", "--file", config, "--restart", "never")

  const kinds = [CHAT, EMBEDDINGS, DECISIONS, TRANSCRIPTION, SPEECH, KOKORO, IMAGE, ...(options.video ? [VIDEO] : [])]
  for (const id of kinds) await install(id)
  await check("install", `${VISION}, imported`, async () => {
    await cli("models", "import", VISION_REPO, "--file", VISION_FILE, "--task", "chat", "--id", VISION)
    return VISION_REPO
  })
  const used = ["chat", "embeddings", "decision", "image", "video", "speech", "transcription"]
  const scopes = [...used.map((kind) => `inference:${kind}`), "models:read", "models:manage"].join(",")
  key = (await cli("keys", "create", "--name", "check", "--scopes", scopes)).secret
}

try {
  await prepare()
  const stop = await serve({}, "--install-missing")
  for (const kind of [chat, embeddings, speech, images, decisions, ...(options.video ? [video] : [])]) {
    await kind().catch((e: unknown) => check(kind.name, "the rest of it", () => Promise.reject(e)))
  }
  await check("gateway", "stopping during a request", async () => {
    await (await stream(ESSAY)).read()
    return stop()
  })
  pretendFree(40)
  const stopAgain = await serve({ LOCALBASE_LAB_HOST_FILE: memoryFile })
  await shortMemory()
  await check("gateway", "stopping while idle", stopAgain)
} finally {
  await processes.stop()
  endRun()
}
console.table(rows)
const failed = rows.filter((r) => r.result !== "ok").length
console.log(`${failed === 0 ? "All passed" : `${failed} failed`}. Look at and listen to what the models made: ${made}`)
process.exit(failed === 0 ? 0 : 1)
