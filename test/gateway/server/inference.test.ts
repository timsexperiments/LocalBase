// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The inference routes over the fake backend: what is refused, what comes back, and how a backend's failure is told. */
import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Result, Tracer } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { primary } from "../../../src/catalog/spec.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import type { HostProvider } from "../../../src/memory/host.ts"
import { artifact, model, ROLE_WEIGHTS, variant } from "../../../src/models/model.ts"
import { makeTracer, type RunSpan } from "../../../src/otlp/trace.ts"
import type { RuntimeFailure } from "../../../src/runtime/errors.ts"
import { cleanupStack, tempDir } from "../../fixture.ts"
import { noticeExitsLate } from "../../effects.ts"
import { writeShape } from "../../gguf/builder.ts"
import { addEachKind, newTestLibrary } from "../../library/helpers.ts"
import { PICTURES, safetensorsHeader } from "../../models/pictures.ts"
import { run, StepHost } from "../../runtime/llmtest.ts"
import {
  type Answer,
  cases,
  CHAT_MODEL,
  DECISION_MODEL,
  EMBEDDING_MODEL,
  type Gateway,
  newGateway,
  person,
  retryable,
  runOutOfMemory,
  waitFor
} from "../gatewaytest.ts"
import { totals } from "./usagetest.ts"
import { png } from "../infer/files.ts"
import { EDIT_MODEL, mediaGateway, MODALITIES, openModality, SPEECH_MODEL, TRANSCRIPTION_MODEL } from "./media.ts"

const cleanup = cleanupStack()
afterEach(async () => {
  for (const name of [
    "GGML_FAKE_CANCEL_LOG",
    "GGML_FAKE_CHAT_LOG",
    "GGML_FAKE_DELAY_MS",
    "GGML_FAKE_STARTUP_MS",
    "GGML_FAKE_TOOL_CALLS"
  ])
    delete process.env[name]
  await cleanup.run()
})

const CHAT = "/v1/chat/completions"
const EMBEDDINGS = "/v1/embeddings"
const DECISION = "/v1/systemone"

let g: Gateway
beforeAll(async () => {
  g = await newGateway({ fake: true, noAuth: true, host: new StepHost(50) })
})

const chat = (extra: object) => ({ model: CHAT_MODEL, messages: [{ role: "user", content: "x" }], ...extra })
const saying = (content: string, extra: object = {}) => chat({ messages: [{ role: "user", content }], ...extra })
const structured = (schema: object, name = "s") => ({
  response_format: { type: "json_schema", json_schema: { name, schema } }
})
const decide = (extra: object) => ({ model: DECISION_MODEL, state: null, questions: { q: { type: "noul" } }, ...extra })
const text = { type: "string" }
const closed = (properties: object, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false
})

const INVALID = "validation_failed"
const UNSUPPORTED = "unsupported_model_capability"
const TOO_LONG = "context_length_exceeded"
const tokens = (model: string) => `The input is about 27,634 tokens, but this ${model} accepts up to 8,192.`

