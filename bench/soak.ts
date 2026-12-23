// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Soak and load test: a real gateway on a scratch root, over the fake backends, under mixed traffic, crashes
 * and restarts. It samples the gateway while it is idle between rounds and fails if anything keeps growing or
 * is left behind. Never runs as part of `bun test`. See docs/soak-test.md.
 *
 *   bun bench/soak.ts [--minutes 1] [--port-base 28300] [--out samples.json]
 */
import { dlopen, FFIType, ptr } from "bun:ffi"
import { existsSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { lsofPath } from "../src/runtime/survivors.ts"
import { ensureFakeBackend, removeDir, REPO, tempDir, wav } from "../test/fixture.ts"
import {
  CHAT_LARGE,
  CHAT_SMALL,
  DECISION,
  EMBEDDING,
  type Gateway,
  IMAGE,
  serve,
  type ServeOptions,
  start,
  STT,
  TTS
} from "../test/cmd/lab.ts"

const MIB = 2 ** 20
const GIB = 2 ** 30
const SECOND = 1000
const MINUTE = 60 * SECOND

const QUEUE_CAPACITY = 16
const BURST = QUEUE_CAPACITY * 2 + 8
const REQUEST_TIMEOUT = 60 * SECOND
const IDLE_WITHIN = 10 * SECOND
const MAX_WRITTEN = 3 * GIB
const MIN_FREE_DISK = 25 * GIB
const OVERRUN = 4 * MINUTE

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    minutes: { type: "string", default: "1" },
    "port-base": { type: "string", default: "28300" },
    out: { type: "string" }
  }
})
const duration = Number(flags.minutes) * MINUTE
const portBase = Number(flags["port-base"])
if (!(duration > 0) || !Number.isInteger(portBase)) {
  console.error("soak: --minutes must be a positive number and --port-base a port")
  process.exit(2)
}

const PORTS = { gateway: portBase, debug: portBase + 1, direct: portBase + 2, runtimes: portBase + 10 }
const DEBUG = `http://127.0.0.1:${PORTS.debug}/debug`
const SERVE: ServeOptions = {
  port: PORTS.gateway,
  runtimePortBase: PORTS.runtimes,
  env: { LOCALBASE_LAB_DEBUG_ADDR: `127.0.0.1:${PORTS.debug}` }
}

