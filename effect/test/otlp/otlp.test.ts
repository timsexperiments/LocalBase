// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/otlp: otlp_test.go, start_test.go, trace_fuzz_test.go (seeds)
import { afterAll, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { Handler, LevelInfo } from "../../src/obs/handler.ts"
import { OTEL_ENVIRONMENT_NAMES, resolveOtel, type OtelConfig } from "../../src/obs/otelresolve.ts"
import { Sink } from "../../src/obs/sink.ts"
import { decodeLogs, decodeTraces, type Decoded, OtlpNumber } from "../../src/otlp/decode.ts"
import { Reporter, retryDelay, send } from "../../src/otlp/export.ts"
import { make, start, type Runtime } from "../../src/otlp/runtime.ts"
import { correlation, extract, inject, PassSpan, ratioSample, RunSpan, withSpan } from "../../src/otlp/trace.ts"
import { Buf } from "../../src/otlp/wire.ts"
import { cleanup, tempDir } from "../obs/helpers.ts"
import { REPO } from "../fixture.ts"

afterAll(cleanup)

interface Golden {
  readonly ids: ReadonlyArray<string>
  readonly sampling: ReadonlyArray<{ readonly ratio: number; readonly sampled: ReadonlyArray<boolean> }>
  readonly now: number
  readonly retry: ReadonlyArray<{
    readonly value: string | null
    readonly fallback: number
    readonly delay: number | null
  }>
  readonly script: ReadonlyArray<readonly [number, string]>
  readonly events: ReadonlyArray<unknown>
}

const golden = JSON.parse(fs.readFileSync(join(REPO, "internal/otlp/testdata/golden.json"), "utf8")) as Golden

const config = (endpoint: string, headers = "", percent = 100): OtelConfig => {
  const r = resolveOtel(endpoint, headers, percent, () => undefined)
  if (Result.isFailure(r)) throw new Error(r.failure.message)
  return r.success
}

const hexBytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"))

const at = (v: unknown, ...path: ReadonlyArray<string | number>): unknown => {
  let x = v
  for (const p of path) {
    if (typeof p === "number") x = Array.isArray(x) ? x[p] : undefined
    else x = typeof x === "object" && x !== null ? (x as Decoded)[p] : undefined
  }
  return x
}

/** A collector answering with `respond`, recording what it decodes. */
const collector = (respond: (path: string, n: number) => Response | Promise<Response> = () => new Response(null)) => {
  const traces: Array<Decoded> = []
  const logs: Array<Decoded> = []
  const headers: Array<Headers> = []
  let n = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname
      const body = new Uint8Array(await req.arrayBuffer())
      headers.push(req.headers)
      const res = await respond(path, n++)
      if (res.status === 200) {
        const d = path.endsWith("/traces") ? decodeTraces(body) : decodeLogs(body)
        if (Result.isFailure(d)) throw new Error(d.failure.message)
        ;(path.endsWith("/traces") ? traces : logs).push(d.success)
      }
      return res
    }
  })
  return { url: `http://127.0.0.1:${server.port}`, server, traces, logs, headers }
}

const run = <A, E>(rt: (runtime: Runtime) => Effect.Effect<A, E>, cfg: OtelConfig, diag?: Parameters<typeof make>[2]) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* make(cfg, "test", diag)
        if (runtime === undefined) throw new Error("disabled")
        return yield* rt(runtime)
      })
    )
  )

const current = Effect.map(Effect.currentSpan, (s) => {
  if (!(s instanceof RunSpan)) throw new Error("not a RunSpan")
  return s
})

// The ratio sampler keeps exactly the traces the JS SDK keeps.
test("ratio sampler golden", () => {
  for (const s of golden.sampling) {
    golden.ids.forEach((id, i) => {
      expect([s.ratio, id, ratioSample(s.ratio, hexBytes(id))]).toEqual([s.ratio, id, s.sampled[i] ?? false])
    })
  }
})

test("retry delay golden", () => {
  const now = golden.now
  for (const c of golden.retry) {
    const d = retryDelay(c.value ?? "", now, now + 5000, c.fallback)
    expect([c.value, d === undefined ? null : Math.trunc(d)]).toEqual([c.value, c.delay])
  }
})