describe("a request the client can fix is a 400 that says how", () => {
  cases<[string, string, string | object, string, param?: string | undefined, says?: string]>(
    [
      ["no model", CHAT, { messages: [] }, INVALID],
      ["a blank model", CHAT, { model: " ", messages: [] }, INVALID],
      ["no messages", CHAT, chat({ messages: [] }), INVALID, "messages"],
      ["an unknown role", CHAT, chat({ messages: [{ role: "robot", content: "x" }] }), INVALID],
      ["an empty assistant message", CHAT, chat({ messages: [{ role: "assistant" }] }), INVALID],
      ["a temperature out of range", CHAT, chat({ temperature: 3 }), INVALID],
      [
        "a tool choice with no tools",
        CHAT,
        chat({ tool_choice: { type: "function", function: { name: "x" } } }),
        INVALID
      ],
      ["not JSON", CHAT, "not json", INVALID],
      ["a bad schema name", CHAT, chat(structured({}, "bad name")), INVALID, "response_format"],
      ["a pattern", CHAT, chat(structured(closed({ a: { ...text, pattern: "x" } }))), "unsupported_json_schema"],
      [
        "an open object",
        CHAT,
        chat(structured({ type: "object", properties: { a: text } })),
        "unsupported_json_schema"
      ],
      ["an array at the root", CHAT, chat(structured({ type: "array", items: text })), "unsupported_json_schema"],
      ["an unknown keyword", CHAT, chat(structured({ type: "object", foo: 1 })), "invalid_json_schema"],
      ["an unknown type", CHAT, chat(structured({ type: "strng" })), "invalid_json_schema"],
      ["a required ghost", CHAT, chat(structured(closed({}, ["missing"]))), "invalid_json_schema"],
      ["chat with a decision model", CHAT, chat({ model: DECISION_MODEL }), INVALID, undefined, "decision model"],
      ["chat with an embedding model", CHAT, chat({ model: EMBEDDING_MODEL }), INVALID, undefined, "embeddings only"],
      ["a decision by a chat model", DECISION, decide({ model: CHAT_MODEL }), UNSUPPORTED],
      [
        "embeddings by a decision model",
        EMBEDDINGS,
        { model: DECISION_MODEL, input: "x" },
        INVALID,
        undefined,
        "decision model"
      ],
      ["embeddings by a chat model", EMBEDDINGS, { model: CHAT_MODEL, input: "x" }, UNSUPPORTED, "model", "/v1/models"],
      ["mixed embedding input", EMBEDDINGS, { model: EMBEDDING_MODEL, input: [1, "a"] }, INVALID],
      ["no questions", DECISION, decide({ questions: {} }), INVALID],
      [
        "a choice without words",
        DECISION,
        decide({ questions: { q: { type: "choice", criteria: { a: null } } } }),
        INVALID
      ],
      ["a score of one", DECISION, decide({ questions: { q: { type: "score", criteria: ["a"] } } }), INVALID],
      ["decision files", DECISION, decide({ files: ["x"] }), INVALID],
      ["an extra decision field", DECISION, decide({ extra: 1 }), INVALID],
      ["a full context", CHAT, saying("fake:context"), TOO_LONG, "messages"],
      ["a long chat", CHAT, saying("fake:batch"), TOO_LONG, "messages", tokens("model")],
      ["a long streamed chat", CHAT, saying("fake:batch", { stream: true }), TOO_LONG, "messages", tokens("model")],
      ["a long decision", DECISION, decide({ state: "fake:batch" }), TOO_LONG, "state", tokens("decision model")],
      ["a long decision, uncounted", DECISION, decide({ state: "fake:batch-plain" }), TOO_LONG, "state", "Shorten it"],
      [
        "a long embedding",
        EMBEDDINGS,
        { model: EMBEDDING_MODEL, input: "fake:batch" },
        TOO_LONG,
        "input",
        tokens("embedding model")
      ]
    ],
    async (_name, path, body, code, param, says) => {
      const r = await g.post(path, body)
      expect([r.status, r.error.type, r.error.code]).toEqual([400, "invalid_request_error", code])
      if (param !== undefined) expect(r.error.param).toBe(param)
      if (says !== undefined) expect(r.error.message).toContain(says)
    }
  )

  test("a refused request starts nothing, and an unknown model is 404", async () => {
    const own = await newGateway({ fake: true, noAuth: true })
    expect((await own.post(EMBEDDINGS, { model: CHAT_MODEL, input: "x" })).status).toBe(400)
    const unknown = await own.post(CHAT, chat({ model: "nope" }))
    expect([unknown.status, unknown.error.code]).toEqual([404, "model_not_found"])
    expect(own.llm.running().modelId).toBe("")
  })

  test("the request log names the error, never its message", async () => {
    const line = (code: string) =>
      g.logs.events("http.request").find((e) => e.message === `POST ${CHAT} -> 400` && e.ann["error_code"] === code)
    await g.chat("fake:batch")
    expect(line(TOO_LONG)?.ann["error_type"]).toBe("invalid_request_error")
    expect(g.logged()).not.toContain("27,634")
  })
})