const dir = tempDir("lb-soak-")
const bin = join(dir, "bin")
const say = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`)
const median = (values: ReadonlyArray<number>): number =>
  values.length === 0 ? NaN : [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

interface ProcessRow {
  readonly pid: number
  readonly parent: number
  readonly state: string
  readonly command: string
}

const processes = (): ReadonlyArray<ProcessRow> =>
  Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,stat=,command="])
    .stdout.toString()
    .split("\n")
    .flatMap((line) => {
      const [, pid, parent, state, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? []
      return command === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), state: state!, command }]
    })

const ownBackends = (executable = "") => processes().filter(({ command }) => command.startsWith(join(bin, executable)))

const PROC_PID_RUSAGE_V2 = 2
const RUSAGE_WORDS = { residentSize: 6, bytesWritten: 17 }
const RUSAGE_UUID_BYTES = 16

const darwinUsage =
  process.platform === "darwin"
    ? dlopen("libproc.dylib", {
        proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 }
      }).symbols.proc_pid_rusage
    : undefined

const linuxField = (path: string, name: string) =>
  existsSync(path) ? Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(readFileSync(path, "utf8"))?.[1] ?? 0) : 0

const processUsage = (pid: number) => {
  if (darwinUsage === undefined) {
    const rss = linuxField(`/proc/${pid}/status`, "VmRSS") * 1024
    return { rss, written: linuxField(`/proc/${pid}/io`, "write_bytes") }
  }
  const usage = Buffer.alloc(512)
  if (darwinUsage(pid, PROC_PID_RUSAGE_V2, ptr(usage)) !== 0) return { rss: 0, written: 0 }
  const word = (index: number) => Number(usage.readBigUInt64LE(RUSAGE_UUID_BYTES + index * 8))
  return {
    rss: word(RUSAGE_WORDS.residentSize),
    written: word(RUSAGE_WORDS.bytesWritten)
  }
}

/** This process keeps connections open for later requests, and how many varies. */
const connectionsFromHere = () => {
  const args = ["-nP", "-a", "-p", String(gateway.pid), `-iTCP:${PORTS.gateway}`, "-sTCP:ESTABLISHED", "-Ff"]
  const listed = Bun.spawnSync([lsofPath(), ...args]).stdout.toString()
  return listed.split("\n").filter((line) => line.startsWith("f")).length
}

const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0)
const filesIn = (path: string) => (existsSync(path) ? readdirSync(path) : [])
const sizeIn = (path: string) => filesIn(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0)

let gateway: Gateway
let writtenByStoppedGateways = 0
const written = () => writtenByStoppedGateways + processUsage(gateway.pid).written

const failures: Array<string> = []
const tallies = new Map<string, { ok: number; excused: number; failed: number }>()

interface Disturbance {
  readonly what: string
  readonly from: number
  until: number
  readonly excuses: (problem: string) => boolean
}
const disturbances: Array<Disturbance> = []

const whileDisturbed = async (what: string, excuses: Disturbance["excuses"], work: () => Promise<void>) => {
  const disturbance: Disturbance = { what, from: Date.now(), until: Infinity, excuses }
  disturbances.push(disturbance)
  try {
    await work()
  } finally {
    disturbance.until = Date.now()
  }
}

const anythingButAHang = (problem: string) => !problem.includes("timed out")

const problemOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const attempt = async (name: string, work: () => Promise<void>) => {
  const tally = tallies.get(name) ?? { ok: 0, excused: 0, failed: 0 }
  tallies.set(name, tally)
  const from = Date.now()
  try {
    await work()
    tally.ok++
  } catch (error) {
    const problem = problemOf(error)
    if (disturbances.some((d) => d.until >= from && d.excuses(problem))) tally.excused++
    else {
      tally.failed++
      failures.push(`${name}: ${problem}`)
    }
  }
}

interface Ask {
  readonly key?: string
  readonly method?: string
  readonly body?: object
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
}

const ask = (path: string, { key = gateway.keys.user, method, body, headers, signal }: Ask = {}) => {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT)
  const form = body instanceof FormData
  return fetch(gateway.base + path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      ...(key === "" ? {} : { authorization: `Bearer ${key}` }),
      ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      ...headers
    },
    ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
    redirect: "manual",
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  })
}

const expectStatus = async (status: number, path: string, options?: Ask) => {
  const response = await ask(path, options)
  const bytes = await response.bytes()
  if (response.status !== status)
    throw new Error(`${response.status} from ${path}: ${new TextDecoder().decode(bytes.subarray(0, 200))}`)
  return bytes
}

const expectJSON = async (status: number, path: string, options?: Ask) =>
  JSON.parse(new TextDecoder().decode(await expectStatus(status, path, options))) as Record<string, any>

const chatBody = (content: string, more: object = {}) => ({
  model: CHAT_SMALL,
  messages: [{ role: "user", content }],
  ...more
})

const CHAT = "/v1/chat/completions"

const readStream = async (path: string, body: object, last: string) => {
  const text = new TextDecoder().decode(await expectStatus(200, path, { body }))
  if (!text.includes(last)) throw new Error(`${path} ended without ${last}: ${text.slice(-200)}`)
}

const leaveAfterFirstChunk = async (path: string, options: Ask) => {
  const leaving = new AbortController()
  const response = await ask(path, { ...options, signal: leaving.signal })
  if (response.status !== 200) throw new Error(`${response.status} from ${path}: ${await response.text()}`)
  await response.body!.getReader().read()
  leaving.abort()
}

const transcribe = async () => {
  const form = new FormData()
  form.set("model", STT)
  form.set("file", new Blob([wav(16_000)], { type: "audio/wav" }), "speech.wav")
  await expectStatus(200, "/v1/audio/transcriptions", { body: form })
}

const RUNS = "/_localbase/runs"
const createRun = async (target: string, body: object): Promise<string> =>
  (await expectJSON(202, `${RUNS}${target}`, { body }))["id"]

const expectRun = async (id: string, status: string) => {
  const run = await expectJSON(200, `${RUNS}/${id}`)
  if (run["status"] !== status) throw new Error(`run ${status} expected: ${JSON.stringify(run).slice(0, 300)}`)
}

const watchRun = async (id: string) => {
  const events = new TextDecoder().decode(await expectStatus(200, `${RUNS}/${id}/events`))
  if (!events.includes("event: end")) throw new Error(`run events without an end: ${events.slice(-200)}`)
}

const watchedRun = async () => {
  const id = await createRun(CHAT, chatBody("fake:burst 200"))
  await watchRun(id)
  await expectRun(id, "completed")
}

const cancelledRun = async () => {
  const id = await createRun(CHAT, chatBody("fake:slow 400"))
  await leaveAfterFirstChunk(`${RUNS}/${id}/events`, {})
  await expectStatus(200, `${RUNS}/${id}/cancel`, { method: "POST" })
  await expectRun(id, "cancelled")
}

const imageRun = async () => {
  const id = await createRun("/v1/images/generations", { model: IMAGE, prompt: "a boat", size: "512x512" })
  await watchRun(id)
  await expectStatus(200, `${RUNS}/${id}/result`)
}

const deletedRun = async () => {
  const id = await createRun(CHAT, chatBody("fake:slow 400"))
  await expectStatus(200, `${RUNS}/${id}`, { method: "DELETE" })
  await expectStatus(404, `${RUNS}/${id}`)
}

let session = ""

const signIn = async () => {
  const command = [
    process.execPath,
    join(REPO, "src/main.ts"),
    "--root",
    gateway.root,
    "--json",
    "access",
    "login-link"
  ]
  const env = { ...process.env, HOME: join(dir, "home"), LOCALBASE_ROOT: gateway.root, OTEL_SDK_DISABLED: "true" }
  const printed = Bun.spawnSync(command, { env })
  if (printed.exitCode !== 0) throw new Error(`login-link: ${printed.stderr}`)
  const link = new URL(JSON.parse(printed.stdout.toString().split("\n")[0]!).data.url)
  const response = await fetch(gateway.base + link.pathname, {
    method: "POST",
    headers: { origin: gateway.base, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: link.hash.slice(1) }),
    redirect: "manual"
  })
  session = response.headers.getSetCookie()[0]?.split(";")[0] ?? ""
  if (session === "") throw new Error(`no session: ${response.status} ${await response.text()}`)
}

const PAGES = [
  ...["/chat", "/settings", "/admin", "/usage", "/connect", "/models", "/models/get", "/models/running"],
  ...["/strip", `/models/m/${CHAT_SMALL}`, "/backends", "/studio", "/studio/image", "/voices", "/assets/app.css"]
]
const ADMIN_READS = [
  ...["host", "models", "api-keys", "usage", "backends", "model-management", "voices", "runs", "local-sessions"],
  ...["default-chat-models", "auth-profiles", `model-backend?model=${CHAT_SMALL}`, `models/${CHAT_SMALL}/admission`]
]

const readPages = async () => {
  for (const page of PAGES) await expectStatus(200, `/app${page}`, { key: "", headers: { cookie: session } })
}

const readAdmin = async () => {
  for (const path of ADMIN_READS) await expectStatus(200, `/_localbase/${path}`, { key: gateway.keys.admin })
  for (const path of ["/metrics", "/health", "/health/ready", "/v1/models"])
    await expectStatus(200, path, { key: gateway.keys.admin })
}

const badKeys = async () => {
  await expectStatus(401, CHAT, { key: "lb_wrong", body: chatBody("hi") })
  await expectStatus(401, "/v1/models", { key: "" })
  await expectStatus(403, "/_localbase/api-keys")
}

const queueFullBurst = () =>
  whileDisturbed(
    "burst",
    (problem) => problem.includes("inference_queue_full"),
    async () => {
      const asked = Array.from({ length: BURST }, () => ask(CHAT, { body: chatBody("fake:slow 4", { stream: true }) }))
      const statuses = await Promise.all(asked.map(async (r) => (await (await r).bytes(), (await r).status)))
      const unexpected = statuses.filter((status) => status !== 200 && status !== 429)
      if (unexpected.length > 0) throw new Error(`${unexpected[0]} in a burst`)
      if (!statuses.includes(429)) throw new Error(`no 429 for ${BURST} requests on a queue of ${QUEUE_CAPACITY}`)
    }
  )

const untilAnswered = async (path: string, body: object) => {
  for (const deadline = Date.now() + 30 * SECOND; ; await Bun.sleep(100)) {
    const status = await ask(path, { body }).then(
      async (r) => (await r.bytes(), r.status),
      () => 0
    )
    if (status === 200) return
    if (Date.now() > deadline) throw new Error(`${path} still answers ${status} 30 s after a crash`)
  }
}

const crash = (executable: string, path: string, body: object) =>
  whileDisturbed(`${executable} killed`, anythingButAHang, async () => {
    await untilAnswered(path, body)
    const parent = gateway.pid
    const victims = ownBackends(executable).filter((row) => row.parent === parent)
    for (const { pid } of victims) process.kill(pid, "SIGKILL")
    await untilAnswered(path, body)
  })

const image = { model: IMAGE, prompt: "a boat", n: 1, size: "512x512" }
const speech = { model: TTS, input: "hello there", voice: "default" }

interface Lane {
  readonly copies: number
  readonly pause: number
  readonly actions: Readonly<Record<string, () => Promise<unknown>>>
}

const LANES: ReadonlyArray<Lane> = [
  {
    copies: 3,
    pause: 50,
    actions: {
      chat: () => expectStatus(200, CHAT, { body: chatBody("hi") }),
      "chat streamed": () => readStream(CHAT, chatBody("fake:burst 100", { stream: true }), "[DONE]"),
      "chat cancelled": () => leaveAfterFirstChunk(CHAT, { body: chatBody("fake:slow 400", { stream: true }) }),
      "responses streamed": () =>
        readStream("/v1/responses", { model: CHAT_SMALL, input: "hi", stream: true }, "response.completed")
    }
  },
  {
    copies: 1,
    pause: 100,
    actions: {
      transcription: transcribe,
      speech: () => expectStatus(200, "/v1/audio/speech", { body: speech }),
      image: () => expectStatus(200, "/v1/images/generations", { body: image })
    }
  },
  {
    copies: 2,
    pause: 100,
    actions: {
      "run watched": watchedRun,
      "run cancelled": cancelledRun,
      "run image": imageRun,
      "run deleted": deletedRun
    }
  },
  { copies: 1, pause: 100, actions: { "bad keys": badKeys, "admin reads": readAdmin, "web pages": readPages } },
  {
    copies: 1,
    pause: 1500,
    actions: {
      embeddings: () =>
        expectStatus(200, "/v1/embeddings", { body: { model: EMBEDDING, input: ["one two", "three"] } }),
      "model switch": () => expectStatus(200, CHAT, { body: { ...chatBody("hi"), model: CHAT_LARGE } }),
      "queue full": queueFullBurst,
      decision: () =>
        expectStatus(200, "/v1/systemone", {
          body: {
            model: DECISION,
            state: "The door is open.",
            questions: { open: { type: "noul" } }
          }
        }),
      "chat backend killed": () => crash("llama-server", CHAT, chatBody("hi")),
      "image backend killed": () => crash("sd-server", "/v1/images/generations", image)
    }
  }
]

const traffic = async (until: number) => {
  const lane = async ({ pause, actions }: Lane, offset: number) => {
    const entries = Object.entries(actions)
    for (let i = offset; Date.now() < until; i++) {
      const [name, work] = entries[i % entries.length]!
      await attempt(name, async () => void (await work()))
      await Bun.sleep(pause)
    }
  }
  await Promise.all(LANES.flatMap((each) => Array.from({ length: each.copies }, (_, copy) => lane(each, copy + round))))
}

interface Sample {
  readonly minute: number
  readonly requests: number
  readonly rss: number
  readonly heap: number
  readonly objects: number
  readonly fibers: number
  readonly fds: number
  readonly children: number
  readonly zombies: number
  readonly busySlots: number
  readonly idleAfterMs: number
  readonly database: number
  readonly wal: number
  readonly logs: number
  readonly runFiles: number
  readonly backendRecords: number
  readonly written: number
}

const busySlots = async () => {
  const text = new TextDecoder().decode(await expectStatus(200, "/metrics", { key: gateway.keys.admin }))
  const gauges = [...text.matchAll(/^localbase_inference_(?:active|waiting)(?:\{[^}]*\})? (\S+)$/gm)]
  if (gauges.length === 0) throw new Error("no queue gauges in /metrics")
  return gauges.reduce((sum, [, value]) => sum + Number(value), 0)
}

const requestCount = () => [...tallies.values()].reduce((sum, t) => sum + t.ok + t.excused + t.failed, 0)

const samples: Array<Sample> = []
const startedAt = Date.now()

const sampleIdle = async (): Promise<Sample> => {
  const from = Date.now()
  let busy = await busySlots()
  while (busy > 0 && Date.now() - from < IDLE_WITHIN) {
    await Bun.sleep(50)
    busy = await busySlots()
  }
  const idleAfterMs = Date.now() - from
  await Bun.sleep(500)
  await fetch(`${DEBUG}/free`)
  const stats = (await (await fetch(`${DEBUG}/stats`)).json()) as Record<string, number>
  const { rss } = processUsage(gateway.pid)
  const clients = connectionsFromHere()
  const children = processes().filter((row) => row.parent === gateway.pid)
  const db = join(gateway.root, "local-base.db")
  return {
    minute: (Date.now() - startedAt) / MINUTE,
    requests: requestCount(),
    rss,
    heap: stats["heapAlloc"]!,
    objects: stats["heapObjects"]!,
    fibers: stats["fibers"]!,
    fds: stats["fds"]! - clients,
    children: children.length,
    zombies: children.filter((row) => row.state.startsWith("Z")).length,
    busySlots: busy,
    idleAfterMs,
    database: sizeOf(db),
    wal: sizeOf(`${db}-wal`),
    logs: sizeIn(join(gateway.root, "logs")),
    runFiles: filesIn(join(gateway.root, "runs")).length,
    backendRecords: filesIn(join(gateway.root, "runtime", "backends")).length,
    written: written()
  }
}

const mib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`

