// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What an operator's collector receives from a serving gateway. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { collector } from "./collector.ts"
import { CHAT, EMBEDDING, IMAGE, OTHER_CHAT, sendEveryKind, startTraced, type Traced, UNTRACED } from "./scenarios.ts"

const START_LIMIT_MS = 60_000

const received = collector()
let sent: Awaited<ReturnType<typeof sendEveryKind>>

beforeAll(async () => {
  const { gateway, cleanup } = await startTraced(received.url)
  try {
    sent = await sendEveryKind(gateway)
  } finally {
    await cleanup()
  }
}, START_LIMIT_MS)
afterAll(() => received.stop())

const spansOf = (name: Traced) => received.spans().filter((s) => s.traceId === sent.traces[name])

/** A trace as indented span names, siblings by name, with the error type of those that failed. */
const tree = (name: Traced): Array<string> => {
  const spans = spansOf(name)
  const ids = new Set(spans.map((s) => s.spanId))
  const under = (parent: string | undefined, indent: string): Array<string> =>
    spans
      .filter((s) => (parent === undefined ? !ids.has(s.parentSpanId) : s.parentSpanId === parent))
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((s) => [
        `${indent}${s.name}${s.status.code === 2 ? ` failed: ${String(s.attributes["error.type"])}` : ""}`,
        ...under(s.spanId, `${indent}  `)
      ])
  return under(undefined, "")
}

const COMPLETIONS = "POST /v1/chat/completions"
const authenticated = "  auth.authenticate"
const RUNS = "POST /_localbase/runs/{rest}"
const IMPORTS = "POST /_localbase/model-imports"
const load = (runtime: string, ...steps: ReadonlyArray<string>) => [
  `  ${runtime}.acquire`,
  `    ${runtime}.load`,
  ...steps.map((step) => `      ${step}`)
]

test.each<[Traced, ReadonlyArray<string>]>([
  ["chat", [COMPLETIONS, authenticated, `  chat ${CHAT}`, "  llm.acquire"]],
  ["loading", [COMPLETIONS, authenticated, `  chat ${CHAT}`, ...load("llm", "runtime.launch")]],
  ["queued", [COMPLETIONS, authenticated, `  chat ${CHAT}`, "  llm.acquire", "    llm.queue"]],
  ["queueFull", [COMPLETIONS, authenticated, "  llm.acquire failed: QueueFullError"]],
  [
    "switching",
    [COMPLETIONS, authenticated, `  chat ${OTHER_CHAT}`, ...load("llm", "runtime.launch", "runtime.stopBackend")]
  ],
  ["cancelled", [COMPLETIONS, authenticated, `  chat ${CHAT}`, "  llm.acquire"]],
  ["refused", [COMPLETIONS, authenticated]],
  [
    "failed",
    [
      `${COMPLETIONS} failed: service_unavailable`,
      authenticated,
      `  chat ${CHAT} failed: backend_unreachable`,
      ...load("llm", "runtime.launch", "runtime.stopBackend")
    ]
  ],
  [
    "crashed",
    [
      `${COMPLETIONS} failed: response_stream_error`,
      authenticated,
      `  chat ${CHAT} failed: response_stream_error`,
      ...load("llm", "runtime.launch")
    ]
  ],
  [
    "transcription",
    [
      "POST /v1/audio/transcriptions",
      authenticated,
      ...load("stt", "runtime.launch"),
      "  transcription whisper-base-q8_0"
    ]
  ],
  ["embedding", ["POST /v1/embeddings", authenticated, `  embeddings ${EMBEDDING}`, ...load("llm", "runtime.launch")]],
  [
    "image",
    ["POST /v1/images/generations", authenticated, `  image_generation ${IMAGE}`, ...load("image", "runtime.launch")]
  ],
  [
    "run",
    [
      RUNS,
      authenticated,
      "  localbase.run",
      `    ${COMPLETIONS}`,
      `      chat ${CHAT}`,
      ...load("llm", "runtime.launch", "runtime.stopBackend").map((line) => `    ${line}`)
    ]
  ],
  [
    "runFailed",
    [
      RUNS,
      authenticated,
      "  localbase.run failed: backend_unreachable",
      `    ${COMPLETIONS} failed: service_unavailable`,
      `      chat ${CHAT} failed: backend_unreachable`,
      "      llm.acquire"
    ]
  ],
  [
    "page",
    [
      "GET /app/settings",
      authenticated,
      "  GET /_localbase/default-chat-models",
      "  GET /_localbase/hf-token",
      "  GET /_localbase/host",
      "  GET /_localbase/host",
      "  GET /_localbase/update",
      "  GET /_localbase/web-search"
    ]
  ],
  ["change", ["POST /_localbase/api-keys", authenticated]],
  ["importFile", [IMPORTS, authenticated, "  import.fetch", "    download.checksum"]],
  ["importFailed", [IMPORTS, authenticated, "  import.fetch failed: HashMismatchError", "    download.checksum"]],
  ["unauthorized", ["GET /v1/models", authenticated]]
])("%s is one trace of what an operator would look for", (name, want) => {
  expect(tree(name)).toEqual([...want])
})

const request = (status: number, outcome: string, error?: string) => ({
  "http.route": "/v1/chat/completions",
  "localbase.request_id": expect.stringMatching(/^lbreq_/),
  "http.response.status_code": status,
  "localbase.outcome": outcome,
  "error.type": error
})
const inference = {
  "gen_ai.operation.name": "chat",
  "gen_ai.provider.name": "llama-server",
  "gen_ai.request.model": CHAT
}
const answered = {
  ...inference,
  "localbase.outcome": "completed",
  "gen_ai.usage.input_tokens": 3,
  "gen_ai.usage.output_tokens": 5,
  "gen_ai.response.finish_reasons": ["stop"]
}