describe("answers", () => {
  test("a chat names the public model, renames reasoning and is timed", async () => {
    const r = await g.chat("fake:reasoning")
    expect([r.status, r.json.model]).toEqual([200, CHAT_MODEL])
    expect(r.body).toContain(`"reasoning":"hm"`)
    expect(r.body).not.toContain("reasoning_content")
    expect(r.body).toContain("max_tokens=4096")
    expect(r.headers.get("server-timing")).toMatch(/^queue;dur=\d/)
  })

  test("a stream does the same and ends with [DONE]", async () => {
    const r = await g.chat("fake:reasoning", { stream: true })
    expect(r.headers.get("content-type")).toStartWith("text/event-stream")
    expect(r.body).toContain(`"reasoning":"hm"`)
    expect(r.body).not.toContain("reasoning_content")
    expect(r.body.endsWith("data: [DONE]\n\n")).toBe(true)
  })

  test("a stream the backend cuts short says so", async () => {
    expect((await g.chat("fake:truncated", { stream: true })).body).toContain("upstream_error")
  })

  test("the models are those that can be asked for", async () => {
    const { json } = await g.send("GET", "/v1/models")
    expect(json.object).toBe("list")
    expect(json.data.find((m: { id: string }) => m.id === CHAT_MODEL)).toMatchObject({
      object: "model",
      created: expect.any(Number),
      owned_by: "local-base",
      architecture: { input_modalities: ["text"], output_modalities: ["text"] }
    })
    expect((await g.send("GET", "/v1/models/" + CHAT_MODEL.replace("-", "%2D"))).json.id).toBe(CHAT_MODEL)
    const missing = await g.send("GET", "/v1/models/other")
    expect([missing.status, missing.error.code]).toEqual([404, "model_not_found"])
  })

  test("a kind of model with no runtime is 501", async () => {
    for (const [path, body] of [
      ["/v1/audio/speech", { model: "m", input: "hi", voice: "default" }],
      ["/v1/images/generations", { prompt: "a cat" }],
      ["/v1/videos", {}]
    ] as const) {
      const { status, error } = await g.post(path, body)
      expect([path, status, error.code]).toEqual([path, 501, "route_disabled"])
    }
  })

  test("embeddings and decisions", async () => {
    const embedded = await g.post(EMBEDDINGS, { model: EMBEDDING_MODEL, input: ["a", "b"] })
    expect([embedded.status, embedded.json.model]).toEqual([200, EMBEDDING_MODEL])
    const decided = await g.post(DECISION, decide({ state: "x" }))
    expect([decided.status, decided.body.includes(`"noul"`)]).toEqual([200, true])
  })

  test("structured output is checked before it is passed on", async () => {
    const reply = (json: string) =>
      g.chat(`fake:reply ${json}`, structured(closed({ a: { type: "integer", minimum: 1 } })))
    const good = await reply(`{"a":2}`)
    expect([good.status, good.headers.get("server-timing")]).toEqual([200, expect.stringContaining("prepare;dur=")])
    const bad = await reply(`{"a":0}`)
    expect([bad.status, bad.error.code]).toEqual([502, "structured_output_validation_failed"])
  })

  test("the engine's own json_schema and tools' schemas have limits, and no strict rules", async () => {
    const wide = { properties: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`p${i}`, text])) }
    const tools = (parameters: object) => ({ tools: [{ type: "function", function: { name: "f", parameters } }] })
    for (const extra of [{ json_schema: wide }, tools(wide)]) {
      const refused = await g.chat("fake:reply {}", extra)
      expect([refused.status, refused.error.code]).toEqual([400, INVALID])
      expect(refused.error.message).toContain("500 properties")
    }
    expect((await g.chat("fake:reply []", { json_schema: { type: "array", items: text } })).status).toBe(200)
  })

  test("a shared engine gets no choice of slot, and one limit on the reply", async () => {
    const log = join(tempDir(), "chat.log")
    process.env["GGML_FAKE_CHAT_LOG"] = log
    const own = await newGateway({ fake: true, noAuth: true })
    await own.chat("x", { n_predict: 7, top_k: 3, id_slot: 0, cache_prompt: true })
    const { body } = JSON.parse(fs.readFileSync(log, "utf8").trim())
    expect(body).toMatchObject({ n_predict: 7, top_k: 3 })
    for (const field of ["max_tokens", "id_slot", "cache_prompt"]) expect(body).not.toHaveProperty(field)
  })

  test("tools are refused once the model is known not to take them", async () => {
    const own = await newGateway({ fake: true, noAuth: true })
    const tools = { tools: [{ type: "function", function: { name: "f", parameters: closed({ s: text }) } }] }
    expect((await own.chat("x", tools)).status).toBe(200)
    let later: Answer | undefined
    await waitFor(5000, async () => (later = await own.chat("x", tools)).status !== 200)
    expect([later?.status, later?.error.code, later?.error.param]).toEqual([400, UNSUPPORTED, "tools"])
  })
})