const describe = (s: Sample) =>
  `${s.minute.toFixed(1)} min  ${s.requests} actions  rss ${mib(s.rss)}  heap ${mib(s.heap)}` +
  `  objects ${s.objects}  fibers ${s.fibers}  fds ${s.fds}  children ${s.children}  busy ${s.busySlots}` +
  `  db ${mib(s.database)}  wal ${mib(s.wal)}  logs ${mib(s.logs)}  runs ${s.runFiles}  written ${mib(s.written)}`

const checkDisk = () => {
  const disk = statfsSync(dir)
  const free = disk.bavail * disk.bsize
  if (free < MIN_FREE_DISK) throw new Error(`only ${mib(free)} of disk is free`)
  if (written() > MAX_WRITTEN) throw new Error(`the gateway wrote ${mib(written())}`)
}

const stopGateway = async (signal: "SIGTERM" | "SIGKILL") => {
  writtenByStoppedGateways = written()
  if (signal === "SIGKILL") process.kill(gateway.pid, signal)
  const code = await gateway.stop()
  if (signal === "SIGTERM" && code !== 0) failures.push(`the gateway stopped with ${code}`)
}

const restart = (signal: "SIGTERM" | "SIGKILL") =>
  whileDisturbed(`gateway ${signal}`, anythingButAHang, async () => {
    await stopGateway(signal)
    gateway = await serve(dir, gateway.keys, SERVE)
  })