// The reporter emits the same events, at the same times, with the same attributes as TS over a
// scripted outage.
test("reporter golden", () => {
  let clock = 0
  const got: Array<unknown> = []
  const r = new Reporter(
    (severity, message, attributes) => got.push({ at: clock, severity, message, attributes }),
    () => clock
  )
  r.interval = 1000
  for (const [t, step] of golden.script) {
    clock = t
    const [kind, signal = "", ...rest] = step.split(":")
    const detail = rest.join(":")
    if (kind === "fail") {
      r.failure(signal, {
        signal,
        severity: "warn",
        message: "OTLP export failed.",
        detail,
        items: 3,
        attrs: { batchSize: 3 }
      })
    } else if (kind === "recover") r.recovered(signal)
    else r.flush()
  }
  expect(got).toEqual([...golden.events])
})

// End to end against a local collector: spans and log records decode with the structure the JS
// exporter writes, a retryable status is retried, a failing collector is reported once and its
// recovery reported.
test("export to collector", async () => {
  let traceCalls = 0
  const statuses = [503, 200]
  const c = collector((path) => {
    if (path.endsWith("/traces") && traceCalls < statuses.length)
      return new Response(null, { status: statuses[traceCalls++] ?? 200 })
    return new Response(null)
  })
  const diags: Array<string> = []
  let serverSpanId = ""
  let traceparent = ""
  try {
    await run(
      (rt) =>
        Effect.gen(function* () {
          const server = yield* current
          serverSpanId = server.spanId
          server.attribute("http.response.status_code", 200)
          server.attribute("localbase.http.response.duration_ms", 1.5)
          yield* Effect.gen(function* () {
            const child = yield* current
            child.recordException("Error", "boom")
            child.setError("boom")
          }).pipe(
            withSpan("localbase.backend.start", {
              kind: "internal",
              attributes: { "localbase.backend": "llama-server" }
            })
          )
          traceparent = inject(server)["traceparent"] ?? ""
          rt.emit(
            JSON.parse(
              `{"schemaVersion":2,"id":"0b7c4a62-0f3b-4f6f-9d0e-6a8a1d2c3e4f","timestamp":"2026-10-20T10:00:00.123Z",` +
                `"severity":"warn","eventName":"http.request","category":"http","component":"gateway","runtime":"gateway","message":"GET /v1/models -> 200",` +
                `"requestId":"lbreq_1","http":{"method":"GET","path":"/v1/models","status":200,"durationMs":1.5},"attributes":{"auth_outcome":"missing"},` +
                `"trace":{"traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"${server.spanId}"}}`
            )
          )
        }).pipe(
          Effect.withSpan("GET /v1/models", {
            kind: "server",
            attributes: { "http.route": "/v1/models" },
            parent: extract({ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" })
          }),
          Effect.withTracer(rt.tracer)
        ),
      config(c.url, "x-token=abc"),
      (sev, msg, attrs) => diags.push(`${sev} ${msg} ${String(attrs["detail"])}`)
    )
  } finally {
    c.server.stop(true)
  }
  expect(traceparent.startsWith(`00-0af7651916cd43dd8448eb211c80319c-${serverSpanId}`)).toBe(true)
  for (const h of c.headers) {
    expect(h.get("content-type")).toBe("application/x-protobuf")
    expect(h.get("x-token")).toBe("abc")
  }
  expect([traceCalls, c.traces.length, c.logs.length]).toEqual([2, 1, 1])
  const spans = at(c.traces[0], "resourceSpans", 0)
  expect(at(spans, "resource", "attributes")).toEqual({
    "service.name": "local-base",
    "service.namespace": "localbase",
    "service.version": "test"
  })
  expect(at(spans, "scopeSpans", 0, "scope")).toEqual({ name: "local-base", version: "test" })
  const list = at(spans, "scopeSpans", 0, "spans") as ReadonlyArray<Decoded>
  expect(list.length).toBe(2)
  const [child, server] = list as [Decoded, Decoded]
  expect(child["name"]).toBe("localbase.backend.start")
  expect(child["kind"]).toBe(1)
  expect(child["parentSpanId"]).toBe(server["spanId"])
  expect(child["flags"]).toBe(257)
  expect(child["status"]).toEqual({ message: "boom", code: 2 })
  expect(at(child, "events", 0, "name")).toBe("exception")
  expect(at(child, "events", 0, "attributes", "exception.message")).toBe("boom")
  expect(at(child, "attributes")).toEqual({ "localbase.backend": "llama-server" })
  expect(server["kind"]).toBe(2)
  expect(server["parentSpanId"]).toBe("b7ad6b7169203331")
  expect(server["flags"]).toBe(769)
  expect(server["traceId"]).toBe("0af7651916cd43dd8448eb211c80319c")
  expect(server["status"]).toEqual({ code: 0 })
  expect(server["attributes"]).toEqual({
    "http.route": "/v1/models",
    "http.response.status_code": new OtlpNumber(200, true),
    "localbase.http.response.duration_ms": new OtlpNumber(1.5, false)
  })
  const rec = at(c.logs[0], "resourceLogs", 0, "scopeLogs", 0, "logRecords", 0) as Decoded
  const attrs = rec["attributes"] as Decoded
  expect(rec["severityNumber"]).toBe(13)
  expect(rec["severityText"]).toBe("WARN")
  expect(rec["flags"]).toBe(1)
  expect(rec["traceId"]).toBe("0af7651916cd43dd8448eb211c80319c")
  expect(rec["body"]).toEqual({ stringValue: "GET /v1/models -> 200" })
  expect(rec["timeUnixNano"]).toBe(Date.UTC(2026, 9, 20, 10, 0, 0, 123) * 1e6)
  expect(attrs["http.route"]).toBe("/v1/models")
  expect(attrs["localbase.request_id"]).toBe("lbreq_1")
  expect(attrs["auth_outcome"]).toBe("missing")
  expect(attrs["localbase.schema_version"]).toEqual(new OtlpNumber(2, true))
  // One retry on 503 and no failure left to report.
  expect(diags).toEqual([])
})

test("export failure reporting", async () => {
  const c = collector(() => new Response(null, { status: 400 }))
  const diags: Array<string> = []
  try {
    await run(
      (rt) =>
        Effect.gen(function* () {
          for (let i = 0; i < 3; i++) {
            yield* Effect.void.pipe(withSpan("x"), Effect.withTracer(rt.tracer))
            yield* rt.flush
          }
        }),
      config(c.url),
      (sev, msg, attrs) => diags.push(`${sev}|${msg}|${String(attrs["signal"])}|${String(attrs["detail"])}`)
    )
  } finally {
    c.server.stop(true)
  }
  expect(diags).toEqual([
    "warn|OTLP export failed.|traces|collector responded with HTTP 400",
    "warn|OTLP export still failing.|traces|collector responded with HTTP 400"
  ])
  // Unreachable: the transport code is named.
  const cfg2 = config("http://127.0.0.1:1")
  expect(await Effect.runPromise(send(cfg2.tracesEndpoint, {}, new Uint8Array(0), "spans", 1))).toBe(
    "collector unreachable (ConnectionRefused)"
  )
})

// Without a sampled parent, traceidratio 0 records nothing but still propagates a context; a
// disabled configuration starts nothing.
test("sampling and disabled", async () => {
  await run(
    (rt) =>
      Effect.gen(function* () {
        const s = yield* current.pipe(withSpan("x", { kind: "server" }), Effect.withTracer(rt.tracer))
        expect(s.sampled).toBe(false)
        expect(inject(s)["traceparent"]?.endsWith("-00")).toBe(true)
        // A sampled remote parent is followed (parent-based).
        const parent = extract({ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" })
        const y = yield* current.pipe(withSpan("y", { kind: "server", parent }), Effect.withTracer(rt.tracer))
        expect(y.sampled).toBe(true)
      }),
    config("http://127.0.0.1:1", "", 0)
  )
  const off = await Effect.runPromise(Effect.scoped(make(config(""), "test")))
  expect(off).toBeUndefined()
})

// A collector that never answers can't hold shutdown past the close deadline, and the lost batch
// is reported.
test("shutdown with a hung collector", async () => {
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const c = collector(async () => {
    await released
    return new Response(null)
  })
  const diags: Array<string> = []
  const started = Date.now()
  try {
    await run(
      (rt) => Effect.void.pipe(withSpan("x", { kind: "server" }), Effect.withTracer(rt.tracer)),
      config(c.url),
      (_sev, msg, attrs) => diags.push(`${msg} ${String(attrs["detail"])}`)
    )
  } finally {
    release()
    c.server.stop(true)
  }
  expect(Date.now() - started).toBeLessThan(7000)
  const joined = diags.join("\n")
  expect(joined).toContain("OTLP export failed.")
  expect(joined.includes("request timed out after 5000 ms") || joined.includes("exporter closed")).toBe(true)
}, 15_000)

// Batches still queued at the close deadline are lost, and counted as Go's batcher counts them:
// each one's send fails with "exporter closed", and the outage summary carries them.
test("shutdown with a hung collector counts queued batches", async () => {
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const c = collector(async () => {
    await released
    return new Response(null)
  })
  const diags: Array<string> = []
  try {
    await run(
      (rt) =>
        Effect.gen(function* () {
          for (let i = 0; i < 600; i++) yield* Effect.void.pipe(withSpan("x"), Effect.withTracer(rt.tracer))
        }),
      config(c.url),
      (_sev, msg, attrs) =>
        diags.push(
          `${msg} ${String(attrs["detail"])} ${String(attrs["batchSize"] ?? attrs["suppressedFailures"])} ${String(attrs["suppressedItems"])}`
        )
    )
  } finally {
    release()
    c.server.stop(true)
  }
  const failed = diags.filter((d) => !d.startsWith("OpenTelemetry shutdown"))
  expect(failed[0]).toMatch(/^OTLP export failed\. (exporter closed|request timed out after 5000 ms) 256 undefined$/)
  expect(failed.slice(1)).toEqual([`OTLP export still failing. ${failed[0]?.split(" ").slice(3, -2).join(" ")} 2 344`])
}, 15_000)

// A collector that accepts a batch but rejects part of it (partial success, protobuf or JSON)
// feeds the throttled failure reporter; a full success afterwards reports recovery.
test.each(["protobuf", "json"])("partial success is reported (%s)", async (format) => {
  let reject = true
  const c = collector(() => {
    if (!reject) return new Response(null)
    if (format === "json") {
      return new Response(
        `{"partialSuccess":{"rejectedSpans":"2","errorMessage":"span too large; token=abcdef123456"}}`,
        { headers: { "content-type": "application/json" } }
      )
    }
    const inner = new Buf().uint(1, 2).str(2, "span too large")
    return new Response(new Buf().message(1, inner).finish(), { headers: { "content-type": "application/x-protobuf" } })
  })
  const diags: Array<string> = []
  try {
    await run(
      (rt) =>
        Effect.gen(function* () {
          for (let i = 0; i < 2; i++) {
            for (let j = 0; j < 3; j++) yield* Effect.void.pipe(withSpan("x"), Effect.withTracer(rt.tracer))
            yield* rt.flush
          }
          reject = false
          yield* Effect.void.pipe(withSpan("x"), Effect.withTracer(rt.tracer))
          yield* rt.flush
        }),
      config(c.url),
      (sev, msg, attrs) => diags.push(`${sev}|${msg}|${String(attrs["detail"])}`)
    )
  } finally {
    c.server.stop(true)
  }
  let detail = "collector rejected 2 of 3 spans: span too large"
  if (format === "json") detail += "; token=[REDACTED]"
  expect(diags).toEqual([`warn|OTLP export failed.|${detail}`, `info|OTLP export recovered.|${detail}`])
})

// A server span is named before its route is known when a request is forwarded inside the gateway
// (/app/api): setName gives it the route it reached, and the export carries that name.
test("span setName", async () => {
  const c = collector()
  let ended: RunSpan | undefined
  try {
    await run(
      (rt) =>
        Effect.gen(function* () {
          const s = yield* current
          s.setName("POST /v1/chat/completions")
          ended = s
        }).pipe(Effect.withSpan("POST /app/api/", { kind: "server" }), Effect.withTracer(rt.tracer)),
      config(c.url)
    )
    ended?.setName("too late")
  } finally {
    c.server.stop(true)
  }
  expect(c.traces.length).toBe(1)
  expect(at(c.traces[0], "resourceSpans", 0, "scopeSpans", 0, "spans", 0, "name")).toBe("POST /v1/chat/completions")
  expect(ended?.name).toBe("POST /v1/chat/completions")
})

// With nothing configured, nothing is exported and the log's hook stays unset; with an endpoint,
// every event the gateway logs is exported; a bad OTEL_* variable is refused before anything starts.
test("start", async () => {
  const env: Record<string, string> = Object.fromEntries(OTEL_ENVIRONMENT_NAMES.map((n) => [n, ""]))
  const getenv = (name: string) => env[name]
  const handler = () => new Handler(Sink.openSync(join(tempDir(), "logs")), LevelInfo)
  {
    const h = handler()
    const tel = await Effect.runPromise(Effect.scoped(start("", "", 100, h, getenv)))
    expect(tel).toBeUndefined()
    expect(h.hooks.export).toBeUndefined()
    h.sink.close()
  }
  {
    const h = handler()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const tel = yield* start("http://127.0.0.1:1", "", 100, h, getenv)
          expect(tel).toBeDefined()
          expect(h.hooks.export).toBeDefined()
        })
      )
    )
    h.sink.close()
  }
  {
    env["OTEL_TRACES_SAMPLER"] = "nonsense"
    const h = handler()
    const r = await Effect.runPromise(Effect.scoped(Effect.result(start("", "", 100, h, getenv))))
    expect(Result.isFailure(r)).toBe(true)
    h.sink.close()
  }
}, 15_000)

