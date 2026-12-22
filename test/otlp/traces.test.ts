// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What an operator's collector receives from a serving gateway. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { collector } from "./collector.ts"
import { CHAT, OTHER_CHAT, sendEveryKind, startTraced, type Traced, UNTRACED } from "./scenarios.ts"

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
const load = (area: string, ...steps: ReadonlyArray<string>) => [
  `  ${area}.acquire`,
  `    ${area}.switch`,
  ...steps.map((step) => `      ${step}`)
]

test.each<[Traced, ReadonlyArray<string>]>([
  ["chat", [COMPLETIONS, authenticated, `  chat ${CHAT}`, "  llm.acquire"]],
  ["loading", [COMPLETIONS, authenticated, `  chat ${CHAT}`, ...load("llm", "runtime.launch")]],
  ["queued", [COMPLETIONS, authenticated, `  chat ${CHAT}`, "  llm.acquire", "    llm.queue"]],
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
    "transcription",
    [
      "POST /v1/audio/transcriptions",
      authenticated,
      ...load("service", "runtime.launch"),
      "  transcription whisper-base-q8_0"
    ]
  ],
  [
    "run",
    [
      "POST /_localbase/runs/{rest}",
      authenticated,
      "  localbase.run",
      `    ${COMPLETIONS}`,
      `      chat ${CHAT}`,
      ...load("llm", "runtime.launch").map((line) => `    ${line}`)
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
      "  GET /_localbase/update"
    ]
  ],
  ["change", ["POST /_localbase/api-keys", authenticated]],
  ["unauthorized", ["GET /v1/models", authenticated]]
])("%s is one trace of what an operator would look for", (name, want) => {
  expect(tree(name)).toEqual([...want])
})

test.each<[Traced, Record<string, unknown>, Record<string, unknown>]>([
  [
    "stream",
    { "http.response.status_code": 200, "localbase.outcome": "completed" },
    {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "llama-server",
      "gen_ai.request.model": CHAT,
      "gen_ai.usage.input_tokens": 3,
      "gen_ai.usage.output_tokens": 5,
      "gen_ai.response.finish_reasons": ["stop"],
      "gen_ai.response.time_to_first_chunk": expect.any(Number),
      "localbase.outcome": "completed"
    }
  ],
  [
    "cancelled",
    { "http.response.status_code": 499, "localbase.outcome": "cancelled" },
    { "localbase.outcome": "cancelled", "localbase.inference.ended_by": "request_aborted" }
  ],
  ["failed", { "http.response.status_code": 503, "localbase.outcome": "error" }, { "localbase.outcome": "error" }]
])("%s says how it ended, on the request and on the call to the model", (name, request, inference) => {
  const spans = spansOf(name)
  expect(spans.find((s) => s.name === COMPLETIONS)?.attributes).toMatchObject({
    "http.request.method": "POST",
    "http.route": "/v1/chat/completions",
    ...request
  })
  expect(spans.find((s) => s.name.startsWith("chat "))?.attributes).toMatchObject(inference)
  const marked = spans.filter((s) => s.status.code === 2).map((s) => s.name)
  expect(marked.includes(COMPLETIONS)).toBe(name === "failed")
  if (name !== "failed") expect(marked).toEqual([])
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
      .filter((line) => /inference|http/.test(line))
  expect(levels("chat")).toEqual(["INFO inference.completed", "INFO http.request"])
  expect(levels("cancelled")).toEqual(["INFO inference.completed", "INFO http.request"])
  expect(levels("failed")).toEqual(["ERROR inference.completed", "ERROR http.request"])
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
      for (let i = 0; i < 10; i++) {
        const [status, took] = await ask()
        expect(status).toBe(200)
        expect(took).toBeLessThan(1000)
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