interface Overhead {
  readonly requestMs: number
  readonly directRequestMs: number
  readonly firstTokenMs: number
  readonly tokenMicros: number
}

const REQUEST_PAIRS = 200
const STREAM_PAIRS = 20
const STREAMED_TOKENS = 2000

const measureOverhead = async (): Promise<Overhead> => {
  const key = crypto.randomUUID()
  const backend = Bun.spawn(
    [join(bin, "llama-server"), "--host", "127.0.0.1", "--port", String(PORTS.direct), "-m", "direct"],
    { env: { LLAMA_API_KEY: key }, stdout: "ignore", stderr: "ignore" }
  )
  const targets = {
    gateway: { url: gateway.base + CHAT, key: gateway.keys.user },
    direct: { url: `http://127.0.0.1:${PORTS.direct}${CHAT}`, key }
  }
  const timed = async (target: { url: string; key: string }, body: object) => {
    const headers = { authorization: `Bearer ${target.key}`, "content-type": "application/json" }
    const from = performance.now()
    const response = await fetch(target.url, { method: "POST", headers, body: JSON.stringify(body) })
    const reader = response.body!.getReader()
    await reader.read()
    const first = performance.now() - from
    while (!(await reader.read()).done);
    if (response.status !== 200) throw new Error(`${response.status} while measuring overhead`)
    return { first, total: performance.now() - from }
  }
  const compare = async (pairs: number, body: object) => {
    const times = { gateway: [] as Array<number>, direct: [] as Array<number> }
    const firsts = { gateway: [] as Array<number>, direct: [] as Array<number> }
    for (let i = -5; i < pairs; i++) {
      for (const name of ["gateway", "direct"] as const) {
        const { first, total } = await timed(targets[name], body)
        if (i >= 0) {
          times[name].push(total)
          firsts[name].push(first)
        }
      }
    }
    return {
      direct: median(times.direct),
      extra: median(times.gateway) - median(times.direct),
      extraFirst: median(firsts.gateway) - median(firsts.direct)
    }
  }
  try {
    for (const deadline = Date.now() + 10 * SECOND; Date.now() < deadline; await Bun.sleep(50))
      if (await timed(targets.direct, chatBody("hi")).then(Boolean, () => false)) break
    const plain = await compare(REQUEST_PAIRS, chatBody("hi"))
    const streamed = await compare(STREAM_PAIRS, chatBody(`fake:burst ${STREAMED_TOKENS}`, { stream: true }))
    return {
      requestMs: plain.extra,
      directRequestMs: plain.direct,
      firstTokenMs: streamed.extraFirst,
      tokenMicros: ((streamed.extra - plain.extra) * 1000) / STREAMED_TOKENS
    }
  } finally {
    backend.kill("SIGKILL")
    await backend.exited
  }
}