// Every request can carry these headers, with or without a credential (FuzzExtract's seeds).
test.each([
  ["00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "a=b", true],
  ["ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "", false],
  ["00-00000000000000000000000000000000-0000000000000000-00", ",,,=", false],
  ["", "", false],
  ["01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-extra", "k=v,k=w", true],
  ["00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-extra", "", false]
] as const)("extract %p", (traceparent, tracestate, valid) => {
  const p = extract({ traceparent, tracestate })
  expect(p !== undefined).toBe(valid)
  if (p !== undefined) {
    expect(p.traceState).toBe(tracestate)
    expect(inject(p)).toEqual({ traceparent: `00-${p.traceId}-${p.spanId}-01`, tracestate })
  }
})

test("a remote parent's trace state is carried by the trace", async () => {
  const c = collector()
  try {
    await run(
      (rt) =>
        Effect.gen(function* () {
          const s = yield* current.pipe(withSpan("inner"))
          expect(inject(s)["tracestate"]).toBe("vendor=1")
        }).pipe(
          withSpan("outer", {
            parent: extract({
              traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
              tracestate: "vendor=1"
            })
          }),
          Effect.withTracer(rt.tracer)
        ),
      config(c.url)
    )
  } finally {
    c.server.stop(true)
  }
  const spans = at(c.traces[0], "resourceSpans", 0, "scopeSpans", 0, "spans") as ReadonlyArray<Decoded>
  expect(spans.map((s) => [s["name"], s["traceState"], s["flags"]])).toEqual([
    ["inner", "vendor=1", 257],
    ["outer", "vendor=1", 769]
  ])
})

test("a failed Effect marks its span failed, redacted", async () => {
  const c = collector()
  try {
    await run(
      (rt) =>
        Effect.fail(new Error("bad token=abcdef123456")).pipe(
          withSpan("x"),
          Effect.withTracer(rt.tracer),
          Effect.ignore
        ),
      config(c.url)
    )
  } finally {
    c.server.stop(true)
  }
  const span = at(c.traces[0], "resourceSpans", 0, "scopeSpans", 0, "spans", 0) as Decoded
  expect(span["status"]).toEqual({ message: "bad token=[REDACTED]", code: 2 })
  expect(at(span, "events", 0, "attributes")).toEqual({
    "exception.type": "Error",
    "exception.message": "bad token=[REDACTED]"
  })
})

test("only recorded spans correlate", async () => {
  const parent = extract({ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" })
  expect(correlation(parent)).toBeUndefined()
  await run(
    (rt) =>
      Effect.gen(function* () {
        const s = yield* current.pipe(withSpan("x", { parent }), Effect.withTracer(rt.tracer))
        expect(correlation(s)).toEqual({ traceId: s.traceId, spanId: s.spanId })
        const off = yield* current.pipe(withSpan("y"), Effect.withTracer(rt.tracer))
        expect(correlation(off)).toBeUndefined()
      }),
    config("http://127.0.0.1:1", "", 0)
  )
})

// Go's exporter transport has no proxy: the collector is reached directly even when one is set.
test("no proxy", async () => {
  let proxied = 0
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (proxied++, new Response(null)) })
  const c = collector()
  // Bun caches proxy settings for the life of the process. Changing process.env here
  // affects later tests even after the old value is restored.
  const address = proxy.url.href
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "probe.ts"), c.url], {
      env: { ...process.env, HTTP_PROXY: address, http_proxy: address, NO_PROXY: "", no_proxy: "" },
      stderr: "inherit",
      stdout: "ignore"
    })
    expect(await child.exited).toBe(0)
  } finally {
    proxy.stop(true)
    c.server.stop(true)
  }
  expect([proxied, c.traces.length]).toEqual([0, 1])
})

