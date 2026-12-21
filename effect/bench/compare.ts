// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Go gateway vs Effect gateway, same root, same fake llama-server, same
 * machine. Measures what the gateway itself costs: the backend answers
 * instantly, so latency and throughput are gateway overhead.
 *
 *   bun run bench [--quick] [--only go|effect]
 */
import { parseArgs } from "node:util"
import { join } from "node:path"

const { values: args } = parseArgs({
  options: {
    quick: { type: "boolean", default: false },
    only: { type: "string" }
  }
})
const { BENCH_ROOT: ROOT, BENCH_KEY: KEY, BENCH_BIN: BIN } = process.env
if (!ROOT || !KEY || !BIN) throw new Error("Run bun run bench to create an isolated lab fixture")
const SCALE = args.quick ? 0.25 : 1
const MODEL = "qwen3.5-4b-q4_k_m"
const EFFECT_MAIN = join(import.meta.dir, "../src/main.ts")
const EFFECT_BIN = join(import.meta.dir, "../dist/local-base")

interface Target {
  readonly name: string
  readonly cmd: (port: number, llmPort: number) => Array<string>
}

const allTargets: Array<Target> = [
  {
    name: "go",
    cmd: (p, l) => [
      join(BIN, "local-base"),
      "--root",
      ROOT,
      "serve",
      "--port",
      String(p),
      "--llm-port",
      String(l),
      "--inference-queue-capacity",
      "256"
    ]
  },
  {
    name: "effect (bun run)",
    cmd: (p, l) => [
      "bun",
      EFFECT_MAIN,
      "serve",
      "--root",
      ROOT,
      "--port",
      String(p),
      "--llm-port",
      String(l),
      "--inference-queue-capacity",
      "256"
    ]
  },
  {
    name: "effect (compiled)",
    cmd: (p, l) => [
      EFFECT_BIN,
      "serve",
      "--root",
      ROOT,
      "--port",
      String(p),
      "--llm-port",
      String(l),
      "--inference-queue-capacity",
      "256"
    ]
  }
]
const targets = allTargets.filter((t) => args.only === undefined || t.name.startsWith(args.only))

if (!targets.length) throw new Error("No benchmark targets matched --only")
let failed = false

const rssMiB = (pid: number) => {
  const out = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)])
    .stdout.toString()
    .trim()
  return Number(out) / 1024
}