const describeOverhead = (o: Overhead) =>
  `+${o.requestMs.toFixed(2)} ms a request (${o.directRequestMs.toFixed(2)} ms direct), ` +
  `+${o.firstTokenMs.toFixed(2)} ms to the first token, +${o.tokenMicros.toFixed(1)} µs a streamed token`

interface Check {
  readonly name: string
  readonly value: number
  readonly limit: number
  readonly show?: (value: number) => string
}

const ENOUGH_FOR_A_TREND = 6

/** From the second quarter, when caches are warm, to the last. */
const growth = (key: keyof Sample) => {
  const quarter = Math.floor(samples.length / 4)
  const values = samples.map((s) => s[key])
  return median(values.slice(-quarter)) - median(values.slice(quarter, 2 * quarter))
}
const highest = (key: keyof Sample) => Math.max(...samples.map((s) => s[key]))

const checks = (overhead: Overhead): ReadonlyArray<Check> => [
  { name: "failed actions", value: failures.length, limit: 0 },
  { name: "rounds sampled, short of", value: Math.max(0, ENOUGH_FOR_A_TREND - samples.length), limit: 0 },
  { name: "heap growth", value: growth("heap"), limit: 8 * MIB, show: mib },
  { name: "resident memory growth", value: growth("rss"), limit: 64 * MIB, show: mib },
  { name: "resident memory, highest", value: highest("rss"), limit: 700 * MIB, show: mib },
  { name: "open file growth", value: growth("fds"), limit: 8 },
  { name: "fiber growth", value: growth("fibers"), limit: 8 },
  { name: "slots still busy when idle", value: highest("busySlots"), limit: 0 },
  { name: "child processes when idle", value: highest("children"), limit: 8 },
  { name: "zombies", value: highest("zombies"), limit: 0 },
  { name: "backend records", value: highest("backendRecords"), limit: 4 },
  { name: "database growth", value: growth("database"), limit: MIB, show: mib },
  { name: "write-ahead log, highest", value: highest("wal"), limit: 16 * MIB, show: mib },
  { name: "logs, highest", value: highest("logs"), limit: 120 * MIB, show: mib },
  { name: "retained run files", value: highest("runFiles"), limit: 40 },
  { name: "written to disk", value: written(), limit: MAX_WRITTEN, show: mib },
  { name: "overhead a request", value: overhead.requestMs, limit: 5, show: (v) => `${v.toFixed(2)} ms` },
  { name: "overhead a streamed token", value: overhead.tokenMicros, limit: 50, show: (v) => `${v.toFixed(1)} µs` }
]

