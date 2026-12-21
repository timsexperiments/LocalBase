// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/usage/usage_test.go: hourly totals, retention, reading, and the background writer. */
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Logger, References, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import type * as Store from "../../src/store/store.ts"
import * as Usage from "../../src/usage/usage.ts"
import { cleanUpAfterAll, close, open, run, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

const HOUR = 3_600_000
const DAY = 24 * HOUR
const noon = Date.UTC(2026, 10, 2, 12, 30)

/** Log lines captured from the effects a test runs through {@link Logs.run}. */
class Logs {
  readonly lines: Array<string> = []
  private readonly logger = Logger.make(({ message, fiber }) => {
    this.lines.push(`${JSON.stringify(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`)
  })
  run<A, E>(e: Effect.Effect<A, E>): Promise<A> {
    return run(e.pipe(Effect.provide(Logger.layer([this.logger]))))
  }
  toString(): string {
    return this.lines.join("\n")
  }
}

const newRecorder = async (): Promise<{ r: Usage.Recorder; st: Store.Store }> => {
  const st = await open(join(tempDir(), "local-base.db"))
  const r = await run(Usage.Recorder.make(st))
  r.now = () => noon
  return { r, st }
}

const event = (status: number, durationMs: number): Usage.Event => ({
  kind: "api-key",
  principal: "key_a",
  route: "chat",
  model: "m",
  status,
  durationMs,
  at: new Date(noon)
})

const report = (r: Usage.Recorder, q: Partial<Usage.Query> = {}) =>
  run(r.report({ ...q, from: q.from ?? new Date(noon - DAY), to: q.to ?? new Date(noon + HOUR) }))

const add = (r: Usage.Recorder, e: Usage.Event) => run(r.add(e))
const flush = (r: Usage.Recorder) => run(r.flush())
const count = async (st: Store.Store, query = "SELECT COUNT(*) AS n FROM usage_hourly"): Promise<number> =>
  Number((await run(st.sql.unsafe<{ n: number }>(query)))[0]?.n ?? -1)

/** A store that fails every statement, as a full or locked disk would. */
const closedStore = async (): Promise<Store.Store> => {
  const bad = await open(join(tempDir(), "closed.db"))
  await close(bad)
  return bad
}

describe("recording", () => {
  test("flush writes and merges", async () => {
    const { r } = await newRecorder()
    const e = { ...event(200, 100), inputTokens: 10, outputTokens: 5, hasTokens: true }
    await add(r, e)
    await flush(r)
    await add(r, e)
    await add(r, event(200, 200)) // no tokens reported
    await flush(r)
    const got = (await report(r)).totals
    expect([got.requests, got.inputTokens, got.outputTokens, got.requestsWithTokens]).toEqual([3, 20, 10, 2])
    expect(got.latencyMs.p50).not.toBeNull()
    expect(got.latencyMs.approximate).toBe(true)
  })

  // What is not yet written still counts in an answer from the running gateway.
  test("report includes pending", async () => {
    const { r, st } = await newRecorder()
    await add(r, event(200, 1))
    expect((await report(r)).totals.requests).toBe(1)
    expect(await count(st)).toBe(0)
    // Written and pending add up, without counting anything twice.
    await flush(r)
    await add(r, event(200, 1))
    expect((await report(r)).totals.requests).toBe(2)
  })

  // One row per hour, not per request: no timeline can be rebuilt from it.
  test("hourly rows only", async () => {
    const { r, st } = await newRecorder()
    for (let i = 0; i < 50; i++) await add(r, { ...event(200, 1), at: new Date(noon + i * 1000) })
    await flush(r)
    const rows = await run(
      st.sql.unsafe<{ n: number; h: number }>("SELECT COUNT(*) AS n, MIN(hour) AS h FROM usage_hourly")
    )
    expect([Number(rows[0]?.n), Number(rows[0]?.h)]).toEqual([1, Math.floor(noon / HOUR) * 3600])
    const cols = (await run(st.sql.unsafe<{ name: string }>("SELECT name FROM pragma_table_info('usage_hourly')"))).map(
      (c) => c.name
    )
    // A new column is a decision about what is stored (DESIGN §32.1): make it on purpose.
    expect(cols).toEqual([
      "hour",
      "principal_kind",
      "principal_id",
      "route",
      "model_id",
      "status",
      "requests",
      "with_tokens",
      "input_tokens",
      "output_tokens",
      "duration_ms",
      "queue_ms",
      "latency"
    ])
  })

  // A route outside the fixed list is dropped, so a label cannot become free text.
  test("unknown route is dropped", async () => {
    const { r } = await newRecorder()
    await add(r, { ...event(200, 1), route: "free text from somewhere" })
    expect((await report(r)).totals.requests).toBe(0)
  })

  test("flush failure keeps counts", async () => {
    const logs = new Logs()
    const { r, st } = await newRecorder()
    await add(r, event(200, 1))
    const good = r.store
    r.store = await closedStore()
    const failed = await logs.run(Effect.result(r.flush()))
    expect(Result.isFailure(failed)).toBe(true)
    expect(logs.toString()).toContain("usage.flush-failed")
    r.store = good
    await flush(r)
    expect(await count(st, "SELECT COALESCE(SUM(requests),0) AS n FROM usage_hourly")).toBe(1)
  })

  test("outcomes", async () => {
    const { r } = await newRecorder()
    // 408 is the gateway's own body deadline (DESIGN §31.1): an error. 499 is the client going away: not one.
    for (const s of [200, 200, 202, 400, 403, 404, 408, 422, 429, 499, 500, 502, 503]) await add(r, event(s, 1))
    const got = (await report(r)).totals
    expect([got.requests, got.refused, got.failed, got.cancelled]).toEqual([13, 6, 3, 1])
    // A client going away is not an error.
    expect(Math.abs(got.errorRate - 9 / 13)).toBeLessThan(1e-9)
  })

  test("recording off", async () => {
    const { r, st } = await newRecorder()
    await add(r, event(200, 1))
    await flush(r)
    await run(r.setRecording(false))
    await add(r, event(200, 1))
    const off = await report(r)
    // What exists stays.
    expect([off.totals.requests, off.recording]).toEqual([1, false])
    // It stays off across a restart, and comes back on when asked.
    const again = await run(Usage.Recorder.make(st))
    again.now = r.now
    await add(again, event(200, 1))
    expect((await report(again)).totals.requests).toBe(1)
    await run(again.setRecording(true))
    await add(again, event(200, 1))
    expect((await report(again)).totals.requests).toBe(2)
  })

  test("recording on by default", async () => {
    const { r } = await newRecorder()
    const got = await report(r)
    expect([got.recording, got.retentionDays, Usage.DEFAULT_RETENTION_DAYS]).toEqual([true, 30, 30])
    expect(r.settings()).toEqual({ recording: true, retentionDays: 30 })
  })
})

describe("retention and clearing", () => {
  test("retention", async () => {
    const { r, st } = await newRecorder()
    for (const bad of [0, -1, 366]) {
      const got = await run(Effect.result(r.setRetention(bad)))
      expect([bad, Result.isFailure(got) && got.failure._tag]).toEqual([bad, "InvalidRetention"])
      if (Result.isFailure(got)) expect(got.failure.message).toBe("retention must be from 1 to 365 days")
    }
    await add(r, { ...event(200, 1), at: new Date(noon - 40 * DAY) })
    await add(r, { ...event(200, 1), at: new Date(noon - 2 * DAY) })
    await flush(r)
    // Reads never return what is past retention, even before it is pruned.
    const got = await report(r, { from: new Date(noon - 90 * DAY) })
    expect(got.totals.requests).toBe(1)
    expect(got.range.from.getTime()).toBe(Math.floor(noon / HOUR) * HOUR - 30 * DAY)
    await run(r.prune())
    expect(await count(st)).toBe(1)
    await run(r.setRetention(1))
    await run(r.prune())
    expect(await count(st)).toBe(0)
    // It survives a restart.
    const again = await run(Usage.Recorder.make(st))
    again.now = r.now
    expect((await report(again)).retentionDays).toBe(1)
  })

  test("a stored retention out of range or not a number is the default", async () => {
    const { st } = await newRecorder()
    for (const v of ["0", "366", "x", "7.5"]) {
      await run(st.setSetting("usage.retention-days", v))
      expect([v, (await run(Usage.Recorder.make(st))).settings().retentionDays]).toEqual([v, 30])
    }
    await run(st.setSetting("usage.retention-days", "+7"))
    expect((await run(Usage.Recorder.make(st))).settings().retentionDays).toBe(7)
  })

  test("clear", async () => {
    const { r, st } = await newRecorder()
    await add(r, { ...event(200, 1), at: new Date(noon - 48 * HOUR) })
    await flush(r)
    await add(r, event(200, 1)) // in memory only
    await run(r.clear(new Date(noon - 24 * HOUR)))
    // Clearing before a date leaves the recent one.
    expect((await report(r, { from: new Date(noon - 72 * HOUR) })).totals.requests).toBe(1)
    await run(r.clear())
    await flush(r) // the in-memory counts must not come back
    expect(await count(st)).toBe(0)
  })

  // A flush racing a clear must not bring back what was cleared.
  test("clear and flush interleave", async () => {
    const { r, st } = await newRecorder()
    const writer = Effect.forEach(Array.from({ length: 25 }), () => Effect.andThen(r.add(event(200, 1)), r.flush()), {
      discard: true
    })
    const reader = Effect.forEach(
      Array.from({ length: 25 }),
      () => r.report({ from: new Date(noon - DAY), to: new Date(noon + HOUR) }),
      { discard: true }
    )
    await run(
      Effect.all(
        Array.from({ length: 4 }).flatMap(() => [writer, reader]),
        { concurrency: "unbounded", discard: true }
      )
    )
    await run(r.clear())
    await flush(r)
    expect(await count(st)).toBe(0)
  })

  // As with Go's RWMutex, a waiting writer stops new readers, so reports can't starve a flush or a clear.
  test("a waiting writer goes before later readers", async () => {
    const { r } = await newRecorder()
    const order: Array<string> = []
    await run(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const held = yield* Effect.forkChild(
          r["shared"](
            Effect.andThen(
              Effect.sync(() => order.push("reader 1")),
              Deferred.await(release)
            )
          )
        )
        yield* Effect.yieldNow
        const writer = yield* Effect.forkChild(r["exclusive"](Effect.sync(() => order.push("writer"))))
        yield* Effect.yieldNow
        const later = yield* Effect.forkChild(r["shared"](Effect.sync(() => order.push("reader 2"))))
        yield* Effect.yieldNow
        expect(order).toEqual(["reader 1"])
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.joinAll([held, writer, later])
      })
    )
    expect(order).toEqual(["reader 1", "writer", "reader 2"])
  })
})