test.each<[Traced, Record<string, unknown>, Record<string, unknown> | undefined]>([
  ["chat", request(200, "completed"), answered],
  ["stream", request(200, "completed"), { ...answered, "gen_ai.response.time_to_first_chunk": expect.any(Number) }],
  [
    "cancelled",
    request(499, "cancelled"),
    { ...inference, "localbase.outcome": "cancelled", "localbase.inference.ended_by": "request_aborted" }
  ],
  ["queueFull", request(429, "error", "inference_queue_full"), undefined],
  ["failed", request(503, "error", "service_unavailable"), { ...inference, "localbase.outcome": "error" }],
  ["crashed", request(200, "error", "response_stream_error"), { ...inference, "localbase.outcome": "error" }]
])("%s says how it ended, on the request and on the call to the model", (name, wanted, called) => {
  const spans = spansOf(name)
  const picked = (span: (typeof spans)[number] | undefined, keys: object) =>
    span && Object.fromEntries(Object.keys(keys).map((key) => [key, span.attributes[key]]))
  expect(
    picked(
      spans.find((s) => s.name === COMPLETIONS),
      wanted
    )
  ).toEqual(wanted)
  expect(
    picked(
      spans.find((s) => s.name.startsWith("chat ")),
      called ?? {}
    )
  ).toEqual(called)
})

test("a request that had to wait says for how long", () => {
  const wait = spansOf("queued").find((s) => s.name === "llm.queue")!
  expect(Number(wait.end - wait.start) / 1e6).toBeGreaterThan(100)
})

test("logs name the span they were written in, and only a failure is an error", () => {
  const spans = received.spans()
  const levels = (name: Traced) =>
    received
      .logs()
      .filter((l) => l.traceId === sent.traces[name])
      .map((l) => {
        expect(spans.map((s) => s.spanId)).toContain(l.spanId)
        return `${l.severity} ${String(l.attributes["event.name"])}`
      })
      .filter((line) => /inference|http|run\./.test(line))
  expect(levels("chat")).toEqual(["INFO inference.completed", "INFO http.request"])
  expect(levels("cancelled")).toEqual(["INFO inference.completed", "INFO http.request"])
  expect(levels("failed")).toEqual(["ERROR inference.completed", "ERROR http.request"])
  expect(levels("run")).toEqual([
    "INFO run.started",
    "INFO http.request",
    "INFO inference.completed",
    "INFO http.request",
    "INFO run.completed"
  ])
})

test("probes, polls and database statements are not traced, and nothing else starts a trace unasked", () => {
  const traces = new Set<string>(Object.values(sent.traces))
  const spans = received.spans()
  const ids = new Set(spans.map((s) => s.spanId))
  const others = spans.filter((s) => !traces.has(s.traceId) && !ids.has(s.parentSpanId))
  expect(others.map((s) => s.parentSpanId).filter((id) => id !== "")).toEqual([])
  for (const path of UNTRACED) expect(others.map((s) => s.name)).not.toContain(`GET ${path}`)
  const names = new Set(others.map((s) => s.name))
  // The fixture chooses backends and signs in without a traceparent.
  for (const name of ["GET /_localbase/model-backend", "POST /_localbase/model-backend", "POST /app/login/once"])
    names.delete(name)
  expect([...names].sort()).toEqual(["catalog.refreshFeed", "gateway.stop"])
})

test("nothing private is in anything exported", () => {
  const raw = received.raw()
  for (const secret of sent.secrets) expect([secret, raw.includes(secret)]).toEqual([secret, false])
})

test("the metrics an operator needs are exported", () => {
  const metrics = received.requests
    .filter((r) => r.path === "/v1/metrics")
    .map((r) => Buffer.from(r.body).toString("latin1"))
    .join("")
  for (const name of [
    "http.server.request.duration",
    "localbase.inference.queue.duration",
    "localbase.inference.requests",
    "localbase.backend.starts",
    "localbase.backend.start.duration",
    "localbase.backend.exits",
    "gen_ai.client.inference.usage.input_tokens",
    "gen_ai.client.inference.usage.output_tokens",
    "gen_ai.server.time_to_first_token"
  ]) {
    expect(metrics).toContain(name)
  }
})

const never = () => new Promise<Response>(() => {})

test.each<[string, (() => Response | Promise<Response>) | undefined]>([
  ["never answers", never],
  ["refuses everything", () => new Response(null, { status: 503 })],
  ["is down", undefined]
])(
  "a collector that %s slows no request and holds up no stop",
  async (_, respond) => {
    const broken = collector(respond)
    if (respond === undefined) await broken.stop()
    const { gateway, cleanup } = await startTraced(broken.url)
    let stopping = 0
    try {
      const ask = async () => {
        const began = performance.now()
        const answer = await fetch(`${gateway.base}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${gateway.keys[0]}`, "content-type": "application/json" },
          body: JSON.stringify({ model: CHAT, messages: [{ role: "user", content: "hi" }] })
        })
        await answer.text()
        return [answer.status, performance.now() - began] as const
      }
      await ask()
      for (let i = 0; i < 5; i++) {
        const [status, took] = await ask()
        expect(status).toBe(200)
        expect(took).toBeLessThan(3000)
        await Bun.sleep(150)
      }
      stopping = performance.now()
      expect(await gateway.stop()).toBe(0)
      expect(performance.now() - stopping).toBeLessThan(10_000)
    } finally {
      await cleanup()
      if (respond !== undefined) await broken.stop()
    }
  },
  START_LIMIT_MS
)