const roomyButTiny: HostProvider = {
  topology: () => ({ unified: true, systemCapacity: 1 << 20, gpuWorkingSetBytes: 1 << 20 }),
  snapshot: Effect.succeed({ available: 60 * GIB, pressure: "normal" }),
  footprint: () => Effect.succeed(undefined)
}
const unified = (capacity: number, available: number): HostProvider => ({
  topology: () => ({ unified: true, systemCapacity: capacity * GIB, gpuWorkingSetBytes: 0 }),
  snapshot: Effect.succeed({ available: available * GIB, pressure: "normal" }),
  footprint: () => Effect.succeed(undefined)
})

describe("each kind of runtime", () => {
  test.each(Object.keys(MODALITIES))("%s: a model no memory can hold is refused for good", async (name) => {
    const { say, loaded } = await openModality(name, { host: roomyButTiny })
    const r = await say("hi")
    expect([r.status, r.error.code, r.headers.get("retry-after")]).toEqual([422, "model_too_large", null])
    expect(loaded()).toBe("")
  })

  test.each([
    ["chat", "fake:die"],
    ["chat", "fake:die-body"],
    ["embeddings", "fake:die"],
    ["decision", "fake:die"],
    ["image", "fake:die"],
    ["image", "fake:die-body"],
    ["speech", "fake:die"],
    ["speech", "fake:die-body"],
    ["transcription", "fake:die"],
    ["transcription", "fake:die-body"]
  ])("%s: a crash (%s) is a 503, and the next request starts the backend again", async (name, how) => {
    noticeExitsLate(300)
    const { say } = await openModality(name)
    // The others wait in the queue meanwhile. A request that crashes the backend isn't sent to it again.
    const [first, second, third] = await Promise.all([say(how), say(how), say("hi")])
    for (const crashed of [first, second]) {
      expect(retryable(crashed)).toEqual([503, "service_unavailable", true])
    }
    expect([third.status, third.error]).toEqual([200, {}])
  })

  test("chat: a crash in the middle of a stream ends it, and the next request starts the backend again", async () => {
    noticeExitsLate(300)
    const own = await newGateway({ fake: true, noAuth: true })
    const body = JSON.stringify(saying("fake:slow 200", { stream: true }))
    const streamed = await own.fetch(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body })
    const stream = streamed.body!.pipeThrough(new TextDecoderStream()).getReader()
    let said = ""
    const read = async () => {
      const { value, done } = await stream.read()
      said += value ?? ""
      return !done
    }
    while (!said.includes('"content":"') && (await read()));
    const next = own.chat("hi")
    await waitFor(5000, () => own.llm.activity().queued === 1)
    process.kill(own.llm.runningPid(), "SIGKILL")
    while (await read());
    expect(said).toContain("The upstream stream failed.")
    expect((await next).status).toBe(200)
  })
})

