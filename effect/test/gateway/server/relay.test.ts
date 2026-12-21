// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * relay_bounds_test.go and retryable_test.go: what the gateway holds of an answer, how long a quiet
 * stream may last, and a service that can't be reached for now (review 02, M4 to M9).
 */
import { afterEach, expect, test } from "bun:test"
import { Effect, Tracer } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PERMISSIONS, type Principal } from "../../../src/auth/auth.ts"
import { sizeText } from "../../../src/memory/gib.ts"
import { makeTracer, type RunSpan } from "../../../src/otlp/trace.ts"
import { readLimited } from "../../../src/gateway/infer/relay.ts"
import { CHAT_MODEL, chatBody, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"
import { mediaGateway, SPEECH_MODEL } from "./media.ts"

const ENV = ["FAKE_CANCEL_LOG", "FAKE_DELAY_MS"]
afterEach(() => {
  for (const k of ENV) delete process.env[k]
})

interface Answer {
  readonly status: number
  readonly retry: string | null
  readonly body: string
  readonly error: { readonly type?: string; readonly code?: string; readonly message?: string }
}

const post = async (g: Gateway, path: string, body: string): Promise<Answer> => {
  const res = await g.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body })
  const text = await res.text()
  let error = {}
  try {
    error = (JSON.parse(text) as { error?: object }).error ?? {}
  } catch {
    // not JSON
  }
  return { status: res.status, retry: res.headers.get("retry-after"), body: text, error }
}

/** streamChat: a streamed chat, read to its end within 30 s. */
const streamChat = async (g: Gateway, content: string) => {
  const res = await g.fetch("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: CHAT_MODEL, stream: true, messages: [{ role: "user", content }] }),
    signal: AbortSignal.timeout(30_000)
  })
  return { status: res.status, body: await res.text() }
}

// An answer over what is read whole says so, rather than reading as malformed JSON.
test("a buffered answer over the limit says so", async () => {
  const small = await newGateway({ fake: true, noAuth: true, relayBodyLimit: 64 })
  const r = await post(small, "/v1/chat/completions", chatBody("hi"))
  expect([r.status, r.error.code]).toEqual([502, "upstream_error"])
  expect(r.body).toContain("The upstream service returned a response larger than 64 bytes.")
  const g = await newGateway({ fake: true, noAuth: true }) // the default limit
  const ok = await post(g, "/v1/chat/completions", chatBody("hi"))
  expect([ok.status, ok.body]).toEqual([200, ok.body])
  expect(sizeText(64 << 20)).toBe("64 MiB")
})

