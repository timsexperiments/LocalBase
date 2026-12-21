// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The /v1 inference handlers over HTTP, with a fake LLM runtime in front of a fake backend on a
// port the system picks: what the relay sends and answers, /v1/models, and the routes whose runtime
// isn't configured.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createOpenAI } from "@ai-sdk/openai"
import { generateText, stepCountIs, tool } from "ai"
import { z } from "zod"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { builtInCatalog } from "../../../src/catalog/catalog.ts"
import * as ApiError from "../../../src/gateway/httpx/errors.ts"
import { transcription } from "../../../src/gateway/infer/audio.ts"
import { chat, embeddings } from "../../../src/gateway/infer/chat.ts"
import { Handler, type LLMLease, type LLMRuntime } from "../../../src/gateway/infer/handler.ts"
import { imageGeneration } from "../../../src/gateway/infer/images.ts"
import { listModels, retrieveModel } from "../../../src/gateway/infer/models.ts"
import { speech } from "../../../src/gateway/infer/speech.ts"
import { videoCreate, videoJob } from "../../../src/gateway/infer/videos.ts"
import { ModelNotFoundError } from "../../../src/runtime/errors.ts"
import { emptyConfig } from "../../../src/store/config.ts"

const MODEL = "test-model"
let backend: ReturnType<typeof Bun.serve>
const received: Array<{
  readonly path: string
  readonly body: Record<string, unknown>
  readonly traceparent: string | null
}> = []
let releases = 0

beforeAll(() => {
  backend = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = (await req.json()) as Record<string, unknown> // the relay sends JSON
      received.push({ path: new URL(req.url).pathname, body, traceparent: req.headers.get("traceparent") })
      const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
      if (last?.content === "call ping" && Array.isArray(body.tools)) {
        return Response.json({
          id: "c",
          object: "chat.completion",
          created: 1,
          model: "backend",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "call_ping", type: "function", function: { name: "ping", arguments: '{"id":"example"}' } }
                ]
              }
            }
          ],
          usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 }
        })
      }
      if (body["stream"] === true) {
        const events =
          `data: {"model":"/models/x.gguf","choices":[{"index":0,"delta":{"content":"hi","reasoning_content":"r"}}]}\n\n` +
          `data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n` +
          "data: [DONE]\n\n"
        return new Response(events, { headers: { "content-type": "text/event-stream" } })
      }
      if (new URL(req.url).pathname === "/v1/embeddings") {
        return Response.json({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.5] }],
          model: "x",
          usage: { prompt_tokens: 1, total_tokens: 1 }
        })
      }
      return Response.json({
        id: "c",
        object: "chat.completion",
        created: 1,
        model: "/models/x.gguf",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "hello", reasoning_content: "why" },
            finish_reason: "stop"
          }
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      })
    }
  })
})

afterAll(() => {
  void backend.stop(true)
})

const lease = (): LLMLease => ({
  modelId: MODEL,
  spec: undefined,
  plan: { ctxSize: 4096, parallel: { slots: 1 } },
  baseUrl: `http://127.0.0.1:${backend.port}`,
  waitedMs: 0,
  active: 1,
  slots: 1,
  waiting: 0,
  release: () => {
    releases++
  },
  interrupted: () => false
})

const llm: LLMRuntime = {
  config: () => ({ ...emptyConfig(), ctxSize: 4096, active: { llm: MODEL } }),
  running: () => ({ modelId: "", plan: undefined }),
  plan: () => Effect.fail(new ModelNotFoundError()),
  resolve: (model) => (model === MODEL ? Effect.succeed(model) : Effect.fail(new ModelNotFoundError())),
  acquire: () => Effect.sync(lease)
}

const h = new Handler({
  modelsDir: () => "/nonexistent",
  catalog: builtInCatalog(),
  memoryGB: 16,
  runtimes: { llm },
  otel: false,
  noAuth: true,
  importedTask: () => Effect.succeed(""),
  reportReads: () => Effect.succeed({})
})

const answer = <R>(e: Effect.Effect<HttpServerResponse.HttpServerResponse, ApiError.ApiError, R>) =>
  e.pipe(Effect.catchTag("ApiError", (err) => Effect.succeed(ApiError.toResponse(err))))

