// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Logger, Option, Tracer } from "effect"
import { HttpClient } from "effect/http"
import { join } from "node:path"
import * as ApiError from "../../src/gateway/httpx/errors.ts"
import * as localhttp from "../../src/localhttp/localhttp.ts"
import { Handler, LevelInfo } from "../../src/obs/handler.ts"
import { resolveOtelWithEnvironment, type OtelConfig } from "../../src/obs/otelresolve.ts"
import { Sink } from "../../src/obs/sink.ts"
import { eventLogger } from "../../src/obs/Telemetry.ts"
import { startWith, type Runtime } from "../../src/otlp/runtime.ts"
import { correlation, extract, inject, makeTracer, RunSpan } from "../../src/otlp/trace.ts"
import { cleanup, read, tempDir } from "../obs/helpers.ts"
import { collector } from "./collector.ts"

const TRACE = "0af7651916cd43dd8448eb211c80319c"
const PARENT = "b7ad6b7169203331"
const TRACEPARENT = `00-${TRACE}-${PARENT}-01`

const collectors: Array<ReturnType<typeof collector>> = []
const listen = (respond?: Parameters<typeof collector>[0]) => {
  const c = collector(respond)
  collectors.push(c)
  return c
}
afterEach(() => {
  for (const c of collectors.splice(0)) c.stop()
})
afterAll(cleanup)

const config = (endpoint: string, env: Record<string, string> = {}, headers = ""): OtelConfig =>
  resolveOtelWithEnvironment(endpoint, headers, 100).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.runSync
  )

/** Runs a program with export on and its logs written to a fresh event log; closing sends the rest. */
const exporting = async <A, E>(cfg: OtelConfig, program: (runtime: Runtime) => Effect.Effect<A, E>) => {
  const logs = join(tempDir(), "logs")
  const sink = Sink.openSync(logs)
  const handler = new Handler(sink, LevelInfo)
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* startWith(cfg, handler)
          if (runtime === undefined) throw new Error("export is off")
          yield* program(runtime).pipe(
            Effect.withTracer(runtime.tracer),
            Effect.provide(Logger.layer([eventLogger(handler, { correlate: true })]))
          )
        })
      )
    )
  } finally {
    sink.close()
  }
  return { local: read(join(logs, "events.jsonl")), handler }
}

test("one request's nested operations arrive as one linked trace", async () => {
  const c = listen()
  let downstream: Record<string, string> = {}
  const load = Effect.fn("model.load")(function* () {
    yield* Effect.logInfo("Loaded.").pipe(Effect.annotateLogs({ event: "runtime.ready" }))
    downstream = inject(yield* Effect.currentSpan)
  })
  const admit = Effect.fn("memory.admit")(function* () {
    yield* load().pipe(Effect.withSpan("lease.handoff"))
  })
  await exporting(config(c.url), () =>
    admit().pipe(
      Effect.withSpan("POST /v1/chat/completions", {
        kind: "server",
        parent: extract({ traceparent: TRACEPARENT, tracestate: "vendor=1" })
      })
    )
  )
  const spans = new Map(c.spans().map((s) => [s.name, s]))
  expect([...spans.keys()].sort()).toEqual(["POST /v1/chat/completions", "lease.handoff", "memory.admit", "model.load"])
  const id = (name: string) => spans.get(name)?.spanId
  expect([...spans.values()].map((s) => s.traceId)).toEqual(Array(4).fill(TRACE))
  expect(spans.get("POST /v1/chat/completions")?.parentSpanId).toBe(PARENT)
  expect(spans.get("memory.admit")?.parentSpanId).toBe(id("POST /v1/chat/completions")!)
  expect(spans.get("lease.handoff")?.parentSpanId).toBe(id("memory.admit")!)
  expect(spans.get("model.load")?.parentSpanId).toBe(id("lease.handoff")!)
  expect(downstream).toEqual({ traceparent: `00-${TRACE}-${id("model.load")}-01`, tracestate: "vendor=1" })
  expect(c.logs()).toMatchObject([
    {
      severity: "INFO",
      body: "Loaded.",
      attributes: { "event.name": "runtime.ready" },
      traceId: TRACE,
      spanId: id("model.load")
    }
  ])
})