// Go exports only the spans its callers start (rt.Start): other Effect spans (Effect.fn, a plain
// Effect.withSpan) are not exported, carry the nearest exported span's ids and fail silently.
test("only explicit spans are exported", async () => {
  const c = collector()
  const internal = Effect.fn("internal.helper")(function* () {
    return yield* Effect.currentSpan
  })
  let serverId = ""
  try {
    await run(
      (rt) =>
        Effect.gen(function* () {
          const server = yield* current
          serverId = server.spanId
          const pass = yield* internal()
          expect(pass).toBeInstanceOf(PassSpan)
          expect([pass.traceId, pass.spanId]).toEqual([server.traceId, server.spanId])
          expect(correlation(pass)).toEqual({ traceId: server.traceId, spanId: server.spanId })
          yield* Effect.fail(new Error("internal")).pipe(Effect.withSpan("lease.handoff"), Effect.ignore)
          // An exported span under an internal one has the server span as its parent.
          yield* Effect.void.pipe(withSpan("marked"), Effect.withSpan("chat.completions"))
        }).pipe(Effect.withSpan("GET /v1/models", { kind: "server" }), Effect.withTracer(rt.tracer)),
      config(c.url)
    )
    // With no exported span above it, an internal span has no context and its children are roots.
    await run(
      (rt) =>
        Effect.gen(function* () {
          const pass = yield* Effect.currentSpan
          expect(inject(pass)).toEqual({})
          expect(correlation(pass)).toBeUndefined()
          const root = yield* current.pipe(Effect.withSpan("localbase.run")) // a span Go starts, by name
          expect(root.parent._tag === "Some" && root.parent.value).toBe(pass)
        }).pipe(Effect.withSpan("internal"), Effect.withTracer(rt.tracer)),
      config(c.url)
    )
  } finally {
    c.server.stop(true)
  }
  const spans = c.traces.flatMap((t) => at(t, "resourceSpans", 0, "scopeSpans", 0, "spans") as ReadonlyArray<Decoded>)
  expect(spans.map((s) => [s["name"], s["parentSpanId"], s["status"]])).toEqual([
    ["marked", serverId, { code: 0 }],
    ["GET /v1/models", undefined, { code: 0 }],
    ["localbase.run", undefined, { code: 0 }]
  ])
})