// A stream that goes quiet after it started ends, with an error event, and the backend call ends with it.
test("a stream that goes quiet ends", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "lb-quiet-"))
  try {
    const cancelLog = join(dir, "cancel.log")
    process.env["FAKE_CANCEL_LOG"] = cancelLog
    const g = await newGateway({ fake: true, noAuth: true, streamIdleLimitMs: 300 })
    const { status, body } = await streamChat(g, "fake:stall")
    expect([status, body.includes(`"content":"hello`)]).toEqual([200, true])
    expect(body).toContain("The model stopped sending output for 300ms.")
    expect(body).toContain(`"code":"upstream_error"`)
    const read = () => (fs.existsSync(cancelLog) ? fs.readFileSync(cancelLog, "utf8") : "")
    expect(await waitFor(5000, () => read().includes("cancelled"))).toBe(true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// No limit before a stream's first byte: a long prompt can take many minutes to process.
test("a stream may take its time to start", async () => {
  process.env["FAKE_DELAY_MS"] = "900"
  const g = await newGateway({ fake: true, noAuth: true, streamIdleLimitMs: 300 })
  const { status, body } = await streamChat(g, "fake:burst 5")
  expect([status, body.includes("[DONE]"), body.includes("stopped sending output")]).toEqual([200, true, false])
})

// An in-app call holds no more than a run's media result.
test("an in-app call over the limit is refused", async () => {
  const p: Principal = { kind: "browser-session", id: "no-auth", name: "", permissions: PERMISSIONS }
  const small = await newGateway({ noAuth: true, callBodyLimit: 64 })
  const got = await Effect.runPromise(small.server.call(p, "GET", "/v1/models", "", undefined))
  const text = new TextDecoder().decode(got.body)
  expect([got.status, text.includes(`"code":"upstream_error"`)]).toEqual([502, true])
  expect(text).toContain("The response is larger than 64 bytes, more than an in-app call can hold.")
  const g = await newGateway({ noAuth: true })
  expect((await Effect.runPromise(g.server.call(p, "GET", "/v1/models", "", undefined))).status).toBe(200)
})

/** retryable: 503, Retry-After 5, service_unavailable, and the service's own text. */
const expectRetryable = (what: string, r: Answer, service: string) => {
  expect([what, r.status, r.retry, r.error.code, r.error.message]).toEqual([
    what,
    503,
    "5",
    "service_unavailable",
    `${service} service is currently restarting or unavailable. Please try again shortly.`
  ])
}

// A key that can't be read is not a key that doesn't exist.
test("a key that can't be read is retryable", async () => {
  const g = await newGateway({ noAuth: true })
  const missing = await post(g, "/_localbase/api-keys", `{"action":"revoke","keyId":"key_missing"}`)
  expect([missing.status, missing.error.code]).toEqual([404, "key_not_found"])
  await Effect.runPromise(g.store.close)
  for (const body of [
    `{"action":"revoke","keyId":"key_missing"}`,
    `{"action":"rotate","keyId":"key_missing"}`,
    `{"action":"set-scopes","keyId":"key_missing","scopes":["models:read"]}`
  ]) {
    expectRetryable(body, await post(g, "/_localbase/api-keys", body), "Key management")
  }
})

// An imported model is looked up by itself, and a lookup that fails is not a model that isn't imported.
test("an import lookup that fails is retryable", async () => {
  const g = await newGateway({ fake: true, noAuth: true, withLibrary: true })
  await Effect.runPromise(
    g.store.saveImportedModel("imported-embed", `{"id":"imported-embed","name":"Imported","tasks":["embeddings"]}`)
  )
  const routed = await post(
    g,
    "/v1/chat/completions",
    `{"model":"imported-embed","messages":[{"role":"user","content":"hi"}]}`
  )
  expect([routed.status, routed.body.includes("is imported for embeddings, not chat")]).toEqual([400, true])
  await Effect.runPromise(g.store.close)
  for (const [path, body] of [
    ["/v1/chat/completions", `{"model":"imported-x","messages":[{"role":"user","content":"hi"}]}`],
    ["/v1/embeddings", `{"model":"imported-x","input":"hi"}`],
    [
      "/v1/systemone",
      `{"model":"imported-x","state":"hi","questions":{"q":{"type":"choice","criteria":{"a":"x","b":"y"}}}}`
    ]
  ] as const) {
    expectRetryable(path, await post(g, path, body), "LLM")
  }
})

// tts-server answers 503 while a cancelled generation finishes its window, and the gateway waits that
// out, no longer than a speech request may take; then the backend is unavailable for now.
test("a busy speech backend is waited out for a bounded time", async () => {
  const { g } = await mediaGateway("tts", SPEECH_MODEL, { speechBusyForMs: 500 })
  const speech = (input: string) => JSON.stringify({ model: SPEECH_MODEL, input, voice: "default" })
  expectRetryable("a backend busy for good", await post(g, "/v1/audio/speech", speech("fake:busy")), "TTS")
  const ok = await post(g, "/v1/audio/speech", speech("Hello there."))
  expect([ok.status, ok.body.length > 0]).toEqual([200, true])
})

test("disconnect before upstream headers closes the backend and inference spans", async () => {
  process.env["FAKE_DELAY_MS"] = "10000"
  const ended: RunSpan[] = []
  const tracing = makeTracer({ sampler: "parentbased_always_on", sampleRatio: 1 }, (s) => ended.push(s))
  let waiting = false
  const tracer = Tracer.make({
    span(options) {
      if (options.name === "localbase.backend.inference") waiting = true
      return tracing.span(options)
    }
  })
  const g = await newGateway({ fake: true, noAuth: true, otel: true, tracer })
  const abort = new AbortController()
  const pending = g
    .fetch("/v1/chat/completions", {
      method: "POST",
      signal: abort.signal,
      headers: { "Content-Type": "application/json" },
      body: chatBody("hello")
    })
    .catch(() => undefined)
  try {
    expect(await waitFor(5000, () => waiting)).toBe(true)
  } finally {
    abort.abort()
    await pending
  }
  expect(await waitFor(3000, () => ended.some((s) => s.kind === "server"))).toBe(true)
  expect(g.llm.snapshot().active).toBe(0)
  expect(ended.map((s) => s.name).filter((name) => name.startsWith("localbase."))).toEqual([
    "localbase.backend.inference",
    "localbase.inference"
  ])
}, 15_000)

test("an oversized response chunk is discarded as soon as the limit is crossed", async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.alloc(1 << 20, 7))
    },
    cancel() {
      cancelled = true
    }
  })
  const result = await Effect.runPromise(readLimited(new Response(body), 12))
  expect(result).toEqual(Buffer.alloc(13, 7))
  expect(cancelled).toBe(true)
  expect(body.locked).toBe(false)
})
