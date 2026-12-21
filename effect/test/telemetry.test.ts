// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * OTLP export: a stand-in collector receives traces, logs and metrics as
 * protobuf, with the span and metric names this build emits.
 */
import { expect, test } from "bun:test"
import { Result } from "effect"
import { join } from "node:path"
import { ensureFakeBackend, makeRoot, MODEL, newKey, ports } from "./fixture.ts"
import { decodeLogs, decodeTraces, type Decoded } from "../src/otlp/decode.ts"

const MAIN = join(import.meta.dir, "../src/main.ts")

test("traces, logs and metrics reach the OTLP endpoint", async () => {
  const received: Record<string, Array<Buffer>> = {}
  const collector = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      expect(req.headers.get("content-type")).toBe("application/x-protobuf")
      expect(req.headers.get("x-team")).toBe("lb")
      ;(received[path] ??= []).push(Buffer.from(await req.arrayBuffer()))
      return new Response(null, { status: 200 })
    }
  })
  const key = newKey()
  const root = makeRoot({ keys: [{ raw: key }] })
  const p = ports()
  const proc = Bun.spawn(
    ["bun", MAIN, "serve", "--root", root.root, "--port", String(p.gateway), "--llm-port", String(p.llm)],
    {
      env: {
        ...process.env,
        LOCALBASE_DEVICE_ID: "fixture-device",
        LOCALBASE_LLAMA_SERVER: ensureFakeBackend(),
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`,
        OTEL_EXPORTER_OTLP_HEADERS: "x-team=lb"
      },
      stdout: "ignore",
      stderr: "ignore"
    }
  )
  try {
    const url = `http://127.0.0.1:${p.gateway}`
    for (
      let i = 0;
      i < 100 &&
      !(await fetch(`${url}/health`).then(
        (r) => r.ok,
        () => false
      ));
      i++
    )
      await Bun.sleep(50)
    const refused = await fetch(`${url}/v1/models`, { method: "OPTIONS" })
    expect(refused.status).toBe(403)
    await refused.text()
    const r = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        messages: [{ role: "user", content: "hi" }]
      })
    })
    await r.text()
    // Metrics export every 10 s; shutdown flushes everything.
    proc.kill("SIGTERM")
    await proc.exited
    const text = (path: string) => Buffer.concat(received[path] ?? []).toString("latin1")
    const traces = text("/v1/traces")
    const spans = (received["/v1/traces"] ?? []).flatMap((bytes) => {
      const decoded = decodeTraces(bytes)
      if (Result.isFailure(decoded)) throw decoded.failure
      return (decoded.success["resourceSpans"] as Decoded[]).flatMap((resource) =>
        (resource["scopeSpans"] as Decoded[]).flatMap((scope) => scope["spans"] as Decoded[])
      )
    })
    const options = spans.find((span) => span["name"] === "OPTIONS /v1/models")
    expect(options).toBeDefined()
    expect((options?.["status"] as Decoded | undefined)?.["code"]).not.toBe(2)
    expect(traces).toContain("localbase.inference")
    expect(traces).toContain("localbase.backend.start")
    expect(traces).toContain("POST /v1/chat/completions")
    expect(traces).toContain("local-base")
    expect(text("/v1/logs")).toContain("inference.completed")
    const metrics = text("/v1/metrics")
    expect(metrics).toContain("localbase.inference.requests")
    expect(metrics).toContain("localbase.inference.duration")
    expect(metrics).toContain("http.server.request.duration")
  } finally {
    collector.stop(true)
    root.cleanup()
  }
}, 30_000)