describe("latency", () => {
  test("percentiles within their bound", async () => {
    const { r } = await newRecorder()
    const durations: Array<number> = []
    // A long-tailed spread from about a millisecond to about a minute.
    for (let i = 1; i <= 2000; i++) durations.push(Math.floor(Math.pow(1.0055, i) * 1e6) / 1e6)
    for (const d of durations) await add(r, event(200, d))
    durations.sort((a, b) => a - b)
    const exact = (p: number) => durations[Math.ceil(p * durations.length) - 1] ?? NaN
    const got = (await report(r)).totals.latencyMs
    for (const [name, value, want] of [
      ["p50", got.p50, exact(0.5)],
      ["p95", got.p95, exact(0.95)],
      ["p99", got.p99, exact(0.99)]
    ] as const) {
      expect([name, value !== null && Math.abs(value - want) / want <= 0.12]).toEqual([name, true])
    }
  })

  test("edges", async () => {
    const { r } = await newRecorder()
    const none = (await report(r)).totals.latencyMs
    expect([none.p50, none.approximate]).toEqual([null, true])
    await add(r, event(200, 0))
    await add(r, event(200, 5 * HOUR)) // past the top bucket
    const got = (await report(r)).totals.latencyMs
    expect(got.p50 !== null && got.p50 >= 0 && got.p99 !== null && got.p99 > 0).toBe(true)
  })

  // Merging hours gives what one hour would.
  test("merged hours match one hour", async () => {
    const one = (await newRecorder()).r
    const two = (await newRecorder()).r
    for (let i = 0; i < 100; i++) {
      const d = (i + 1) * 37
      await add(one, event(200, d))
      await add(two, { ...event(200, d), at: new Date(noon - (i % 5) * HOUR) })
    }
    await flush(one)
    await flush(two)
    const a = (await report(one)).totals.latencyMs
    const b = (await report(two)).totals.latencyMs
    expect([a.p50, a.p95, a.p99]).toEqual([b.p50, b.p95, b.p99])
  })

  test("the stored histogram is Go's json.Marshal of a map[int]int64", async () => {
    const { r, st } = await newRecorder()
    for (const d of [1, 2, 1.5, 1000, 3]) await add(r, event(200, d))
    await flush(r)
    // Keys sorted as strings, as Go writes them.
    const rows = await run(st.sql.unsafe<{ latency: string }>("SELECT latency FROM usage_hourly"))
    expect(rows[0]?.latency).toBe('{"0":1,"2":1,"31":1,"4":1,"5":1}')
    // A row Go wrote merges with what this writes.
    await run(st.sql.unsafe(`UPDATE usage_hourly SET latency = '{"10":2,"0":1}'`))
    await add(r, event(200, 1))
    await flush(r)
    const merged = await run(st.sql.unsafe<{ latency: string }>("SELECT latency FROM usage_hourly"))
    expect(merged[0]?.latency).toBe('{"0":2,"10":2}')
    expect(Usage.decodeLatency("not json")).toBeUndefined()
    expect(Usage.decodeLatency('{"x":1}')).toBeUndefined()
    expect(Usage.decodeLatency("null")).toEqual(new Map())
  })
})

