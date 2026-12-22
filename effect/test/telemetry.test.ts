// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A serving gateway's telemetry as a collector receives it. */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { ensureFakeBackend, makeRoot, MODEL, newKey, ports } from "./fixture.ts"
import { collector } from "./otlp/collector.ts"

const MAIN = join(import.meta.dir, "../src/main.ts")
const TRACE = "0af7651916cd43dd8448eb211c80319c"
const PARENT = "b7ad6b7169203331"

const serve = (env: Record<string, string>) => {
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
        ...env
      },
      stdout: "pipe",
      stderr: "pipe"
    }
  )
  const url = `http://127.0.0.1:${p.gateway}`
  return {
    proc,
    url,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ready: async () => {
      for (let i = 0; i < 100; i++) {
        if (
          await fetch(`${url}/health`).then(
            (r) => r.ok,
            () => false
          )
        )
          return
        await Bun.sleep(50)
      }
      throw new Error("the gateway did not start")
    },
    /** Stops the gateway, which sends whatever telemetry is still queued. */
    stop: async () => {
      proc.kill("SIGTERM")
      await proc.exited
    },
    cleanup: () => {
      proc.kill()
      root.cleanup()
    }
  }
}

test("a request arrives as one linked trace, with its logs and metrics", async () => {
  const c = collector()
  const gateway = serve({ OTEL_EXPORTER_OTLP_ENDPOINT: c.url, OTEL_EXPORTER_OTLP_HEADERS: "x-team=lb" })
  try {
    await gateway.ready()
    const r = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: { ...gateway.headers, traceparent: `00-${TRACE}-${PARENT}-01` },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: "SECRET-prompt" }] })
    })
    await r.text()
    await gateway.stop()

    for (const request of c.requests) expect(request.headers.get("x-team")).toBe("lb")
    const trace = c.spans().filter((s) => s.traceId === TRACE)
    const server = trace.filter((s) => s.kind === 2)
    expect(server.map((s) => [s.name, s.parentSpanId])).toEqual([["POST /v1/chat/completions", PARENT]])
    const ids = new Set(trace.map((s) => s.spanId))
    for (const s of trace) if (s !== server[0]) expect([s.name, ids.has(s.parentSpanId)]).toEqual([s.name, true])
    expect(trace.map((s) => s.name)).toContain("localbase.inference")
    expect(trace.map((s) => s.name)).toContain("localbase.backend.inference")
    const completed = c.logs().find((l) => l.attributes["event.name"] === "inference.completed")
    expect(completed?.traceId).toBe(TRACE)
    expect(ids.has(completed?.spanId ?? "")).toBe(true)
    const metrics = c.requests
      .filter((q) => q.path === "/v1/metrics")
      .map((q) => Buffer.from(q.body).toString("latin1"))
    for (const name of ["localbase.inference.requests", "http.server.request.duration"]) {
      expect(metrics.join("")).toContain(name)
    }
    expect(c.raw()).not.toContain("SECRET-prompt")
    expect(c.raw()).not.toContain(gateway.headers.authorization.slice("Bearer ".length))
  } finally {
    c.stop()
    gateway.cleanup()
  }
}, 30_000)

test("a bad OTEL_* variable refuses to start", async () => {
  const gateway = serve({ OTEL_TRACES_SAMPLER: "nonsense" })
  try {
    expect(await gateway.proc.exited).not.toBe(0)
    const out = (await new Response(gateway.proc.stdout).text()) + (await new Response(gateway.proc.stderr).text())
    expect(out).toContain("OTEL_TRACES_SAMPLER: must be one of")
  } finally {
    gateway.cleanup()
  }
}, 30_000)

test("a chat completion is one trace from the request through the model load to the backend", async () => {
  const c = collector()
  const gateway = serve({ OTEL_EXPORTER_OTLP_ENDPOINT: c.url })
  try {
    await gateway.ready()
    const r = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: gateway.headers,
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] })
    })
    expect(r.status).toBe(200)
    await r.text()
    // What the pages poll is not traced, nor is anything it does.
    await (await fetch(`${gateway.url}/app/strip`)).text()
    await gateway.stop()

    const spans = c.spans()
    const request = spans.find((s) => s.name === "POST /v1/chat/completions")
    const trace = spans.filter((s) => s.traceId === request?.traceId)
    const byId = new Map(trace.map((s) => [s.spanId, s]))
    const ancestors = (name: string): Array<string> => {
      const out: Array<string> = []
      for (let s = trace.find((x) => x.name === name); s !== undefined; s = byId.get(s.parentSpanId)) out.push(s.name)
      return out
    }
    for (const name of ["llm.acquire", "localbase.inference", "localbase.backend.inference"]) {
      expect(ancestors(name).slice(-2)).toEqual(["infer.chat", "POST /v1/chat/completions"])
    }
    expect(spans.filter((s) => s.name.startsWith("GET /app/strip"))).toEqual([])
  } finally {
    c.stop()
    gateway.cleanup()
  }
}, 30_000)
