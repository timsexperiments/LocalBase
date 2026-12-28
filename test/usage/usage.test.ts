// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Hourly totals: what is kept of a request, for how long, and what a report says of it. */
import { afterEach, describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Logger, References, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import type * as Store from "../../src/store/store.ts"
import * as Usage from "../../src/usage/usage.ts"
import { cleanupStack } from "../fixture.ts"
import { cleanUpAfterAll, close, newPath, open, run } from "../store/helpers.ts"

cleanUpAfterAll()
const undo = cleanupStack()
afterEach(undo.run)

const HOUR = 3_600_000
const DAY = 24 * HOUR
const noon = Date.UTC(2026, 10, 2, 12, 30)
const ago = (ms: number) => new Date(noon - ms)

const REQUEST: Usage.Event = {
  kind: "api-key",
  principal: "key_a",
  route: "chat",
  model: "m",
  status: 200,
  durationMs: 100,
  at: ago(0)
}

/** A recorder at noon, on a store of its own. */
const recording = async () => {
  const st = await open(newPath())
  undo.add(() => close(st))
  const start = async () => {
    const r = await run(Usage.Recorder.make(st))
    r.now = () => noon
    return r
  }
  const r = await start()
  const rows = (columns: string) =>
    run(st.sql.unsafe<Record<string, number | string>>(`SELECT ${columns} FROM usage_hourly`))
  return {
    r,
    st,
    restarted: start,
    rows,
    /** Records requests like {@link REQUEST}, but for these fields. */
    add: async (...requests: Array<Partial<Usage.Event>>) => {
      for (const request of requests) await run(r.add({ ...REQUEST, ...request }))
    },
    flush: () => run(r.flush()),
    report: (q: Partial<Usage.Query> = {}, of = r) => run(of.report({ from: ago(DAY), to: ago(-HOUR), ...q })),
    /** Makes the recorder's store fail as a full or locked disk would, until the answer is called. */
    breakStore: async () => {
      const broken = await open(newPath())
      await close(broken)
      const { store } = r
      r.store = broken as Store.Store
      return () => void (r.store = store)
    }
  }
}

/** The events an effect logs. */
const eventsOf = async (e: Effect.Effect<unknown, unknown>) => {
  const events: Array<unknown> = []
  const logger = Logger.make(({ fiber }) => {
    events.push(fiber.getRef(References.CurrentLogAnnotations)["event"])
  })
  await run(Effect.ignore(e).pipe(Effect.provide(Logger.layer([logger]))))
  return events
}

describe("recording", () => {
  test("counts what isn't written yet, and counts it once when it is", async () => {
    const { add, flush, report, rows } = await recording()
    const withTokens = { inputTokens: 10, outputTokens: 5, hasTokens: true }
    await add(withTokens, {})
    expect([(await report()).totals.requests, (await rows("*")).length]).toEqual([2, 0])
    await flush()
    await add(withTokens)
    const mixed = await report()
    await flush()
    const written = await report()
    expect(written).toEqual(mixed)
    expect(written.totals).toMatchObject({ requests: 3, inputTokens: 20, outputTokens: 10, requestsWithTokens: 2 })
  })

  test("keeps one row an hour, from which no request can be told", async () => {
    const { add, flush, rows } = await recording()
    await add(...Array.from({ length: 50 }, (_, i) => ({ at: ago(-i * 1000) })))
    await flush()
    const kept = await rows("*")
    expect(kept.length).toBe(1)
    expect(kept[0]).toEqual({
      hour: Math.floor(noon / HOUR) * 3600,
      principal_kind: "api-key",
      principal_id: "key_a",
      route: "chat",
      model_id: "m",
      status: 200,
      requests: 50,
      with_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      duration_ms: 5000,
      queue_ms: 0,
      latency: expect.any(String)
    })
  })

  test("drops a route it doesn't know, so that none becomes free text", async () => {
    const { add, report } = await recording()
    await add({ route: "free text from somewhere" })
    expect((await report()).totals.requests).toBe(0)
  })

  test("keeps the counts a write failed on for the next", async () => {
    const { r, add, flush, rows, breakStore } = await recording()
    await add({})
    const repair = await breakStore()
    expect(await eventsOf(r.flush())).toEqual(["usage.flush-failed"])
    repair()
    await flush()
    expect(await rows("requests")).toEqual([{ requests: 1 }])
  })

  test("is on until it's turned off, which lasts, and keeps what there was", async () => {
    const { r, add, report, restarted } = await recording()
    expect(r.settings()).toEqual({ recording: true, retentionDays: 30 })
    await add({})
    await run(r.setRecording(false))
    await add({})
    expect(await report()).toMatchObject({ recording: false, totals: { requests: 1 } })
    const again = await restarted()
    expect(again.settings().recording).toBe(false)
    await run(again.setRecording(true))
    await run(again.add(REQUEST))
    expect((await report({}, again)).totals.requests).toBe(1)
  })

  test("writes the last counts on its way out", async () => {
    const { r, add, rows } = await recording()
    await add({})
    expect(await eventsOf(Effect.scoped(r.start))).toEqual([])
    expect((await rows("*")).length).toBe(1)
  })

  test("says when its first prune fails, and when the last counts are lost", async () => {
    const { r, add, breakStore } = await recording()
    await add({})
    await breakStore()
    expect(await eventsOf(Effect.scoped(r.start))).toEqual(
      expect.arrayContaining(["usage.prune-failed", "usage.last-flush-failed"])
    )
  })
})

describe("retention", () => {
  test("hides what is past it at once, and prunes it", async () => {
    const { r, add, flush, report, rows, restarted } = await recording()
    await add({ at: ago(40 * DAY) }, { at: ago(2 * DAY) })
    await flush()
    const all = await report({ from: ago(90 * DAY) })
    expect(all.totals.requests).toBe(1)
    expect(all.range.from.getTime()).toBe(Math.floor(noon / HOUR) * HOUR - 30 * DAY)
    await run(r.prune())
    expect((await rows("*")).length).toBe(1)
    await run(r.setRetention(1))
    await run(r.prune())
    expect((await rows("*")).length).toBe(0)
    expect((await restarted()).settings().retentionDays).toBe(1)
  })

  test.each([0, -1, 366])("can't be %d days", async (days) => {
    const { r } = await recording()
    expect((await run(Effect.flip(r.setRetention(days)))).message).toBe("retention must be from 1 to 365 days")
  })

  test.each([
    ["0", 30],
    ["366", 30],
    ["x", 30],
    ["7.5", 30],
    ["+7", 7]
  ])("stored as %p is %d days", async (stored, days) => {
    const { st, restarted } = await recording()
    await run(st.setSetting("usage.retention-days", stored))
    expect((await restarted()).settings().retentionDays).toBe(days)
  })
})

describe("clearing", () => {
  test("before a date keeps the rest; without one it takes what isn't written as well", async () => {
    const { r, add, flush, report, rows } = await recording()
    await add({ at: ago(2 * DAY) })
    await flush()
    await add({})
    await run(r.clear(ago(DAY)))
    expect((await report({ from: ago(3 * DAY) })).totals.requests).toBe(1)
    await run(r.clear())
    await flush()
    expect(await rows("*")).toEqual([])
  })

  test("isn't undone by a write going on beside it", async () => {
    const { r, rows } = await recording()
    const busy = Effect.forEach(
      Array.from({ length: 25 }),
      () => Effect.andThen(r.add(REQUEST), Effect.andThen(r.flush(), r.report({ from: ago(DAY), to: ago(-HOUR) }))),
      { discard: true }
    )
    await run(Effect.all([busy, busy, busy, busy], { concurrency: "unbounded", discard: true }))
    await run(r.clear())
    await run(r.flush())
    expect(await rows("*")).toEqual([])
  })

  test("goes before the reports that ask after it, so they can't hold it up", async () => {
    const { r } = await recording()
    const order: Array<string> = []
    const says = (what: string) => Effect.sync(() => order.push(what))
    await run(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const inTurn = [
          r["shared"](Effect.andThen(says("reader 1"), Deferred.await(release))),
          r["exclusive"](says("writer")),
          r["shared"](says("reader 2"))
        ]
        const fibers: Array<Fiber.Fiber<unknown, unknown>> = []
        for (const turn of inTurn) {
          fibers.push(yield* Effect.forkChild(turn))
          yield* Effect.yieldNow
        }
        expect(order).toEqual(["reader 1"])
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.joinAll(fibers)
      })
    )
    expect(order).toEqual(["reader 1", "writer", "reader 2"])
  })
})