describe("a picture's size", () => {
  const editing = (g: Gateway, picture: Uint8Array, size?: string) => {
    const form = new FormData()
    for (const [name, value] of Object.entries({ model: EDIT_MODEL, prompt: "a", ...(size && { size }) })) {
      form.append(name, value)
    }
    form.append("image", new Blob([new Uint8Array(picture)], { type: "image/png" }), "a.png")
    return g.post("/v1/images/edits", form)
  }

  test("above the model's largest is refused with the sizes it makes", async () => {
    const { g } = await mediaGateway("image", EDIT_MODEL)
    const body = { model: EDIT_MODEL, prompt: "a", size: "1024x1024" }
    for (const r of [await g.post("/v1/images/generations", body), await editing(g, png(64, 64), body.size)]) {
      expect([r.status, r.error.param]).toEqual([400, "size"])
      expect(r.error.message).toBe(`size for model '${EDIT_MODEL}' must be one of 256x256, 512x512, 512x768, 768x512.`)
    }
    const auto = await g.post("/v1/images/generations", { ...body, size: "auto" })
    expect(auto.error.message).toEndWith("must be one of 256x256, 512x512, 512x768, 768x512.")
    expect((await g.post("/v1/images/generations", { ...body, size: 512 })).status).toBe(400)
    expect((await g.post("/v1/images/generations", { ...body, size: "512x768" })).status).toBe(200)
  })

  test("is checked against an imported model's own family", async () => {
    const { g, svc } = await mediaGateway("image", EDIT_MODEL)
    const { target } = await run(svc.d.gate!(EDIT_MODEL))
    fs.writeFileSync(join(target!.dir, "mine.safetensors"), safetensorsHeader(PICTURES.sd1))
    const v = variant({ id: "v", artifacts: [artifact({ filename: "mine.safetensors", role: ROLE_WEIGHTS })] })
    const mine = model({ id: "mine", tasks: ["image"], variants: [v] })
    svc.d.gate = (modelId) =>
      Effect.succeed({ target: { ...target!, modelId, model: mine, variant: v, imported: true } })
    const ask = (size: string) => g.post("/v1/images/generations", { model: "mine", prompt: "a", size })
    const large = await ask("1024x1024")
    expect([large.status, large.error.param]).toEqual([400, "size"])
    expect(large.error.message).toBe("size for model 'mine' must be one of 256x256, 512x512, 512x768, 768x512.")
    expect((await ask("512x768")).status).toBe(200)
  })

  test("is scaled down for an edit of a larger picture that names none", async () => {
    const { g } = await mediaGateway("image", EDIT_MODEL)
    const made = async (width: number, height: number) => {
      const { json } = await editing(g, png(width, height))
      return /Size: (\d*x?\d*),/.exec(Buffer.from(json.data[0].b64_json, "base64").toString("latin1"))?.[1]
    }
    expect([await made(512, 768), await made(1024, 1536)]).toEqual(["", "512x768"])
  })
})

test.each([
  ["a reserve that rules the model out", unified(8, 7), 422, "model_too_large", false, "after the safety reserve"],
  ["memory that is low right now", unified(64, 10), 503, "insufficient_memory", true, ""]
] as const)("%s", async (_name, host, status, code, retry, says) => {
  const r = await (await newGateway({ fake: true, noAuth: true, host })).chat("hi")
  expect([r.status, r.error.code, r.headers.has("retry-after")]).toEqual([status, code, retry])
  expect(r.error.message).toContain(says)
})

describe("an emergency stop", () => {
  const emergency = async () => {
    const host = new StepHost(50)
    const own = await newGateway({ fake: true, noAuth: true, host })
    return { own, critical: () => runOutOfMemory(own, host) }
  }

  test("answers a waiting request 503", async () => {
    process.env["GGML_FAKE_DELAY_MS"] = "2000"
    const { own, critical } = await emergency()
    const [r] = await Promise.all([own.chat("hi"), critical()])
    expect(retryable(r)).toEqual([503, "service_unavailable", true])
  }, 30_000)

  test("ends a stream with an error event", async () => {
    const { own, critical } = await emergency()
    const [r] = await Promise.all([own.chat("fake:slow 200", { stream: true }), critical()])
    expect([r.status, r.body.includes("chat.completion.chunk"), r.body.includes("[DONE]")]).toEqual([200, true, false])
    const last = r.body.trimEnd().split("\n").at(-1)
    expect(last).toContain(`"code":"service_unavailable"`)
    expect(last).toContain(`"type":"api_error"`)
  }, 30_000)
})