const app = Layer.mergeAll(
  HttpRouter.add("POST", "/v1/responses", answer(chat(h, true))),
  HttpRouter.add("POST", "/v1/chat/completions", answer(chat(h))),
  HttpRouter.add("POST", "/v1/embeddings", answer(embeddings(h))),
  HttpRouter.add("POST", "/v1/audio/speech", answer(speech(h))),
  HttpRouter.add("POST", "/v1/audio/transcriptions", answer(transcription(h))),
  HttpRouter.add("POST", "/v1/images/generations", answer(imageGeneration(h))),
  HttpRouter.add("POST", "/v1/videos", answer(videoCreate(h))),
  HttpRouter.add("*", "/v1/videos/:id", answer(videoJob(h, "status", "00000000-0000-0000-0000-000000000000"))),
  HttpRouter.add("GET", "/v1/models", answer(listModels(h))),
  HttpRouter.add("*", "/v1/models/*", answer(retrieveModel(h)))
)

const call = async (method: string, path: string, body?: unknown) => {
  const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true })
  try {
    const init: RequestInit =
      body === undefined
        ? { method }
        : { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } }
    const res = await handler(new Request(`http://127.0.0.1${path}`, init))
    return { status: res.status, headers: res.headers, text: await res.text() }
  } finally {
    await dispose()
  }
}

describe("chat", () => {
  test("relays a JSON answer under the public model id, with the default max_tokens", async () => {
    releases = 0
    received.length = 0
    const r = await call("POST", "/v1/chat/completions", { model: MODEL, messages: [{ role: "user", content: "hi" }] })
    expect(r.status).toBe(200)
    const out = JSON.parse(r.text)
    expect(out.model).toBe(MODEL)
    expect(out.choices[0].message).toEqual({ role: "assistant", content: "hello", reasoning: "why" })
    expect(received[0]?.path).toBe("/v1/chat/completions")
    expect(received[0]?.body["max_tokens"]).toBe(4096)
    expect(received[0]?.body["model"]).toBe(MODEL)
    expect(r.headers.get("server-timing")).not.toBeNull()
    expect(releases).toBe(1)
  })

  test("streams events and releases the lease when the stream ends", async () => {
    releases = 0
    const r = await call("POST", "/v1/chat/completions", {
      model: MODEL,
      stream: true,
      messages: [{ role: "user", content: "hi" }]
    })
    expect(r.status).toBe(200)
    expect(r.headers.get("content-type")).toContain("text/event-stream")
    expect(r.text).toContain('"reasoning":"r"')
    expect(r.text).toContain('"model":"test-model"')
    expect(r.text.endsWith("data: [DONE]\n\n")).toBe(true)
    expect(releases).toBe(1)
  })

  test("passes the caller's trace context through without an exporter", async () => {
    received.length = 0
    const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true })
    const tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    await handler(
      new Request("http://127.0.0.1/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", traceparent: tp },
        body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] })
      })
    ).then((r) => r.text())
    await dispose()
    expect(received[0]?.traceparent).toBe(tp)
  })

  test("refuses an invalid request before the backend", async () => {
    const r = await call("POST", "/v1/chat/completions", { model: MODEL, messages: [] })
    expect(r.status).toBe(400)
    expect(JSON.parse(r.text).error).toMatchObject({ code: "validation_failed", param: "messages" })
  })

  test("an unknown model is a 404", async () => {
    const r = await call("POST", "/v1/chat/completions", { model: "nope", messages: [{ role: "user", content: "hi" }] })
    expect(r.status).toBe(404)
    expect(JSON.parse(r.text).error.code).toBe("model_not_found")
  })
})

test("embeddings relay", async () => {
  const r = await call("POST", "/v1/embeddings", { model: MODEL, input: "hi" })
  expect(r.status).toBe(200)
  expect(JSON.parse(r.text).model).toBe(MODEL)
})

describe("models", () => {
  test("the list has the configured LLM, data before object as Go's map", async () => {
    const r = await call("GET", "/v1/models")
    expect(r.status).toBe(200)
    expect(r.text.startsWith('{"data":[')).toBe(true)
    const out = JSON.parse(r.text)
    expect(out.object).toBe("list")
    expect(out.data).toEqual([
      {
        id: MODEL,
        object: "model",
        created: 1670000000,
        owned_by: "local-base",
        architecture: { input_modalities: ["text"], output_modalities: ["text"] }
      }
    ])
  })

  test("retrieve: percent-decoded id, 404 for an unknown one, 405 for another method", async () => {
    expect((await call("GET", "/v1/models/test%2Dmodel")).status).toBe(200)
    const missing = await call("GET", "/v1/models/other")
    expect(missing.status).toBe(404)
    expect(JSON.parse(missing.text).error.code).toBe("model_not_found")
    const post = await call("POST", "/v1/models/test-model")
    expect(post.status).toBe(405)
    expect(post.headers.get("allow")).toBe("GET")
  })
})