describe("the latency of a report", () => {
  test("is within 12% of the truth, in one hour or over many", async () => {
    const longTailed = Array.from({ length: 2000 }, (_, i) => Math.pow(1.0055, i + 1))
    for (const hours of [1, 5]) {
      const { add, report } = await recording()
      await add(...longTailed.map((durationMs, i) => ({ durationMs, at: ago((i % hours) * HOUR) })))
      const got = (await report()).totals.latencyMs
      for (const [figure, p] of [
        [got.p50, 0.5],
        [got.p95, 0.95],
        [got.p99, 0.99]
      ] as const) {
        const exact = longTailed[Math.ceil(p * longTailed.length) - 1] ?? NaN
        expect(Math.abs((figure ?? NaN) - exact) / exact).toBeLessThanOrEqual(0.12)
      }
    }
  })

  test("is unknown without requests, and a figure for the fastest and the slowest", async () => {
    const { add, report } = await recording()
    const unknown = { p50: null, p95: null, p99: null, approximate: true }
    expect((await report()).totals.latencyMs).toEqual(unknown)
    await add({ durationMs: 0 }, { durationMs: 5 * HOUR })
    const { p50, p99 } = (await report()).totals.latencyMs
    expect([p50, (p99 ?? 0) > HOUR / 60]).toEqual([1, true])
  })

  test("adds to the counts an earlier version stored", async () => {
    const { st, add, flush, rows } = await recording()
    await add(...[1, 2, 1.5, 1000, 3].map((durationMs) => ({ durationMs })))
    await flush()
    expect(await rows("latency")).toEqual([{ latency: '{"0":1,"2":1,"31":1,"4":1,"5":1}' }])
    await run(st.sql.unsafe(`UPDATE usage_hourly SET latency = '{"10":2,"0":1}'`))
    await add({ durationMs: 1 })
    await flush()
    expect(await rows("latency")).toEqual([{ latency: '{"0":2,"10":2}' }])
  })

  test.each([
    ["not json", undefined],
    ['{"x":1}', undefined],
    ["null", new Map()]
  ])("stored as %p is read as %p", (stored, want) => {
    expect(Usage.decodeLatency(stored)).toEqual(want)
  })
})