test("a model is held from the moment it starts loading", async () => {
  process.env["GGML_FAKE_STARTUP_MS"] = "800"
  const own = await newGateway({ fake: true, noAuth: true })
  expect(own.llm.loadedOrLoading()).toEqual([])
  const done = own.chat("hi")
  expect(await waitFor(5000, () => own.llm.loadedOrLoading().includes(CHAT_MODEL))).toBe(true)
  expect(own.llm.running().modelId).toBe("")
  expect((await done).status).toBe(200)
})

describe("an unload that gives up", () => {
  interface Unloadable {
    acquire(id: string): Effect.Effect<{ release(): void }, RuntimeFailure>
    unload(id: string, waitMs: number): Effect.Effect<number, RuntimeFailure>
  }
  const failure = async <A>(e: Effect.Effect<A, RuntimeFailure>) => {
    const r = await run(Effect.result(Effect.timeoutOption(e, "100 millis")))
    return Result.isFailure(r) ? r.failure._tag : "none"
  }

  test.each([
    ["llm", async () => (await newGateway({ fake: true, noAuth: true })).llm, CHAT_MODEL],
    ["service", async () => (await mediaGateway("stt", TRANSCRIPTION_MODEL)).svc, TRANSCRIPTION_MODEL]
  ] as ReadonlyArray<readonly [string, () => Promise<Unloadable>, string]>)(
    "%s: leaves the other one draining",
    async (_name, open, id) => {
      const runtime = await open()
      const held = await run(runtime.acquire(id))
      const patient = run(Effect.result(runtime.unload(id, 20_000)))
      const refused = async () => (await failure(runtime.acquire(id))) === "UnloadingError"
      expect(await waitFor(5000, refused)).toBe(true)
      expect(await failure(runtime.unload(id, 50))).toBe("BusyError")
      expect(await refused()).toBe(true)
      held.release()
      expect(Result.isSuccess(await patient)).toBe(true)
    },
    30_000
  )
})

describe("limits on what a backend sends", () => {
  test("a buffered answer over the limit says so", async () => {
    const small = await newGateway({ fake: true, noAuth: true, relayBodyLimit: 64 })
    const r = await small.chat("hi")
    expect([r.status, r.error.code]).toEqual([502, "upstream_error"])
    expect(r.error.message).toContain("a response larger than 64 bytes")
  })

  test("an in-app call over the limit is refused", async () => {
    const small = await newGateway({ noAuth: true, callBodyLimit: 64 })
    const r = await small.as(person("no-auth"), "GET", "/v1/models")
    expect([r.status, r.error.code]).toEqual([502, "upstream_error"])
    expect(r.error.message).toContain("larger than 64 bytes")
  })

  test("a stream that goes quiet ends with an error, and so does the backend's work", async () => {
    const cancelLog = join(cleanup.dir(), "cancel.log")
    process.env["GGML_FAKE_CANCEL_LOG"] = cancelLog
    const own = await newGateway({ fake: true, noAuth: true, streamIdleLimitMs: 300 })
    const r = await own.chat("fake:stall", { stream: true })
    expect(r.body).toContain(`"content":"hello`)
    expect(r.body).toContain("The model stopped sending output for 300ms.")
    expect(await waitFor(5000, () => fs.existsSync(cancelLog))).toBe(true)
  })

  test("a stream may take its time to start", async () => {
    process.env["GGML_FAKE_DELAY_MS"] = "900"
    const own = await newGateway({ fake: true, noAuth: true, streamIdleLimitMs: 300 })
    expect((await own.chat("fake:burst 5", { stream: true })).body).toContain("[DONE]")
  })

  test("a speech backend that stays busy is stopped, and the next request starts it again", async () => {
    const { g: own, svc } = await mediaGateway("tts", SPEECH_MODEL, { speechBusyForMs: 500 })
    const speak = (input: string) => own.post("/v1/audio/speech", { model: SPEECH_MODEL, input, voice: "default" })
    expect(retryable(await speak("fake:busy"))).toEqual([503, "backend_busy", true])
    expect(svc.running()).toBe("")
    expect((await speak("hello")).status).toBe(200)
  })
})

