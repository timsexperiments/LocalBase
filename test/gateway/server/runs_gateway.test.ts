// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Detached runs through a whole gateway: what outlives its client, what doesn't, and how a run is traced. */
import { afterEach, expect, test } from "bun:test"
import { Context, Effect, Logger, Option, References, Tracer } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import { makeTracer, type RunSpan } from "../../../src/otlp/trace.ts"
import { cleanupStack } from "../../fixture.ts"
import { CHAT_MODEL, chatBody, newGateway, waitFor } from "../gatewaytest.ts"
import { content, RunClient, wordsOf } from "../runs/harness.ts"

const RUN = "/_localbase/runs/v1/chat/completions"

const cleanup = cleanupStack()
afterEach(cleanup.run)
const cancelLog = () => {
  const path = join(cleanup.dir("lb-cancel-"), "cancel.log")
  process.env["FAKE_CANCEL_LOG"] = path
  cleanup.add(() => void delete process.env["FAKE_CANCEL_LOG"])
  return () => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "")
}

test("a chat ends with its client, upstream included; a run outlives its readers", async () => {
  const cancelled = cancelLog()
  const g = await newGateway({ fake: true, noAuth: true })
  const client = new RunClient(g.url)
  const id = await client.start("fake:slow 30")
  const read = await client.events(id, {}, "", (seen) => (seen?.filter((e) => e.name === "chunk").length ?? 0) >= 2)
  expect(read.events.length).toBeGreaterThanOrEqual(2)
  const done = await client.waitStatus(id, "completed")
  expect([content(done), done["resumable"], cancelled()]).toEqual([wordsOf(30), false, ""])
  expect(g.llm.snapshot()).toMatchObject({ active: 0, waiting: 0, modelId: CHAT_MODEL })

  const abort = new AbortController()
  const res = await g.fetch("/v1/chat/completions", {
    method: "POST",
    signal: abort.signal,
    headers: { "Content-Type": "application/json" },
    body: chatBody("fake:slow 200", { stream: true })
  })
  await res.body!.getReader().read()
  abort.abort()
  expect(await waitFor(5000, () => cancelled().includes("cancelled"))).toBe(true)
  const source = () => g.logs.records.some((r) => ({ ...r.ann, ...r.attrs })["terminal_source"] === "request_aborted")
  expect(await waitFor(5000, source)).toBe(true)
}, 30_000)

test("a page starts a run and resumes its events through /app/api", async () => {
  const g = await newGateway({ fake: true, noAuth: true })
  const created = await g.post("/app/api" + RUN, chatBody("fake:slow 5"))
  expect(created.status).toBe(202)
  await new RunClient(g.url).waitStatus(created.json.id, "completed")
  const rest = await g.send("GET", `/app/api/_localbase/runs/${created.json.id}/events?after=3`)
  expect([rest.body.includes("id: 3\n"), rest.body.includes("id: 4\n")]).toEqual([false, true])
})

test("a run whose model can never fit, or whose body no run may hold, has failed and says why", async () => {
  const tiny = await newGateway({
    fake: true,
    noAuth: true,
    host: {
      topology: () => ({ unified: true, systemCapacity: 16 * GIB, gpuWorkingSetBytes: GIB }),
      snapshot: Effect.succeed({ available: 15 * GIB, pressure: "normal" }),
      footprint: () => Effect.succeed(undefined)
    }
  })
  const client = new RunClient(tiny.url)
  const failed = await client.waitStatus(await client.start("hi"), "failed")
  expect(failed["error"]).toMatchObject({ code: "model_too_large" })

  const full = await newGateway({ fake: true, runsMemoryLimit: 1 })
  const refused = await full.post(RUN, chatBody("hi"), await full.key(...PERMISSIONS))
  expect([refused.status, refused.json]).toEqual([
    202,
    expect.objectContaining({
      status: "failed",
      reason: "memory_limit",
      error: expect.objectContaining({ code: "runs_memory_full" })
    })
  ])
})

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
  const headers = { traceparent: `00-${traceId}-b7ad6b7169203331-01` }
  const { json } = await g.send("POST", RUN, { headers, body: chatBody("fake:slow 10") })
  await new RunClient(g.url).waitStatus(json.id, "completed")
  const span = (name: string) => ended.find((s) => s.traceId === traceId && s.name === name)
  const [creating, run, inner] = ["POST /_localbase/runs/{rest}", "localbase.run", "POST /v1/chat/completions"] as const
  expect(await waitFor(5000, () => [creating, run, inner, "llm.acquire"].every((n) => span(n) !== undefined))).toBe(
    true
  )
  const parentOf = (name: string) => Option.getOrUndefined(span(name)!.parent)?.spanId
  expect([parentOf(run), parentOf(inner)]).toEqual([span(creating)!.spanId, span(run)!.spanId])
  const endOf = (name: string) => {
    const { status } = span(name)!
    return status._tag === "Ended" ? status.endTime : 0n
  }
  expect(endOf(creating)).toBeLessThan(endOf(run))
  expect([traceOfEvent.get("run.started"), traceOfEvent.get("run.completed")]).toEqual([traceId, traceId])
})

test("stopping the runs and closing ends promptly, and may be done twice", async () => {
  const g = await newGateway({ noAuth: true })
  const started = Date.now()
  await Effect.runPromise(Effect.all([g.server.stopRuns(0), g.server.close(), g.server.close()]))
  expect(Date.now() - started).toBeLessThan(2000)
})