describe("a report", () => {
  test("tells an error from a client that went away", async () => {
    const { add, report } = await recording()
    await add(...[200, 200, 202, 400, 403, 404, 408, 422, 429, 499, 500, 502, 503].map((status) => ({ status })))
    expect((await report()).totals).toMatchObject({
      requests: 13,
      refused: 6,
      failed: 3,
      cancelled: 1,
      errorRate: 9 / 13
    })
  })

  const twoHours = async () => {
    const usage = await recording()
    await run(
      usage.st.sql.unsafe(
        `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at) VALUES ('key_a','my editor','p','h','t','t')`
      )
    )
    const times = (n: number, request: Partial<Usage.Event>) => Array.from({ length: n }, () => request)
    await usage.add(
      ...times(3, { model: "m1" }),
      ...times(5, { principal: "key_gone", model: "m1" }),
      ...times(2, { kind: "browser", principal: "browser:abc", model: "m1" }),
      { route: "embeddings", model: "m2", at: ago(HOUR) }
    )
    await usage.flush()
    return usage
  }

  test("groups by what it's asked to, the busiest first, and names only a key that exists", async () => {
    const { report } = await twoHours()
    const by = async (group: Array<string>, q: Partial<Usage.Query> = {}) =>
      (await report({ ...q, group })).groups.map(({ principal, model, route, requests }) => ({
        ...(principal === undefined ? {} : { principal }),
        ...(model === undefined ? {} : { model }),
        ...(route === undefined ? {} : { route }),
        requests
      }))
    expect(await by(["principal"])).toEqual([
      { principal: { kind: "api-key", id: "key_gone" }, requests: 5 },
      { principal: { kind: "api-key", id: "key_a", name: "my editor" }, requests: 4 },
      { principal: { kind: "browser", id: "browser:abc" }, requests: 2 }
    ])
    expect(await by(["model", "route"], { principal: "key_a" })).toEqual([
      { model: "m1", route: "chat", requests: 3 },
      { model: "m2", route: "embeddings", requests: 1 }
    ])
    expect(await by([])).toEqual([])
  })

  test.each<[Partial<Usage.Query>, number]>([
    [{}, 11],
    [{ principal: "key_a" }, 4],
    [{ route: "embeddings" }, 1],
    [{ model: "m2" }, 1]
  ])("of %p counts %d requests", async (q, requests) => {
    const { report } = await twoHours()
    expect((await report(q)).totals.requests).toBe(requests)
  })

  test("has a step an hour, and a day once it's long", async () => {
    const { report } = await twoHours()
    const steps = async (from: Date) => {
      const { range, series } = await report({ from })
      return [range.step, series.map((point) => [point.t.toISOString(), point.requests])]
    }
    const hourly = [
      ["2026-11-02T11:00:00.000Z", 1],
      ["2026-11-02T12:00:00.000Z", 10]
    ]
    expect(await steps(ago(2 * DAY))).toEqual(["hour", hourly])
    expect(await steps(ago(20 * DAY))).toEqual(["day", [["2026-11-02T00:00:00.000Z", 11]]])
  })

  test("is answered with these fields", async () => {
    const { add, report } = await recording()
    await add({ durationMs: 1, inputTokens: 3, outputTokens: 4, hasTokens: true, queueWaitMs: 5 })
    const counts = { requests: 1, failed: 0, refused: 0, cancelled: 0, inputTokens: 3, outputTokens: 4 }
    const stats = {
      ...counts,
      errorRate: 0,
      requestsWithTokens: 1,
      latencyMs: { p50: 1, p95: 1, p99: 1, approximate: true },
      queueWaitMsAvg: 5
    }
    const got = await report({ group: ["principal", "model"], to: new Date(noon + 500) })
    expect(JSON.parse(JSON.stringify(Usage.reportJSON(got)))).toEqual({
      object: "localbase.usage",
      scope: "self",
      range: { from: "2026-11-01T12:30:00Z", to: "2026-11-02T12:30:00.5Z", step: "hour" },
      recording: true,
      retentionDays: 30,
      totals: stats,
      groups: [{ principal: { kind: "api-key", id: "key_a" }, model: "m", lastHour: "2026-11-02T12:00:00Z", ...stats }],
      series: [{ t: "2026-11-02T12:00:00Z", ...counts, p95Ms: 1 }]
    })
  })
})