test("no prompt, key or token leaves the process in a span or a log record", async () => {
  const c = listen()
  const secrets = [
    "hf_SECRETsecret123",
    "lb_SECRETsecret456",
    "sk-SECRETsecret789",
    "SECRET-bearer",
    "SECRET-json-token",
    "SECRET-prompt",
    "SECRET-query",
    "SECRET-header",
    "SECRET-password",
    "SECRET-signature",
    "SECRET-person",
    "SECRET disk",
    "SECRET dir",
    "SECRET-model"
  ]
  const boom = Effect.fn("boom.typed")(function* () {
    const cause = new Error("inner Authorization: Bearer SECRET-bearer")
    yield* Effect.fail(new Error("refused hf_SECRETsecret123", { cause }))
  })
  const signed = "https://cdn.example.com/f?X-Amz-Expires=60&X-Amz-Signature=SECRET-signature"
  const failures: Array<Effect.Effect<unknown, unknown>> = [
    boom(),
    Effect.die(new Error("defect lb_SECRETsecret456")).pipe(Effect.withSpan("boom.defect")),
    Effect.fail(new Error("Download failed.", { cause: new Error(`GET ${signed}`) })).pipe(
      Effect.withSpan("boom.signed")
    ),
    Effect.fail(
      new Error("SECRET-person@example.com at /Users/SECRET-person/models and C:\\Users\\SECRET-person\\models")
    ).pipe(Effect.withSpan("boom.identity")),
    Effect.fail(new Error("ENOENT: open '/Volumes/SECRET disk/a b.gguf'; moved to /private/var/SECRET dir/x")).pipe(
      Effect.withSpan("boom.path")
    ),
    Effect.fail(ApiError.modelNotFound("SECRET-model")).pipe(Effect.withSpan("boom.answer")),
    Effect.fail({ token: "SECRET-json-token" }).pipe(Effect.withSpan("boom.object")),
    Effect.fail('bad body {"prompt": "SECRET-prompt"}').pipe(Effect.withSpan("boom.content"))
  ]
  const leaky = Effect.gen(function* () {
    yield* Effect.annotateCurrentSpan({
      authorization: "SECRET-header",
      prompt: "SECRET-prompt",
      "url.full": "https://user:SECRET-password@example.com/file?X-Signature=SECRET-query",
      "url.query": "X-Signature=SECRET-query",
      "http.response.header.location": "https://example.com/?sig=SECRET-query",
      note: "key sk-SECRETsecret789",
      "gen_ai.usage.input_tokens": 7
    })
    const span = yield* Effect.currentSpan
    span.event("password=SECRET-password", 0n, { api_key: "SECRET-header" })
    yield* Effect.logError("Failed.", new Error("hf_SECRETsecret123 SECRET-person@example.com"))
    for (const failure of failures) yield* Effect.exit(failure)
  })
  await exporting(config(c.url), () => leaky.pipe(Effect.withSpan("leaky hf_SECRETsecret123")))
  const spans = c.spans()
  expect(spans.length).toBe(9)
  expect(c.raw()).not.toContain(join(import.meta.dir, ".."))
  const messages = Object.fromEntries(spans.map((s) => [s.name, s.status.message]))
  expect(messages["boom.path"]).toBe("ENOENT: open '<path>'; moved to <path>")
  expect(messages["boom.answer"]).toBe("model_not_found")
  for (const secret of secrets) expect([secret, c.raw().includes(secret)]).toEqual([secret, false])
  const typed = spans.find((s) => s.name === "boom.typed")
  expect(typed?.status).toEqual({ code: 2, message: "refused [REDACTED]" })
  expect(typed?.events[0]?.attributes["exception.stacktrace"]).toContain("[cause]")
  const parent = spans.find((s) => s.name.startsWith("leaky"))
  expect(parent?.attributes).toMatchObject({
    "url.full": "https://[REDACTED]@example.com/file",
    "gen_ai.usage.input_tokens": 7,
    authorization: "[REDACTED]"
  })
})

test("the HTTP client's own spans carry no query or headers", async () => {
  const c = listen()
  const upstream = listen()
  await exporting(config(c.url), () =>
    HttpClient.get(`${upstream.url}/f?sig=SECRET-query`, { headers: { "x-custom": "SECRET-header" } }).pipe(
      Effect.provide(localhttp.layer(1000))
    )
  )
  expect(c.spans().length).toBe(1)
  expect(c.raw()).not.toContain("SECRET")
})

describe("sampling", () => {
  const sampled = (env: Record<string, string>, parent?: string) => {
    const tracer = makeTracer({
      sampler: env["OTEL_TRACES_SAMPLER"] ?? "parentbased_traceidratio",
      sampleRatio: Number(env["ratio"] ?? 1)
    })
    return Effect.runSync(
      Effect.currentSpan.pipe(
        Effect.map((s) => s.sampled),
        Effect.withSpan("x", parent === undefined ? {} : { parent: extract({ traceparent: parent }) }),
        Effect.withTracer(tracer)
      )
    )
  }
  const unsampled = TRACEPARENT.replace(/01$/, "00")

  test.each([
    ["always_on", "0", undefined, true],
    ["always_off", "1", TRACEPARENT, false],
    ["traceidratio", "0", TRACEPARENT, false],
    ["traceidratio", "1", unsampled, true],
    ["parentbased_always_on", "1", unsampled, false],
    ["parentbased_always_off", "1", TRACEPARENT, true],
    ["parentbased_always_off", "1", undefined, false],
    ["parentbased_traceidratio", "0", undefined, false]
  ] as const)("%s ratio %s with parent %s", (sampler, ratio, parent, want) => {
    expect(sampled({ OTEL_TRACES_SAMPLER: sampler, ratio }, parent)).toBe(want)
  })

  test("an unsampled span is neither exported nor named in logs, but is still propagated", async () => {
    const c = listen()
    await exporting(config(c.url, { OTEL_TRACES_SAMPLER: "always_off" }), () =>
      Effect.gen(function* () {
        const span = yield* Effect.currentSpan
        expect(correlation(span)).toBeUndefined()
        expect(inject(span)["traceparent"]).toEndWith("-00")
      }).pipe(Effect.withSpan("x"))
    )
    expect(c.spans()).toEqual([])
  })
})

