// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** An Effect log becomes a stored event, and `logs --follow` reads new events across a rotation. */
import { afterAll, expect, test } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { LevelDebug, LevelWarn } from "../../src/obs/handler.ts"
import { follow, parseEvent, snapshot } from "../../src/obs/read.ts"
import { ROTATE_BYTES } from "../../src/obs/sink.ts"
import { effectLevel, EventLog, eventLoggerLayer, gatewayLogLayer } from "../../src/obs/Telemetry.ts"
import { cleanup, info, openLog, read, tempDir } from "./helpers.ts"

afterAll(cleanup)

/** The events a program leaves in a new root's log. */
const logged = async <A, E>(program: Effect.Effect<A, E>, layer: (logs: string) => Layer.Layer<EventLog, unknown>) => {
  const root = tempDir()
  const logs = join(root, "logs")
  await Effect.runPromise(program.pipe(Effect.provide(layer(logs))))
  const events = read(join(logs, "events.jsonl")).split("\n").filter(Boolean).map(parseEvent)
  return { root, events: events.map((e) => ({ ...e, ...(JSON.parse(e?.raw ?? "null") as object) })) }
}

const plain = (correlate: boolean) => (logs: string) =>
  eventLoggerLayer({ correlate }).pipe(Layer.provideMerge(EventLog.layer(logs)))

test("an Effect log is written as an event, and secrets in it are not", async () => {
  const { root, events } = await logged(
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
      yield* Effect.logInfo("A change.").pipe(Effect.annotateLogs({ event: "audit.api-key-changed" }))
      yield* Effect.logError("It broke.", new Error("boom")).pipe(Effect.annotateLogs({ event: "runtime.exited" }))
    }),
    plain(false)
  )
  expect(events).toMatchObject([
    {
      eventName: "http.request",
      category: "http",
      severity: "warn",
      requestId: "abc-1",
      http: { method: "POST", path: "/v1/chat/completions", status: 502, durationMs: 12.5 },
      attributes: { model_id: "qwen", authorization: "[REDACTED]" }
    },
    { eventName: "runtime.ready", category: "runtime", attributes: { port: 8080 } },
    { eventName: "audit.api-key-changed" },
    { eventName: "runtime.exited", error: { type: "Error", message: "boom" } }
  ])
  expect(read(join(root, "logs", "audit.jsonl"))).toContain("audit.api-key-changed")
  const warnings = await Effect.runPromise(snapshot(root, { level: "warn" }, 10))
  expect(warnings.map((e) => e.message)).toEqual(["Request failed."])
})

test("an event names its span when a trace exporter is on", async () => {
  const { events } = await logged(Effect.logInfo("traced").pipe(Effect.withSpan("chat qwen")), plain(true))
  expect(events).toMatchObject([
    { trace: { traceId: expect.stringMatching(/^[0-9a-f]{32}$/), spanId: expect.stringMatching(/^[0-9a-f]{16}$/) } }
  ])
})

test.each([
  [LevelDebug, ["Probe.", "Ready.", "Slow."]],
  [LevelWarn, ["Slow."]]
])("a gateway logs from its level up, and with --json mirrors nothing to stderr: %d", async (level, want) => {
  const program = Effect.gen(function* () {
    yield* Effect.logDebug("Probe.")
    yield* Effect.logInfo("Ready.")
    yield* Effect.logWarning("Slow.")
    expect((yield* EventLog).sink.mirror).toBeUndefined()
  })
  const { events } = await logged(program as Effect.Effect<void>, (logs) =>
    gatewayLogLayer(logs, { level, eventsToStderr: false, correlate: false })
  )
  expect(events.map((e) => e.message)).toEqual(want)
})

test("a log level between Effect's own maps to the nearest", () => {
  expect([LevelDebug, 0, LevelWarn, 8, -8, 13].map(effectLevel)).toEqual([
    "Debug",
    "Info",
    "Warn",
    "Error",
    "Trace",
    "None"
  ])
})

test("following a log shows new events, across a rotation", async () => {
  const { s, dir } = openLog()
  info(s, "old")
  const seen: Array<string> = []
  const fiber = Effect.runFork(follow(join(dir, ".."), {}, (e) => Effect.sync(() => void seen.push(e.message))))
  const shown = async (n: number) => {
    for (let i = 0; i < 200 && seen.length < n; i++) await Bun.sleep(20)
  }
  try {
    await shown(1)
    info(s, "before the rotation")
    s.size = ROTATE_BYTES
    info(s, "after the rotation")
    await shown(3)
    expect(seen).toEqual(["old", "before the rotation", "after the rotation"])
    expect(fs.existsSync(s.archive(1))).toBe(true)
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber))
  }
})