describe("routes without their runtime", () => {
  test("speech, transcription, images and videos answer 501", async () => {
    for (const path of ["/v1/audio/speech", "/v1/images/generations", "/v1/videos"]) {
      const body =
        path === "/v1/audio/speech"
          ? { model: "m", input: "hi", voice: "default" }
          : path === "/v1/videos"
            ? {}
            : { prompt: "a cat" }
      const r = await call("POST", path, body)
      expect([path, r.status]).toEqual([path, 501])
      expect(JSON.parse(r.text).error.code).toBe("route_disabled")
    }
  })

  test("a video job that doesn't exist is a 404", async () => {
    const r = await call("GET", "/v1/videos/x")
    expect(r.status).toBe(404)
    expect(JSON.parse(r.text).error.code).toBe("video_job_not_found")
    const put = await call("PUT", "/v1/videos/x")
    expect(put.status).toBe(405)
    expect(put.headers.get("allow")).toBe("GET, DELETE")
  })
})

test("stateless Responses translates function history, text and token usage", async () => {
  const r = await call("POST", "/v1/responses", {
    model: MODEL,
    store: false,
    instructions: "Be brief",
    max_output_tokens: 50,
    tools: [{ type: "function", name: "ping", parameters: { type: "object" } }],
    input: [
      { role: "user", content: [{ type: "input_text", text: "ping" }] },
      { type: "function_call", call_id: "abc", name: "ping", arguments: "{}" },
      { type: "function_call_output", call_id: "abc", output: "ok" }
    ]
  })
  expect(r.status, r.text).toBe(200)
  const out = JSON.parse(r.text)
  expect(out.output[0].content[0].text).toBe("hello")
  expect(out.usage.total_tokens).toBe(2)
  expect(out.model).toBe(MODEL)
  expect(received.at(-1)?.body).toMatchObject({
    max_tokens: 50,
    messages: [
      { role: "system", content: "Be brief" },
      { role: "user", content: "ping" },
      { role: "assistant", tool_calls: [{ id: "abc" }] },
      { role: "tool", content: "ok", tool_call_id: "abc" }
    ]
  })
})
test("Responses streams typed events and rejects unsupported requests before admission", async () => {
  releases = 0
  const r = await call("POST", "/v1/responses", { model: MODEL, input: "hello", stream: true })
  expect(r.status, r.text).toBe(200)
  const events = r.text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5)))
  expect(events[0].type).toBe("response.created")
  expect(events.find((e) => e.type === "response.output_text.delta").delta).toBe("hi")
  expect(events.at(-1).response.output[0].content[0].text).toBe("hi")
  expect(events.at(-1).type).toBe("response.completed")
  expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i))
  expect(releases).toBe(1)
  const count = received.length
  for (const extra of [
    { store: true },
    { previous_response_id: "x" },
    { tools: [{ type: "web_search" }] },
    { input: [null] }
  ]) {
    expect((await call("POST", "/v1/responses", { model: MODEL, input: "hi", ...extra })).status).toBe(400)
  }
  expect(received.length).toBe(count)
})

test("AI SDK returns a function result to stateless Responses in the next step", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => handler(r) })
  try {
    const provider = createOpenAI({ apiKey: "fixture", baseURL: "http://127.0.0.1:" + server.port + "/v1" })
    const reply = await generateText({
      model: provider(MODEL),
      maxRetries: 0,
      prompt: "call ping",
      providerOptions: { openai: { store: false } },
      tools: { ping: tool({ inputSchema: z.object({ id: z.string() }), execute: async ({ id }) => "pong " + id }) },
      stopWhen: stepCountIs(2)
    })
    expect(reply.steps.length).toBe(2)
    expect(reply.text).toBe("hello")
    const messages = received.at(-1)?.body.messages as Array<Record<string, unknown>>
    expect(messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_ping", content: "pong example" })
  } finally {
    await server.stop(true)
    await dispose()
  }
})
