// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The Effect side of internal/obs: an Effect log becomes the event Go's slog handler writes, in
// events.jsonl, and `logs --follow` reads new events across a rotation.
import { afterAll, expect, test } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { follow, type Event, parseEvent, snapshot } from "../../src/obs/read.ts"
import { ROTATE_BYTES, Sink } from "../../src/obs/sink.ts"
import { effectLevel, EventLog, eventLoggerLayer, gatewayLogLayer } from "../../src/obs/Telemetry.ts"
import { LevelDebug, LevelWarn } from "../../src/obs/handler.ts"
import { cleanup, read, tempDir } from "./helpers.ts"

afterAll(cleanup)

const withLog = (logs: string, correlate = false) =>
  eventLoggerLayer({ correlate }).pipe(Layer.provideMerge(EventLog.layer(logs)))

test("an Effect log is written as a schema-2 event", async () => {
  const root = tempDir()
  const logs = join(root, "logs")
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.logWarning("Request failed.").pipe(
        Effect.annotateLogs({
          event: "http.request",
          request_id: "abc-1",
          "http.method": "POST",
          "http.path": "/v1/chat/completions",
          "http.status": 502,
          "http.durationMs": 12.5,
          model_id: "qwen",
          authorization: "Bearer secret"
        })
      )
      yield* Effect.logInfo("runtime.ready").pipe(Effect.annotateLogs({ port: 8080 }))
      yield* Effect.logDebug("not at the default level")
      yield* Effect.logInfo("A change.").pipe(Effect.annotateLogs({ event: "audit.api-key-changed", action: "create" }))
      yield* Effect.logError("It broke.", new Error("boom")).pipe(Effect.annotateLogs({ event: "runtime.exited" }))
    }).pipe(Effect.provide(withLog(logs)))
  )
  const lines = read(join(logs, "events.jsonl")).trim().split("\n")
  expect(lines.length).toBe(4)
  const events = lines.map((l) => {
    const e = parseEvent(l)
    if (e === undefined) throw new Error(`not a valid event: ${l}`)
    return JSON.parse(e.raw) as Record<string, unknown>
  })
  expect(events[0]).toMatchObject({
    eventName: "http.request",
    category: "http",
    severity: "warn",
    requestId: "abc-1",
    http: { method: "POST", path: "/v1/chat/completions", status: 502, durationMs: 12.5 },
    attributes: { model_id: "qwen", authorization: "[REDACTED]" }
  })
  // Keys are sorted, as Go's json.Marshal of a map writes them.
  expect(Object.keys(events[0] ?? {})).toEqual(Object.keys(events[0] ?? {}).sort())
  expect(events[1]).toMatchObject({ eventName: "runtime.ready", category: "runtime", attributes: { port: 8080 } })
  expect(events[3]).toMatchObject({ eventName: "runtime.exited", error: { type: "Error", message: "boom" } })
  expect(read(join(logs, "audit.jsonl"))).toContain("audit.api-key-changed")
  const back = await Effect.runPromise(snapshot(root, { level: "warn" }, 10))
  expect(back.map((e) => e.message)).toEqual(["Request failed."])
})

test("an event names its span when a trace exporter is on", async () => {
  const logs = join(tempDir(), "logs")
  await Effect.runPromise(
    Effect.logInfo("traced").pipe(
      Effect.annotateLogs({ event: "inference.completed" }),
      Effect.withSpan("localbase.inference"),
      Effect.provide(withLog(logs, true))
    )
  )
  const e = parseEvent(read(join(logs, "events.jsonl")).trim())
  expect(e?.trace?.traceId).toMatch(/^[0-9a-f]{32}$/)
  expect(e?.trace?.spanId).toMatch(/^[0-9a-f]{16}$/)
})

const line = (message: string) =>
  JSON.stringify({
    schemaVersion: 2,
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    severity: "info",
    eventName: "gateway.test",
    category: "gateway",
    component: "gateway",
    runtime: "gateway",
    message
  }) + "\n"

test("follow emits new events, across a rotation", async () => {
  const root = tempDir()
  const s = Sink.openSync(join(root, "logs"))
  s.writeLine(line("old"))
  const seen: Array<string> = []
  const fiber = Effect.runFork(follow(root, {}, (e: Event) => Effect.sync(() => void seen.push(e.message))))
  try {
    for (let i = 0; i < 50 && seen.length < 1; i++) await Bun.sleep(20)
    s.writeLine(line("before the rotation"))
    s.size = ROTATE_BYTES
    s.writeLine(line("after the rotation"))
    for (let i = 0; i < 100 && seen.length < 3; i++) await Bun.sleep(20)
    expect(seen).toEqual(["old", "before the rotation", "after the rotation"])
    expect(fs.existsSync(join(root, "logs", "events.1.jsonl"))).toBe(true)
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber))
    s.close()
  }
})

// serve --log-level: the handler's level (Go's opts.LogLevel), and Effect's minimum level to match.
test("review: a gateway's log level reaches Debug events, and --json keeps stderr quiet", async () => {
  const logAll = Effect.gen(function* () {
    yield* Effect.logDebug("Probe.").pipe(Effect.annotateLogs({ event: "runtime.probe" }))
    yield* Effect.logInfo("Ready.").pipe(Effect.annotateLogs({ event: "runtime.ready" }))
    yield* Effect.logWarning("Slow.").pipe(Effect.annotateLogs({ event: "runtime.slow" }))
  })
  const names = (logs: string) =>
    read(join(logs, "events.jsonl"))
      .trim()
      .split("\n")
      .map((l) => parseEvent(l)?.message)
  const debug = join(tempDir(), "logs")
  await Effect.runPromise(
    logAll.pipe(Effect.provide(gatewayLogLayer(debug, { level: LevelDebug, eventsToStderr: false, correlate: false })))
  )
  expect(names(debug)).toEqual(["Probe.", "Ready.", "Slow."])
  const warn = join(tempDir(), "logs")
  await Effect.runPromise(
    logAll.pipe(Effect.provide(gatewayLogLayer(warn, { level: LevelWarn, eventsToStderr: false, correlate: false })))
  )
  expect(names(warn)).toEqual(["Slow."])
  expect([LevelDebug, 0, LevelWarn, 8, -8, 13].map(effectLevel)).toEqual([
    "Debug",
    "Info",
    "Warn",
    "Error",
    "Trace",
    "None"
  ])
  // eventsToStderr false (serve --json): nothing mirrored, whatever the service token says.
  const quiet = await Effect.runPromise(
    Effect.gen(function* () {
      const { sink } = yield* EventLog
      return sink.mirror
    }).pipe(Effect.provide(gatewayLogLayer(join(tempDir(), "logs"), { eventsToStderr: false, correlate: false })))
  )
  expect(quiet).toBeUndefined()
})