test.each([
  ["00-" + TRACE + "-" + PARENT + "-01", "a=b", true],
  ["01-" + TRACE + "-" + PARENT + "-01-extra", "k=v", true],
  ["00-" + TRACE + "-" + PARENT + "-01-extra", "", false],
  ["ff-" + TRACE + "-" + PARENT + "-01", "", false],
  ["00-00000000000000000000000000000000-0000000000000000-00", ",,,=", false],
  ["", "", false]
])("traceparent %p", (traceparent, tracestate, valid) => {
  const parent = extract({ Traceparent: traceparent, tracestate })
  expect(parent !== undefined).toBe(valid)
  if (parent !== undefined) expect(inject(parent)).toEqual({ traceparent: `00-${TRACE}-${PARENT}-01`, tracestate })
})

test("a span can be renamed and marked failed although its Effect succeeds", async () => {
  const c = listen()
  await exporting(config(c.url), () =>
    Effect.gen(function* () {
      const span = yield* Effect.currentSpan
      if (!(span instanceof RunSpan)) throw new Error("not traced")
      span.setName("POST /v1/responses")
      span.setError("service_unavailable")
      yield* Effect.void.pipe(Effect.withSpan("succeeded"))
      yield* Effect.exit(Effect.interrupt.pipe(Effect.withSpan("interrupted")))
    }).pipe(Effect.withSpan("POST /app/api/"))
  )
  const spans = new Map(c.spans().map((s) => [s.name, s]))
  expect(spans.get("POST /v1/responses")).toMatchObject({
    status: { code: 2, message: "service_unavailable" },
    attributes: { "error.type": "service_unavailable" }
  })
  for (const name of ["succeeded", "interrupted"]) {
    expect(spans.get(name)).toMatchObject({ status: { code: 0 }, events: [] })
  }
})

test("each signal gets its own endpoint and headers", async () => {
  const c = listen()
  const env = {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${c.url}/t`,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${c.url}/l`,
    OTEL_EXPORTER_OTLP_HEADERS: "x-team=lb",
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-signal=traces"
  }
  const { handler } = await exporting(config("", env), () => Effect.logInfo("hello").pipe(Effect.withSpan("x")))
  const seen = c.requests.map(
    (r) => `${r.path} ${r.headers.get("content-type")} ${r.headers.get("x-team")} ${r.headers.get("x-signal")}`
  )
  expect(seen.sort()).toEqual(["/l application/x-protobuf lb null", "/t application/x-protobuf lb traces"])
  expect(handler.hooks.export).toBeUndefined()
})

test("nothing starts when no endpoint is configured", async () => {
  const sink = Sink.openSync(join(tempDir(), "logs"))
  const runtime = await Effect.runPromise(Effect.scoped(startWith(config(""), new Handler(sink))))
  expect(runtime).toBeUndefined()
  sink.close()
})

test("a failed export is logged locally, without the headers", async () => {
  const c = listen(() => new Response(null, { status: 400 }))
  const { local } = await exporting(config(c.url, {}, "x-token=SECRET-header"), (runtime) =>
    Effect.void.pipe(Effect.withSpan("x"), Effect.andThen(runtime.flush))
  )
  expect(local).toContain("observability.export-failed")
  expect(local).toContain("collector responded with HTTP 400")
  expect(local).not.toContain("SECRET")
  expect(c.logs()).toEqual([])
})

test("a redirect is not followed", async () => {
  const elsewhere = listen()
  const c = listen(() => new Response(null, { status: 307, headers: { location: `${elsewhere.url}/v1/traces` } }))
  await exporting(config(c.url, {}, "x-token=secret"), () => Effect.void.pipe(Effect.withSpan("x")))
  expect(elsewhere.requests).toEqual([])
})

test("a hung collector can't hold up shutdown", async () => {
  const c = listen(() => new Promise<Response>(() => {}))
  const started = Date.now()
  await exporting(config(c.url), () => Effect.logInfo("x").pipe(Effect.withSpan("x")))
  expect(Date.now() - started).toBeLessThan(8000)
}, 15_000)

test("the collector is reached directly even when a proxy is set", async () => {
  const proxy = listen()
  const c = listen()
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "probe.ts"), c.url, join(tempDir(), "logs")], {
    env: { ...process.env, HTTP_PROXY: proxy.url, http_proxy: proxy.url, NO_PROXY: "", no_proxy: "" },
    stderr: "inherit",
    stdout: "ignore"
  })
  expect(await child.exited).toBe(0)
  expect([proxy.requests.length, c.spans().length]).toEqual([0, 1])
})

test("spans are only named in logs when they are traced", () => {
  const parent = extract({ traceparent: TRACEPARENT })
  expect(correlation(parent)).toBeUndefined()
  expect(correlation(Option.getOrUndefined(Option.none<Tracer.AnySpan>()))).toBeUndefined()
})