describe("reading", () => {
  test("groups, series and filters", async () => {
    const { r, st } = await newRecorder()
    await run(
      st.sql.unsafe(
        `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at) VALUES ('key_a','my editor','p','h','t','t')`
      )
    )
    const addN = async (kind: string, id: string, route: string, model: string, at: number, n: number) => {
      for (let i = 0; i < n; i++) {
        await add(r, { kind, principal: id, route, model, status: 200, durationMs: 1000, at: new Date(at) })
      }
    }
    await addN("api-key", "key_a", "chat", "m1", noon, 3)
    await addN("api-key", "key_a", "embeddings", "m2", noon - HOUR, 1)
    await addN("api-key", "key_gone", "chat", "m1", noon, 5)
    await addN("browser", "browser:abc", "chat", "m1", noon, 2)
    await flush(r)

    const all = await report(r, { group: ["principal"] })
    expect([all.totals.requests, all.groups.length]).toEqual([11, 3])
    // First by requests, with no name for a key that is gone.
    expect(all.groups[0]?.principal).toEqual({ kind: "api-key", id: "key_gone" })
    expect(all.groups[0]?.requests).toBe(5)
    // A key's name is read when usage is read.
    expect(all.groups[1]?.principal).toEqual({ kind: "api-key", id: "key_a", name: "my editor" })
    // A browser identity has no name.
    expect(all.groups[2]?.principal).toEqual({ kind: "browser", id: "browser:abc" })
    // Only what was grouped by.
    expect([all.groups[0]?.model, all.groups[0]?.route]).toEqual([undefined, undefined])

    const byModel = await report(r, { principal: "key_a", group: ["model", "route"] })
    expect([
      byModel.totals.requests,
      byModel.groups.length,
      byModel.groups[0]?.model,
      byModel.groups[0]?.route
    ]).toEqual([4, 2, "m1", "chat"])
    expect((await report(r, { route: "embeddings" })).totals.requests).toBe(1)
    expect((await report(r, { model: "m2" })).totals.requests).toBe(1)
    expect((await report(r)).groups).toEqual([])
    const series = (await report(r)).series
    expect([series.length, series[0]?.requests, series[1]?.requests]).toEqual([2, 1, 10])
    expect((series[0]?.t.getTime() ?? 0) < (series[1]?.t.getTime() ?? 0)).toBe(true)
    expect(series[1]?.p95Ms).not.toBeNull()
    expect((await report(r, { from: new Date(noon - 48 * HOUR) })).range.step).toBe("hour")
    const days = await report(r, { from: new Date(noon - 20 * DAY) })
    expect([days.range.step, days.series.length]).toEqual(["day", 1])
  })

  test("the report's JSON is Go's", async () => {
    const { r, st } = await newRecorder()
    await run(
      st.sql.unsafe(
        `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at) VALUES ('key_a','my editor','p','h','t','t')`
      )
    )
    await add(r, { ...event(200, 1), inputTokens: 3, outputTokens: 4, hasTokens: true, queueWaitMs: 5 })
    await add(r, { ...event(500, 1), principal: "key_b" })
    const got = await report(r, { group: ["principal", "model"] })
    expect(JSON.stringify(Usage.reportJSON(got))).toBe(
      JSON.stringify({
        object: "localbase.usage",
        scope: "self",
        range: { from: "2026-11-01T12:30:00Z", to: "2026-11-02T13:30:00Z", step: "hour" },
        recording: true,
        retentionDays: 30,
        totals: {
          requests: 2,
          failed: 1,
          refused: 0,
          cancelled: 0,
          errorRate: 0.5,
          inputTokens: 3,
          outputTokens: 4,
          requestsWithTokens: 1,
          latencyMs: { p50: 1, p95: 1, p99: 1, approximate: true },
          queueWaitMsAvg: 2.5
        }
      }).slice(0, -1) +
        ',"groups":[' +
        '{"principal":{"kind":"api-key","id":"key_a","name":"my editor"},"model":"m","requests":1,"failed":0,"refused":0,"cancelled":0,"errorRate":0,"inputTokens":3,"outputTokens":4,"requestsWithTokens":1,"latencyMs":{"p50":1,"p95":1,"p99":1,"approximate":true},"queueWaitMsAvg":5},' +
        '{"principal":{"kind":"api-key","id":"key_b"},"model":"m","requests":1,"failed":1,"refused":0,"cancelled":0,"errorRate":1,"inputTokens":0,"outputTokens":0,"requestsWithTokens":0,"latencyMs":{"p50":1,"p95":1,"p99":1,"approximate":true},"queueWaitMsAvg":0}],' +
        '"series":[{"t":"2026-11-02T12:00:00Z","requests":2,"failed":1,"refused":0,"cancelled":0,"inputTokens":3,"outputTokens":4,"p95Ms":1}]}'
    )
    const empty = Usage.reportJSON(
      await run((await newRecorder()).r.report({ from: new Date(noon), to: new Date(noon + 500) }))
    )
    expect(JSON.stringify(empty)).toContain('"latencyMs":{"p50":null,"p95":null,"p99":null,"approximate":true}')
    expect(JSON.stringify(empty)).toContain('"to":"2026-11-02T12:30:00.5Z"')
  })

  test("parseRange", () => {
    const cases: Array<[string, string, string, boolean, number]> = [
      ["", "", "", true, 7 * DAY],
      ["24h", "", "", true, DAY],
      ["7d", "", "", true, 7 * DAY],
      ["30d", "", "", true, 30 * DAY],
      ["1y", "", "", false, 0],
      ["", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", true, DAY],
      ["", "nonsense", "", false, 0],
      ["", "2026-11-02T00:00:00Z", "2026-11-01T00:00:00Z", false, 0],
      ["7d", "2026-11-01T00:00:00Z", "", false, 0],
      ["toString", "", "", false, 0],
      ["", "2026-11-01T00:00:00+01:00", "2026-11-01T00:00:00Z", true, HOUR],
      ["", "2026-02-30T00:00:00Z", "", false, 0],
      ["", "2026-11-01 00:00:00Z", "", false, 0]
    ]
    for (const [rng, from, to, ok, span] of cases) {
      const got = Usage.parseRange(rng, from, to, new Date(noon))
      expect([rng, from, to, Result.isSuccess(got)]).toEqual([rng, from, to, ok])
      if (Result.isSuccess(got)) expect(got.success.to.getTime() - got.success.from.getTime()).toBe(span)
    }
    const end = Usage.parseRange("", "", "", new Date(noon))
    expect(Result.isSuccess(end) && end.success.to.getTime()).toBe(Math.floor(noon / HOUR) * HOUR + HOUR)
    const both = Usage.parseRange("7d", "2026-11-01T00:00:00Z", "", new Date(noon))
    expect(Result.isFailure(both) && both.failure.message).toBe("give range, or from and to, not both")
  })

  test("who may see and change", () => {
    const can = (granted: ReadonlyArray<string>) => (p: string) => granted.includes(p)
    expect([
      Usage.canSeeAll(can(["models:manage"])),
      Usage.canSeeAll(can(["system:read"])),
      Usage.canSeeAll(can([]))
    ]).toEqual([true, true, false])
    expect([
      Usage.canChange(can(["system:manage"])),
      Usage.canChange(can(["access:manage"])),
      Usage.canChange(can(["system:read"]))
    ]).toEqual([true, true, false])
  })
})

// Nothing here can reach a network or a collector (DESIGN §32.1).
test("imports", () => {
  const dir = join(import.meta.dir, "../../src/usage")
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    const text = fs.readFileSync(join(dir, name), "utf8")
    for (const m of text.matchAll(/\bfrom\s+"([^"]+)"|\bimport\(\s*"([^"]+)"/g)) {
      const spec = m[1] ?? m[2] ?? ""
      const bad =
        /^(node:)?(net|http|https|http2|dgram|tls|dns)(\/|$)/.test(spec) ||
        /unstable\/http|\/obs\/|\/otlp\/|^\.\.?\/(obs|otlp)\b/.test(spec)
      expect([name, spec, bad]).toEqual([name, spec, false])
    }
    expect([name, /\bfetch\(|Bun\.connect|WebSocket/.test(text)]).toEqual([name, false])
  }
})

describe("start", () => {
  test("says when the first prune fails", async () => {
    const logs = new Logs()
    const { r } = await newRecorder()
    r.store = await closedStore()
    await logs.run(Effect.scoped(r.start))
    expect(logs.toString()).toContain("usage.prune-failed")
  })

  // Flush's own line says the counts are kept in memory. On the way out that stops being true.
  test("says when the last write loses counts", async () => {
    const logs = new Logs()
    const { r } = await newRecorder()
    await add(r, event(200, 1))
    r.store = await closedStore()
    await logs.run(Effect.scoped(r.start))
    expect(logs.toString()).toContain("usage.last-flush-failed")
  })

  test("is quiet when the last write works", async () => {
    const logs = new Logs()
    const { r, st } = await newRecorder()
    await add(r, event(200, 1))
    await logs.run(Effect.scoped(r.start))
    expect(logs.toString()).not.toContain("failed")
    expect(await count(st)).toBe(1)
  })
})