describe("a lookup that fails is not an answer about what was looked up", () => {
  const imported = (model: string) => chat({ model })

  test.each<[string, string, object]>([
    ["a key", "/_localbase/api-keys", { action: "revoke", keyId: "key_missing" }],
    ["an imported chat model", CHAT, imported("imported-x")],
    ["an imported embedding model", EMBEDDINGS, { model: "imported-x", input: "hi" }],
    ["an imported decision model", DECISION, decide({ model: "imported-x" })]
  ])("%s", async (_name, path, body) => {
    const own = await newGateway({ fake: true, noAuth: true, withLibrary: true })
    expect((await own.post(path, body)).status).toBe(404)
    await Effect.runPromise(own.store.close)
    expect(retryable(await own.post(path, body))).toEqual([503, "service_unavailable", true])
  })

  test("an imported model is known by what it was imported for", async () => {
    const own = await newGateway({ fake: true, noAuth: true, withLibrary: true })
    const row = JSON.stringify({ id: "imported-embed", name: "Imported", tasks: ["embeddings"] })
    await Effect.runPromise(own.store.saveImportedModel("imported-embed", row))
    const r = await own.post(CHAT, imported("imported-embed"))
    expect([r.status, r.body.includes("is imported for embeddings, not chat")]).toEqual([400, true])
  })

  test("tools are refused for an imported model that is known not to use them", async () => {
    const library = await newTestLibrary()
    await addEachKind(library)
    const own = await newGateway({ fake: true, noAuth: true, library })
    const tools = [{ type: "function", function: { name: "look_up", parameters: closed({ q: text }) } }]
    const codeFor = async (model: string) => retryable(await own.post(CHAT, chat({ model, tools })))[1]
    expect(await codeFor("plain")).toBe(UNSUPPORTED)
    for (const model of ["able", "unsaid"]) expect([model, await codeFor(model)]).not.toEqual([model, UNSUPPORTED])
    const before = JSON.parse((await own.as(undefined, "GET", "/v1/models")).body) as {
      data: Array<Record<string, unknown>>
    }
    const able = before.data.find((m) => m["id"] === "able")
    expect(able?.["capabilities"]).toEqual([{ id: "tool-calling", source: "detected" }])
    // Nor for one that only failed a try.
    const weights = (await run(library.importedById("able")))!.model.variants[0]!.artifacts.find(
      (x) => x.role === "weights"
    )!
    const subject = { modelId: "able", artifactSha256: weights.sha256, engine: "e", template: "t" }
    await run(library.store.beginToolTry(subject))
    for (let i = 0; i < 3; i++) await run(library.store.recordToolMiss(subject))
    const listed = JSON.parse((await own.as(undefined, "GET", "/v1/models")).body) as typeof before
    expect(listed.data.find((m) => m["id"] === "able")?.["capabilities"]).toEqual([])
    expect(await codeFor("able")).not.toBe(UNSUPPORTED)
  })
})