// OTEL_* as Go reads it: per-signal endpoints and headers, the remote parent followed, and the event
// lines exported as log records with their span correlation.
test("signal endpoints and headers, decoded", async () => {
  const traces: Array<Decoded> = []
  const logs: Array<Decoded> = []
  const seen: Array<string> = []
  const collector = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      const body = new Uint8Array(await req.arrayBuffer())
      seen.push(`${path} ${req.headers.get("x-team")} ${req.headers.get("x-signal")}`)
      const d = path === "/t" ? decodeTraces(body) : path === "/l" ? decodeLogs(body) : undefined
      if (d !== undefined && Result.isSuccess(d)) (path === "/t" ? traces : logs).push(d.success)
      return new Response(null, { status: 200 })
    }
  })
  const key = newKey()
  const root = makeRoot({ keys: [{ raw: key }] })
  const p = ports()
  const proc = Bun.spawn(
    ["bun", MAIN, "serve", "--root", root.root, "--port", String(p.gateway), "--llm-port", String(p.llm)],
    {
      env: {
        ...process.env,
        LOCALBASE_DEVICE_ID: "fixture-device",
        LOCALBASE_LLAMA_SERVER: ensureFakeBackend(),
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${collector.port}/t`,
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${collector.port}/l`,
        OTEL_EXPORTER_OTLP_HEADERS: "x-team=lb",
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-signal=traces",
        OTEL_TRACES_SAMPLER: "parentbased_always_off"
      },
      stdout: "ignore",
      stderr: "ignore"
    }
  )
  try {
    const url = `http://127.0.0.1:${p.gateway}`
    for (
      let i = 0;
      i < 100 &&
      !(await fetch(`${url}/health`).then(
        (r) => r.ok,
        () => false
      ));
      i++
    )
      await Bun.sleep(50)
    // Root spans are off; a sampled remote parent turns this request's trace on.
    const r = await fetch(`${url}/v1/models`, {
      headers: {
        authorization: `Bearer ${key}`,
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
      }
    })
    await r.text()
    proc.kill("SIGTERM")
    await proc.exited
    expect(seen.some((s) => s === "/t lb traces")).toBe(true)
    expect(seen.some((s) => s === "/l lb null")).toBe(true)
    expect(seen.every((s) => s.startsWith("/t ") || s.startsWith("/l "))).toBe(true) // no metrics without a base
    const spans = traces.flatMap((t) =>
      ((t["resourceSpans"] as Array<Decoded>)[0]?.["scopeSpans"] as Array<Decoded>).flatMap(
        (s) => s["spans"] as Array<Decoded>
      )
    )
    expect(spans.length).toBeGreaterThan(0)
    // One server span: the request middleware's, parented with otlp's extract (Effect's HTTP tracer is off).
    expect(spans.filter((s) => s["kind"] === 2).length).toBe(1)
    const server = spans.find((s) => s["kind"] === 2)
    expect(server?.["traceId"]).toBe("0af7651916cd43dd8448eb211c80319c")
    expect(server?.["parentSpanId"]).toBe("b7ad6b7169203331")
    expect(server?.["flags"]).toBe(769)
    for (const s of spans) expect(s["traceId"]).toBe("0af7651916cd43dd8448eb211c80319c")
    const records = logs.flatMap((l) =>
      ((l["resourceLogs"] as Array<Decoded>)[0]?.["scopeLogs"] as Array<Decoded>).flatMap(
        (s) => s["logRecords"] as Array<Decoded>
      )
    )
    const request = records.find((rec) => (rec["attributes"] as Decoded)["event.name"] === "http.request")
    expect(request?.["traceId"]).toBe("0af7651916cd43dd8448eb211c80319c")
  } finally {
    collector.stop(true)
    root.cleanup()
  }
}, 30_000)

test("a bad OTEL_* variable refuses to start", async () => {
  const root = makeRoot()
  const p = ports()
  const proc = Bun.spawn(
    ["bun", MAIN, "serve", "--root", root.root, "--port", String(p.gateway), "--llm-port", String(p.llm)],
    {
      env: {
        ...process.env,
        LOCALBASE_DEVICE_ID: "fixture-device",
        LOCALBASE_LLAMA_SERVER: ensureFakeBackend(),
        OTEL_TRACES_SAMPLER: "nonsense"
      },
      stdout: "pipe",
      stderr: "pipe"
    }
  )
  try {
    const code = await proc.exited
    expect(code).not.toBe(0)
    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    expect(out).toContain("OTEL_TRACES_SAMPLER: Invalid option")
  } finally {
    proc.kill()
    root.cleanup()
  }
}, 30_000)