describe("the range a report is asked for", () => {
  const nextHour = Date.UTC(2026, 10, 2, 13)
  const range = (rng: string, from: string, to: string) => Usage.parseRange(rng, from, to, ago(0))

  test.each([
    ["", "", "", nextHour - 7 * DAY, nextHour],
    ["24h", "", "", nextHour - DAY, nextHour],
    ["7d", "", "", nextHour - 7 * DAY, nextHour],
    ["30d", "", "", nextHour - 30 * DAY, nextHour],
    ["", "2026-11-01T00:00:00Z", "", Date.UTC(2026, 10, 1), nextHour],
    ["", "2026-11-01T00:00:00+01:00", "2026-11-01T00:00:00Z", Date.UTC(2026, 9, 31, 23), Date.UTC(2026, 10, 1)]
  ])("%p from %p to %p", (rng, from, to, start, end) => {
    expect(Result.getOrThrow(range(rng, from, to))).toEqual({ from: new Date(start), to: new Date(end) })
  })

  test.each([
    ["1y", "", "", "range must be 24h, 7d or 30d"],
    ["toString", "", "", "range must be 24h, 7d or 30d"],
    ["7d", "2026-11-01T00:00:00Z", "", "give range, or from and to, not both"],
    ["", "nonsense", "", "from must be an RFC 3339 time"],
    ["", "2026-02-30T00:00:00Z", "", "from must be an RFC 3339 time"],
    ["", "2026-11-01 00:00:00Z", "", "from must be an RFC 3339 time"],
    ["", "", "nonsense", "to must be an RFC 3339 time"],
    ["", "2026-11-02T00:00:00Z", "2026-11-01T00:00:00Z", "from must be before to"]
  ])("can't be %p from %p to %p", (rng, from, to, message) => {
    expect(Result.getOrThrow(Result.flip(range(rng, from, to))).message).toBe(message)
  })
})

test.each([
  ["models:manage", true, false],
  ["system:read", true, false],
  ["system:manage", false, true],
  ["access:manage", false, true],
  ["inference", false, false]
])("someone with %s sees everyone's usage: %p, and changes what is kept: %p", (granted, sees, changes) => {
  const can = (permission: string) => permission === granted
  expect([Usage.canSeeAll(can), Usage.canChange(can)]).toEqual([sees, changes])
})

test("usage has no way off the machine", () => {
  const dir = join(import.meta.dir, "../../src/usage")
  const network =
    /from\s+"(node:)?(net|https?|http2|dgram|tls|dns)["/]|\/(http|observability|socket|obs|otlp)["/]|\bfetch\(|Bun\.connect|WebSocket/
  for (const name of fs.readdirSync(dir)) expect(fs.readFileSync(join(dir, name), "utf8")).not.toMatch(network)
})