describe("whether a model uses tools", () => {
  const tools = [{ type: "function", function: { name: "look_up", parameters: closed({ q: text }) } }]
  const known = async (g: Gateway) => {
    const sha = primary(g.llm.d.catalog.byId(CHAT_MODEL)!)!.sha256
    return (await run(g.store.toolCheckFor(CHAT_MODEL, sha)))?.usesTools
  }
  const calls = (args: string, extra: object = {}) => saying(`fake:call look_up ${args}`, { tools, ...extra })
  const steps = [["look_up", { q: "tides" }]]
  const ready = (g: Gateway) =>
    waitFor(
      5000,
      async () =>
        (await run(g.store.runtimeCapabilitiesFor(CHAT_MODEL, primary(g.llm.d.catalog.byId(CHAT_MODEL)!)!.sha256))) !==
        undefined
    )

  test.each<[string, object, true | undefined]>([
    ["a call", calls('{"q":"tides"}'), true],
    ["a streamed call", saying(`fake:steps ${JSON.stringify(steps)}`, { tools, stream: true }), true],
    ["a call that was forced", calls('{"q":"tides"}', { tool_choice: "required" }), undefined],
    ["a call that can't be read", calls('{"q":'), undefined],
    ["a call of a tool nobody offered", saying("fake:call other {}", { tools }), undefined],
    ["a call without any tools offered", saying("fake:call look_up {}"), undefined],
    ["a call written as text", saying('fake:reply <tool_call>{"name":"look_up"}</tool_call>', { tools }), undefined]
  ])("%s in use", async (_name, body, want) => {
    process.env["GGML_FAKE_TOOL_CALLS"] = "1"
    const own = await newGateway({ fake: true, noAuth: true })
    await own.chat("hello")
    expect(await ready(own)).toBe(true)
    await Bun.sleep(50) // what it reported is kept a moment before it can be added to
    expect((await own.post(CHAT, body)).status).toBe(200)
    expect(await known(own)).toBe(want)
  })

  test("a try counts as no use, is logged as no request and leaves the gateway idle", async () => {
    const own = await newGateway({ fake: true, noAuth: true, countUsage: true })
    own.llm.d.spareAfterMs = 50
    writeShape(join(own.llm.d.modelsDir, primary(own.llm.d.catalog.byId(CHAT_MODEL)!)!.filename))
    process.env["GGML_FAKE_TOOL_CALLS"] = "1"
    await own.chat("hello")
    const busy: Array<boolean> = []
    const host = async () =>
      JSON.parse((await own.send("GET", "/_localbase/host")).body) as { host: { activity: { busy: boolean } } }
    await waitFor(10_000, async () => {
      busy.push((await host()).host.activity.busy)
      return (await known(own)) !== undefined
    })
    expect([await known(own), busy.includes(true)]).toEqual([false, false])
    expect((await totals(own)).requests).toBe(1)
    expect(own.logs.events("inference.completed")).toHaveLength(1)
    expect(own.logs.events("http.request").filter((e) => e.message.includes(CHAT))).toHaveLength(1)
    // A request with tools still goes through, and one that works corrects the result.
    expect((await own.post(CHAT, chat({ tools }))).status).toBe(200)
    expect(await known(own)).toBe(false)
    expect((await own.post(CHAT, calls('{"q":"tides"}'))).status).toBe(200)
    expect(await known(own)).toBe(true)
  })
})

test("a client that leaves before the backend answers is cancelled, not failed", async () => {
  process.env["GGML_FAKE_DELAY_MS"] = "10000"
  const ended: Array<RunSpan> = []
  const tracing = makeTracer({ sampler: "parentbased_always_on", sampleRatio: 1 }, (s) => ended.push(s))
  let waiting = false
  const tracer = Tracer.make({
    span(options) {
      if (options.kind === "client") waiting = true
      return tracing.span(options)
    }
  })
  const own = await newGateway({ fake: true, noAuth: true, otel: true, tracer })
  const abort = new AbortController()
  const pending = own.chat("hello", {}, { signal: abort.signal }).catch(() => undefined)
  expect(await waitFor(5000, () => waiting)).toBe(true)
  abort.abort()
  await pending
  expect(await waitFor(3000, () => ended.some((s) => s.kind === "server"))).toBe(true)
  expect(own.llm.snapshot().active).toBe(0)
  const inference = ended.filter((s) => s.kind === "client")
  expect(inference.map((s) => [s.attributes.get("localbase.outcome"), s.attributes.has("error.type")])).toEqual([
    ["cancelled", false]
  ])
}, 15_000)