const leftBehind = (): ReadonlyArray<string> => [
  ...ownBackends().map(({ pid, command }) => `process ${pid} ${command}`),
  ...["runtime/gateway.lock", "local-base.db-wal", "local-base.db-shm"].filter((f) =>
    existsSync(join(gateway.root, f))
  ),
  ...filesIn(join(gateway.root, "runtime", "backends")).map((name) => `runtime/backends/${name}`),
  ...(readdirSync(gateway.root, { recursive: true }) as Array<string>).filter((f) => /\.(tmp|partial|next)\b/.test(f)),
  ...filesIn(join(dir, "run", "local-base")).map((name) => `run/local-base/${name}`)
]

const report = (all: ReadonlyArray<Check>): boolean => {
  console.log("")
  for (const [name, t] of [...tallies].sort())
    console.log(`  ${name.padEnd(24)} ${t.ok} ok, ${t.excused} during a fault, ${t.failed} failed`)
  console.log("")
  for (const [when, at] of [
    ["start", 0],
    ["middle", samples.length >> 1],
    ["end", samples.length - 1]
  ] as const)
    if (samples[at] !== undefined) console.log(`  ${when.padEnd(7)}${describe(samples[at])}`)
  console.log("")
  for (const { name, value, limit, show = String } of all)
    console.log(`  ${value <= limit ? "PASS" : "FAIL"}  ${name.padEnd(28)} ${show(value)} (limit ${show(limit)})`)
  for (const problem of new Set(failures.slice(0, 200))) console.log(`  ${problem}`)
  return all.every(({ value, limit }) => value <= limit)
}