// Go's send: user headers set, then Content-Type set over them; only the statuses Go's client
// follows (with a Location) are refused redirects; a 2xx whose body fails still counts.
test("send: headers, redirects, a failing reply body", async () => {
  const seen: Array<string> = []
  let n = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      n++
      const path = new URL(req.url).pathname
      seen.push(`${req.headers.get("content-type")} ${req.headers.get("x-a")}`)
      const status = Number(path.slice(1))
      return new Response(null, { status, headers: path === "/307" ? {} : { location: "http://127.0.0.1:1/" } })
    }
  })
  // A 200 whose body is cut short: the connection closes before Content-Length bytes arrive.
  const broken = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(sock) {
        n++
        sock.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{")
        sock.flush()
        setTimeout(() => sock.end(), 20)
      }
    }
  })
  const url = (p: string) =>
    p === "broken" ? `http://127.0.0.1:${broken.port}/` : `http://127.0.0.1:${server.port}/${p}`
  const post = (p: string, headers: Record<string, string> = {}) =>
    Effect.runPromise(send(url(p), headers, new Uint8Array([1]), "spans", 1))
  try {
    expect(await post("200", { "Content-Type": "text/plain", "X-A": "1", "x-a": "2" })).toBeUndefined()
    expect(seen).toEqual(["application/x-protobuf 2"])
    for (const [status, detail, requests] of [
      ["300", "collector responded with HTTP 300", 1],
      ["304", "collector responded with HTTP 304", 1],
      ["307", "collector responded with HTTP 307", 1], // no Location
      ["302", "collector unreachable", 2],
      ["308", "collector unreachable", 2]
    ] as const) {
      n = 0
      expect([status, await post(status)]).toEqual([status, detail])
      expect([status, n]).toEqual([status, requests])
    }
    n = 0
    expect(await post("broken")).toBeUndefined()
    expect(n).toBe(1)
  } finally {
    broken.stop(true)
    server.stop(true)
  }
})
