// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Detached runs through a whole gateway over the fake backend. */
import { describe, expect, test } from "bun:test"
import { Context, Effect, Logger, Option, References, Tracer } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { allowedUIRoute } from "../../../src/gateway/table.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import type { HostProvider } from "../../../src/memory/host.ts"
import { makeTracer, type RunSpan } from "../../../src/otlp/trace.ts"
import { CHAT_MODEL, chatBody, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"
import { tempDir, removeDir } from "../../fixture.ts"

type Json = Record<string, unknown>

const fixedHost = (topology: ReturnType<HostProvider["topology"]>, available: number): HostProvider => ({
  topology: () => topology,
  snapshot: Effect.succeed({ available, pressure: "normal" }),
  footprint: () => Effect.succeed(undefined)
})

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i + 1} `).join("")

/** gatewaytest.RunClient over a no-auth gateway. */
const runClient = (g: Gateway) => {
  const doJSON = async (method: string, path: string, body?: string): Promise<readonly [number, Json]> => {
    const res = await g.fetch(path, {
      method,
      ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } })
    })
    const text = await res.text()
    let m: Json = {}
    try {
      m = JSON.parse(text) as Json
    } catch {
      // the status says it
    }
    return [res.status, m]
  }
  const start = async (content: string) => {
    const [code, m] = await doJSON("POST", "/_localbase/runs/v1/chat/completions", chatBody(content))
    expect([code, m["object"]]).toEqual([202, "localbase.run"])
    return String(m["id"])
  }
  const waitStatus = async (id: string, ...statuses: Array<string>) => {
    let m: Json = {}
    const ok = await waitFor(10_000, async () => {
      m = (await doJSON("GET", "/_localbase/runs/" + id))[1]
      return statuses.includes(String(m["status"]))
    })
    expect([ok, m["status"]]).toEqual([true, expect.anything()])
    return m
  }
  return { doJSON, start, waitStatus }
}

const withCancelLog = async (f: (path: string) => Promise<void>) => {
  const dir = tempDir("lb-cancel-")
  const path = join(dir, "cancel.log")
  const before = process.env["FAKE_CANCEL_LOG"]
  process.env["FAKE_CANCEL_LOG"] = path
  try {
    await f(path)
  } finally {
    if (before === undefined) delete process.env["FAKE_CANCEL_LOG"]
    else process.env["FAKE_CANCEL_LOG"] = before
    removeDir(dir)
  }
}

const readOr = (path: string) => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "")

// A client that goes away mid-stream cancels its /v1/chat/completions generation, upstream included.
test("a chat client that leaves cancels upstream", async () => {
  await withCancelLog(async (cancelLog) => {
    const g = await newGateway({ fake: true, noAuth: true })
    const ac = new AbortController()
    const res = await g.fetch("/v1/chat/completions", {
      method: "POST",
      signal: ac.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: CHAT_MODEL, stream: true, messages: [{ role: "user", content: "fake:slow 200" }] })
    })
    const reader = res.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first.startsWith("data: ")).toBe(true)
    ac.abort() // the browser tab goes away
    await reader.cancel().catch(() => {})
    expect(await waitFor(5000, () => readOr(cancelLog).includes("cancelled"))).toBe(true)
    expect(
      await waitFor(5000, () =>
        g.logs.records.some((r) => ({ ...r.ann, ...r.attrs })["terminal_source"] === "request_aborted")
      )
    ).toBe(true)
  })
}, 30_000)

// The creating request and every reader go away; the run still finishes upstream, and the model is
// released like after any request.
test("a run survives its readers", async () => {
  await withCancelLog(async (cancelLog) => {
    const g = await newGateway({ fake: true, noAuth: true })
    const c = runClient(g)
    const id = await c.start("fake:slow 30")
    // Read two chunks, then the tab goes away.
    const ac = new AbortController()
    const res = await g.fetch(`/_localbase/runs/${id}/events`, { signal: ac.signal })
    const reader = res.body!.getReader()
    let seen = ""
    while ((seen.match(/event: chunk/g) ?? []).length < 2) {
      const r = await reader.read()
      if (r.done) break
      seen += new TextDecoder().decode(r.value)
    }
    ac.abort()
    await reader.cancel().catch(() => {})
    expect((seen.match(/event: chunk/g) ?? []).length).toBeGreaterThanOrEqual(2)
    const m = await c.waitStatus(id, "completed")
    expect((m["output"] as Json | undefined)?.["content"]).toBe(words(30))
    expect(readOr(cancelLog)).toBe("")
    const snap = g.llm.snapshot()
    expect([snap.active, snap.waiting]).toEqual([0, 0])
    expect(g.llm.running().modelId).toBe(CHAT_MODEL)
    expect(m["requestId"]).not.toBe("")
    expect(m["resumable"]).toBe(false)
  })
}, 30_000)

// The run outlives the request that started it, and its spans and log lines stay in that request's trace.
test("a run stays in the trace of the request that started it", async () => {
  const ended: Array<RunSpan> = []
  const traceOfEvent = new Map<unknown, string | undefined>()
  const g = await newGateway({
    fake: true,
    noAuth: true,
    tracer: makeTracer({ sampler: "parentbased_always_on", sampleRatio: 1 }, (s) => ended.push(s)),
    logger: Logger.make(({ fiber }) => {
      const span = Option.getOrUndefined(Context.getOption(fiber.context, Tracer.ParentSpan))
      traceOfEvent.set(fiber.getRef(References.CurrentLogAnnotations)["event"], span?.traceId)
    })
  })
  const traceId = "0af7651916cd43dd8448eb211c80319c"
  const res = await g.fetch("/_localbase/runs/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", traceparent: `00-${traceId}-b7ad6b7169203331-01` },
    body: chatBody("fake:slow 10")
  })
  const { id } = (await res.json()) as { id: string }
  await runClient(g).waitStatus(id, "completed")
  const inTrace = (name: string) => ended.find((s) => s.traceId === traceId && s.name === name)
  const creating = "POST /_localbase/runs/{rest}"
  const inner = "POST /v1/chat/completions"
  const spans = [creating, "localbase.run", inner, "infer.chat", "llm.acquire"]
  await waitFor(5000, () => spans.every((name) => inTrace(name) !== undefined))
  expect(spans.filter((name) => inTrace(name) === undefined)).toEqual([])

  const lineage = (span: Tracer.AnySpan | undefined): Array<string> =>
    span?._tag === "Span" ? [span.name, ...lineage(Option.getOrUndefined(span.parent))] : []
  expect(lineage(inTrace("localbase.run"))).toEqual(["localbase.run", "runs.create", "runs.route", creating])
  expect(Option.getOrUndefined(inTrace(inner)!.parent)?.spanId).toBe(inTrace("localbase.run")!.spanId)
  const endOf = (name: string) => {
    const status = inTrace(name)?.status
    return status?._tag === "Ended" ? status.endTime : undefined
  }
  expect(endOf(creating)!).toBeLessThan(endOf("localbase.run")!)
  expect([traceOfEvent.get("run.started"), traceOfEvent.get("run.completed")]).toEqual([traceId, traceId])
}, 30_000)

describe("run browser routes", () => {
  test.each([
    ["GET", "/_localbase/runs", true],
    ["POST", "/_localbase/runs", false],
    ["POST", "/_localbase/runs/v1/chat/completions", true],
    ["POST", "/_localbase/runs/v1/embeddings", false],
    ["GET", "/_localbase/runs/run_1", true],
    ["DELETE", "/_localbase/runs/run_1", true],
    ["PATCH", "/_localbase/runs/run_1", false],
    ["GET", "/_localbase/runs/run_1/events", true],
    ["POST", "/_localbase/runs/run_1/cancel", true],
    ["GET", "/_localbase/runs/run_1/cancel", false],
    ["GET", "/_localbase/runs/run_1/x/y", false],
    ["GET", "/_localbase/runs/run_1/result", true],
    ["POST", "/_localbase/runs/run_1/result", false],
    ["POST", "/_localbase/runs/v1/images/generations", true],
    ["POST", "/_localbase/runs/v1/images/edits", true],
    ["POST", "/_localbase/runs/v1/audio/speech", true],
    ["POST", "/_localbase/runs/v1/audio/transcriptions", true],
    ["POST", "/_localbase/runs/v1/audio/translations", true],
    ["POST", "/_localbase/runs/v1/systemone", true],
    ["POST", "/_localbase/runs/v1/videos", false]
  ] as const)("%s %s", (method, path, ok) => {
    expect(allowedUIRoute(method, path)).toBe(ok)
  })

  test("through /app/api", async () => {
    const g = await newGateway({ fake: true, noAuth: true })
    const c = runClient(g)
    const [code, m] = await c.doJSON("POST", "/app/api/_localbase/runs/v1/chat/completions", chatBody("fake:slow 5"))
    expect(code).toBe(202)
    const id = String(m["id"])
    await c.waitStatus(id, "completed")
    const res = await g.fetch(`/app/api/_localbase/runs/${id}/events?after=3`)
    const b = await res.text()
    expect(b).not.toContain("id: 3\n")
    expect(b).toContain("id: 4\n")
  }, 30_000)
})

// A model that can never fit is a permanent 422 with no Retry-After, through the real admission path
// and through a detached run.
test("a model too large, end to end", async () => {
  const g = await newGateway({
    fake: true,
    noAuth: true,
    host: fixedHost({ unified: true, systemCapacity: 16 * GIB, gpuWorkingSetBytes: 1 * GIB }, 15 * GIB)
  })
  const res = await g.fetch("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: chatBody("hi")
  })
  const body = await res.text()
  expect([res.status, res.headers.get("retry-after"), body]).toEqual([
    422,
    null,
    expect.stringContaining(`"code":"model_too_large"`)
  ])
  expect(g.llm.running().modelId).toBe("")
  const c = runClient(g)
  const m = await c.waitStatus(await c.start("hi"), "failed")
  expect((m["error"] as Json | undefined)?.["code"]).toBe("model_too_large")
}, 30_000)

// A reserve that makes a model impossible is a 422 with no retry, however much is free; memory that
// is only low right now is a 503 with Retry-After.
test("reserve refusals are distinct", async () => {
  const post = async (g: Gateway) => {
    const res = await g.fetch("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chatBody("hi")
    })
    return { status: res.status, retry: res.headers.get("retry-after"), body: await res.text() }
  }
  let r = await post(
    await newGateway({
      fake: true,
      noAuth: true,
      host: fixedHost({ unified: true, systemCapacity: 8 * GIB, gpuWorkingSetBytes: 0 }, 7 * GIB)
    })
  )
  expect([r.status, r.retry]).toEqual([422, null])
  expect(r.body).toContain(`"code":"model_too_large"`)
  expect(r.body).toContain("after the safety reserve")
  r = await post(
    await newGateway({
      fake: true,
      noAuth: true,
      host: fixedHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 0 }, 10 * GIB)
    })
  )
  expect(r.status).toBe(503)
  expect(r.body).toContain(`"code":"insufficient_memory"`)
  expect(r.retry ?? "").not.toBe("")
}, 30_000)