const cleanUp = async () => {
  await gateway?.stop()
  for (const { pid } of ownBackends()) process.kill(pid, "SIGKILL")
  removeDir(dir)
}

const giveUp = (why: string, code: number) => async () => {
  console.error(`soak: ${why}`)
  await cleanUp()
  process.exit(code)
}
process.once("SIGINT", giveUp("interrupted", 130))
process.once("SIGTERM", giveUp("terminated", 143))
setTimeout(giveUp("the run did not end in time", 1), duration + OVERRUN).unref()

let round = 0

const soak = async (): Promise<boolean> => {
  ensureFakeBackend()
  gateway = await start(dir, SERVE)
  await signIn()
  const before = await measureOverhead()
  say(`overhead at the start: ${describeOverhead(before)}`)

  const restarting = Math.min(duration / 5, 2 * MINUTE)
  const phaseEnds = Date.now() + restarting
  const mixed = traffic(phaseEnds)
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    await Bun.sleep(restarting / 3)
    await restart(signal)
    say(`restarted after ${signal}`)
  }
  await mixed

  const steadyEnds = Date.now() + duration - restarting
  const roundLength = Math.min(MINUTE, Math.max(4 * SECOND, (duration - restarting) / 24))
  while (Date.now() < steadyEnds) {
    round++
    await traffic(Date.now() + roundLength)
    samples.push(await sampleIdle())
    say(describe(samples.at(-1)!))
    checkDisk()
  }

  const after = await measureOverhead()
  say(`overhead at the end: ${describeOverhead(after)}`)
  await stopGateway("SIGTERM")
  const left = leftBehind()
  for (const what of left) console.log(`left behind: ${what}`)
  if (flags.out !== undefined) writeFileSync(flags.out, JSON.stringify({ before, after, samples }, null, 2))
  return report([...checks(after), { name: "left behind after the stop", value: left.length, limit: 0 }])
}

let passed = false
try {
  passed = await soak()
  console.log(passed ? "\nsoak: PASS" : "\nsoak: FAIL")
} catch (error) {
  console.error(`soak: FAIL: ${problemOf(error)}`)
} finally {
  await cleanUp()
}
process.exit(passed ? 0 : 1)