const percentile = (sorted: Array<number>, p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0

interface Load {
  readonly name: string
  readonly concurrency: number
  readonly total: number
  readonly request: (url: string, firstToken: () => void) => Promise<number>
}

/** Fires `total` requests with `concurrency` in flight; latency is to the last body byte. */
const load = async (url: string, l: Load, pid: number) => {
  let next = 0
  let errors = 0
  let peak = 0
  const firstTokens: number[] = []
  const latencies: Array<number> = []
  const sampler = setInterval(() => (peak = Math.max(peak, rssMiB(pid))), 100)
  const started = performance.now()
  await Promise.all(
    Array.from({ length: l.concurrency }, async () => {
      while (next < l.total) {
        next++
        const t = performance.now()
        const status = await l.request(url, () => firstTokens.push(performance.now() - t)).catch(() => 0)
        latencies.push(performance.now() - t)
        if (status !== 200) errors++
      }
    })
  )
  const seconds = (performance.now() - started) / 1000
  clearInterval(sampler)
  firstTokens.sort((a, b) => a - b)
  latencies.sort((a, b) => a - b)
  return {
    firstTokens,
    rps: l.total / seconds,
    p50: percentile(latencies, 50),
    p99: percentile(latencies, 99),
    errors,
    peakMiB: Math.max(peak, rssMiB(pid))
  }
}

const auth = {
  authorization: `Bearer ${KEY}`,
  "content-type": "application/json"
}
const chatBody = (content: string, stream = false) =>
  JSON.stringify({
    model: MODEL,
    stream,
    max_tokens: 64,
    messages: [{ role: "user", content }]
  })

const loads: Array<Load> = [
  {
    name: "GET /health",
    concurrency: 64,
    total: Math.round(20_000 * SCALE),
    request: (u) => fetch(`${u}/health`).then(async (r) => (await r.arrayBuffer(), r.status))
  },
  {
    // Auth (key hash + SQLite lookup), body read and validation, then a 400:
    // the same work on both sides, with no backend involved.
    name: "auth + validation (400)",
    concurrency: 64,
    total: Math.round(10_000 * SCALE),
    request: (u) =>
      fetch(`${u}/v1/chat/completions`, {
        method: "POST",
        headers: auth,
        body: '{"model":"","messages":[]}'
      }).then(async (r) => (await r.arrayBuffer(), r.status === 400 ? 200 : 500))
  },
  {
    name: "chat, JSON",
    concurrency: 32,
    total: Math.round(5_000 * SCALE),
    request: (u) =>
      fetch(`${u}/v1/chat/completions`, {
        method: "POST",
        headers: auth,
        body: chatBody("fake:reply ok")
      }).then(async (r) => (await r.arrayBuffer(), r.status))
  },
  {
    // Four slots, four clients. The fake backend flushes each word, then
    // sleeps 50 ms. Count a complete content event, never just the headers.
    name: "chat, paced SSE",
    concurrency: 4,
    total: Math.round(40 * SCALE),
    request: async (u, firstToken) => {
      const response = await fetch(`${u}/v1/chat/completions`, {
        method: "POST",
        headers: auth,
        body: chatBody("fake:slow 4", true)
      })
      if (!response.ok || !response.body) {
        await response.arrayBuffer()
        return 500
      }
      const decoder = new TextDecoder()
      let text = "",
        seen = false
      for await (const chunk of response.body) {
        text += decoder.decode(chunk, { stream: true })
        if (!seen && text.includes("w1") && text.includes("\n\n")) {
          seen = true
          firstToken()
        }
      }
      return seen && text.includes("w4") && text.endsWith("data: [DONE]\n\n") ? 200 : 500
    }
  },
  {
    name: "chat, SSE 200 tokens",
    concurrency: 16,
    total: Math.round(1_000 * SCALE),
    request: (u) =>
      fetch(`${u}/v1/chat/completions`, {
        method: "POST",
        headers: auth,
        body: chatBody("fake:burst 200", true)
      }).then(async (r) => {
        const text = await r.text()
        return r.status === 200 && text.endsWith("data: [DONE]\n\n") && text.includes("w200") ? 200 : 500
      })
  }
]

const env = {
  ...process.env,
  LOCALBASE_LLAMA_SERVER: join(BIN, "llama-server"),
  LOCALBASE_CATALOG_FEED_URL: "off",
  LOCALBASE_LAB_HOST_FILE: join(ROOT, "..", "host.json"),
  FAKE_DELAY_MS: "0"
}

const results: Array<Record<string, string | number>> = []
let port = 26000 + Math.floor(Math.random() * 1000) * 2

for (const target of targets) {
  port += 2
  const url = `http://127.0.0.1:${port}`
  const t0 = performance.now()
  const proc = Bun.spawn(target.cmd(port, port + 1), {
    env,
    stdout: "ignore",
    stderr: "ignore"
  })
  try {
    while (
      !(await fetch(`${url}/health`).then(
        (r) => r.ok,
        () => false
      ))
    ) {
      if (proc.exitCode !== null || performance.now() - t0 > 20_000) throw new Error(`${target.name} did not start`)
      await Bun.sleep(5)
    }
    const startupMs = performance.now() - t0
    await Bun.sleep(500)
    const idleMiB = rssMiB(proc.pid)
    // Load the backend once so neither side pays for it in the timings.
    const warm = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: auth,
      body: chatBody("fake:reply warm")
    })
    if (warm.status !== 200) throw new Error(`${target.name} warm-up: ${warm.status} ${await warm.text()}`)
    await warm.arrayBuffer()
    results.push({
      target: target.name,
      metric: "startup to /health",
      value: startupMs.toFixed(0),
      unit: "ms"
    })
    results.push({
      target: target.name,
      metric: "idle RSS",
      value: idleMiB.toFixed(1),
      unit: "MiB"
    })
    for (const l of loads) {
      const warmup = await load(
        url,
        { ...l, total: Math.min(l.total, Math.max(l.concurrency, Math.round(l.total / 10))) },
        proc.pid
      )
      if (warmup.errors) throw new Error(`${target.name} ${l.name} warm-up had ${warmup.errors} errors`)
      const r = await load(url, l, proc.pid)
      if (r.errors > 0) failed = true
      if (r.firstTokens.length) {
        results.push({
          target: target.name,
          metric: "paced SSE, first content",
          value: `p50 ${percentile(r.firstTokens, 50).toFixed(2)} ms, p99 ${percentile(r.firstTokens, 99).toFixed(2)} ms`,
          unit: ""
        })
      }
      results.push({
        target: target.name,
        metric: l.name,
        value: `${r.rps.toFixed(0)} req/s, p50 ${r.p50.toFixed(2)} ms, p99 ${r.p99.toFixed(2)} ms, peak ${r.peakMiB.toFixed(0)} MiB${r.errors ? `, ${r.errors} errors` : ""}`,
        unit: ""
      })
    }
  } finally {
    proc.kill("SIGTERM")
    const timer = setTimeout(() => proc.kill("SIGKILL"), 10000)
    await proc.exited
    clearTimeout(timer)
  }
  await Bun.sleep(500)
}

console.log(JSON.stringify(results, null, 1))
const byMetric = new Map<string, Record<string, string>>()
for (const r of results) {
  const row = byMetric.get(String(r.metric)) ?? {}
  row[String(r.target)] = `${r.value}${r.unit ? " " + r.unit : ""}`
  byMetric.set(String(r.metric), row)
}
console.log("\n| metric | " + targets.map((t) => t.name).join(" | ") + " |")
console.log("|---|" + targets.map(() => "---").join("|") + "|")
for (const [metric, row] of byMetric)
  console.log(`| ${metric} | ${targets.map((t) => row[t.name] ?? "").join(" | ")} |`)

if (failed) process.exitCode = 1
