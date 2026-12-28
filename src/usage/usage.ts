// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Hourly totals of inference requests: counts, token totals and durations,
 * per principal, route, model and status. It never holds a prompt, a reply, a body, a file name or a
 * credential, and it has no way to send anything anywhere: a test keeps network and telemetry modules
 * out of this folder.
 */
import { Data, Effect, Fiber, Result, Semaphore } from "effect"
import type { Scope } from "effect"
import type * as Store from "../store/store.ts"
import { transaction } from "../store/transactions.ts"
import { errorText } from "../shared/errors.ts"
import { compareBytes } from "../shared/order.ts"

/** How long totals are kept unless changed. */
export const DEFAULT_RETENTION_DAYS = 30
const MIN_RETENTION_DAYS = 1
const MAX_RETENTION_DAYS = 365

const RETENTION_KEY = "usage.retention-days"
const RECORDING_KEY = "usage.recording"

/** Bounds what a crash can lose. */
export const FLUSH_INTERVAL_MS = 30_000
const PRUNE_INTERVAL_MS = 60 * 60_000

// Latency buckets are 25% apart, from 1 ms to about an hour: a value reads back within about 12%.
const BUCKET_FACTOR = 1.25
const TOP_BUCKET = 68

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

/** The fixed list of what can be counted. Nothing else is stored as a route. */
export const ROUTES: ReadonlyArray<string> = [
  "chat",
  "embeddings",
  "decision",
  "speech",
  "transcription",
  "translation",
  "image",
  "image-edit",
  "video"
]

/** Who may read everything, by a caller's permission check. */
export const canSeeAll = (can: (permission: string) => boolean): boolean => can("models:manage") || can("system:read")

/**
 * Who may clear and change settings. access:manage can grant itself system:manage
 * anyway, so allowing it escalates nothing.
 */
export const canChange = (can: (permission: string) => boolean): boolean => can("system:manage") || can("access:manage")

/**
 * One finished request. The caller vouches that model is an id the gateway knows, or empty. Durations
 * are milliseconds; at defaults to now.
 */
export interface Event {
  readonly kind: string
  readonly principal: string
  readonly route: string
  readonly model: string
  readonly status: number
  readonly durationMs: number
  readonly queueWaitMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly hasTokens?: boolean
  readonly at?: Date
}

interface RowKey {
  readonly hour: number
  readonly kind: string
  readonly principal: string
  readonly route: string
  readonly model: string
  readonly status: number
}

const keyId = (k: RowKey): string => JSON.stringify([k.hour, k.kind, k.principal, k.route, k.model, k.status])

interface Totals {
  requests: number
  withTokens: number
  input: number
  output: number
  durationMs: number
  queueMs: number
  latency: Map<number, number>
}

const emptyTotals = (): Totals => ({
  requests: 0,
  withTokens: 0,
  input: 0,
  output: 0,
  durationMs: 0,
  queueMs: 0,
  latency: new Map()
})

const merge = (t: Totals, o: Totals): void => {
  t.requests += o.requests
  t.withTokens += o.withTokens
  t.input += o.input
  t.output += o.output
  t.durationMs += o.durationMs
  t.queueMs += o.queueMs
  for (const [b, n] of o.latency) t.latency.set(b, (t.latency.get(b) ?? 0) + n)
}

/** A histogram as stored: bucket to count, keys sorted as strings. */
export const encodeLatency = (m: ReadonlyMap<number, number>): string =>
  "{" +
  [...m.entries()]
    .map(([b, n]) => [String(b), n] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([b, n]) => `${JSON.stringify(b)}:${n}`)
    .join(",") +
  "}"

/** A stored histogram, or undefined for text that isn't one. */
export const decodeLatency = (text: string): Map<number, number> | undefined => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  const out = new Map<number, number>()
  if (v === null) return out
  if (typeof v !== "object" || Array.isArray(v)) return undefined
  for (const [k, n] of Object.entries(v)) {
    if (!/^[+-]?\d+$/.test(k)) return undefined
    const b = Number(k)
    if (!Number.isSafeInteger(b)) return undefined
    if (n === null) continue
    if (typeof n !== "number" || !Number.isSafeInteger(n)) return undefined
    out.set(b, (out.get(b) ?? 0) + n)
  }
  return out
}

const bucket = (ms: number): number => {
  if (ms <= 1) return 0
  return Math.min(Math.ceil(Math.log(ms) / Math.log(BUCKET_FACTOR)), TOP_BUCKET)
}

/** A bucket's middle, in ms: at most 12% from anything in it. */
const bucketMs = (b: number): number => (b <= 0 ? 1 : Math.pow(BUCKET_FACTOR, b - 0.5))

const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * 3600
const unix = (ms: number): number => Math.floor(ms / 1000)

export class InvalidRetention extends Data.TaggedError("InvalidRetention")<{ readonly days: number }> {
  override get message(): string {
    return `retention must be from ${MIN_RETENTION_DAYS} to ${MAX_RETENTION_DAYS} days`
  }
}

/** What to report. principal narrows to one id; from and to are required. */
export interface Query {
  readonly from: Date
  readonly to: Date
  readonly principal?: string
  readonly model?: string
  readonly route?: string
  /** Any of principal, model, route. */
  readonly group?: ReadonlyArray<string>
}

/** Approximate by construction. With no requests its figures are null. */
export interface Latency {
  readonly p50: number | null
  readonly p95: number | null
  readonly p99: number | null
  readonly approximate: boolean
}

/** The figures every level of a report has. */
export interface Stats {
  readonly requests: number
  readonly failed: number
  readonly refused: number
  readonly cancelled: number
  readonly errorRate: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly requestsWithTokens: number
  readonly latencyMs: Latency
  readonly queueWaitMsAvg: number
}

/** Who a group is. name is present only for a key that still exists. */
export interface Principal {
  readonly kind: string
  readonly id: string
  readonly name?: string
}

/** One line of a breakdown, with only the fields grouped by. */
export interface Group extends Stats {
  readonly principal?: Principal
  readonly model?: string
  readonly route?: string
  /** The start of the last hour with a request. */
  readonly lastHour: Date
}

/** One step of the series. A step with no requests is left out. */
export interface Point {
  readonly t: Date
  readonly requests: number
  readonly failed: number
  readonly refused: number
  readonly cancelled: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly p95Ms: number | null
}

/** What a report covers, after retention. */
export interface Span {
  readonly from: Date
  readonly to: Date
  readonly step: string
}

/** What /_localbase/usage answers; {@link reportJSON} gives its JSON shape. */
export interface Report {
  readonly object: string
  readonly scope: string
  readonly range: Span
  readonly recording: boolean
  readonly retentionDays: number
  readonly totals: Stats
  readonly groups: ReadonlyArray<Group>
  readonly series: ReadonlyArray<Point>
}

/** RFC 3339 with the fraction's trailing zeros trimmed. */
const wireTime = (d: Date): string =>
  d.toISOString().replace(/\.(\d*?)0*Z$/, (_, f: string) => (f === "" ? "Z" : `.${f}Z`))

/** The report as the API answers it: field order, omitted fields and times. */
export const reportJSON = (r: Report): unknown => ({
  object: r.object,
  scope: r.scope,
  range: { from: wireTime(r.range.from), to: wireTime(r.range.to), step: r.range.step },
  recording: r.recording,
  retentionDays: r.retentionDays,
  totals: statsJSON(r.totals),
  groups: r.groups.map((g) => ({
    ...(g.principal === undefined
      ? {}
      : {
          principal: {
            kind: g.principal.kind,
            id: g.principal.id,
            ...(g.principal.name === undefined || g.principal.name === "" ? {} : { name: g.principal.name })
          }
        }),
    ...(g.model === undefined ? {} : { model: g.model }),
    ...(g.route === undefined ? {} : { route: g.route }),
    lastHour: wireTime(g.lastHour),
    ...statsJSON(g)
  })),
  series: r.series.map((p) => ({
    t: wireTime(p.t),
    requests: p.requests,
    failed: p.failed,
    refused: p.refused,
    cancelled: p.cancelled,
    inputTokens: p.inputTokens,
    outputTokens: p.outputTokens,
    p95Ms: p.p95Ms
  }))
})

const statsJSON = (s: Stats) => ({
  requests: s.requests,
  failed: s.failed,
  refused: s.refused,
  cancelled: s.cancelled,
  errorRate: s.errorRate,
  inputTokens: s.inputTokens,
  outputTokens: s.outputTokens,
  requestsWithTokens: s.requestsWithTokens,
  latencyMs: { p50: s.latencyMs.p50, p95: s.latencyMs.p95, p99: s.latencyMs.p99, approximate: s.latencyMs.approximate },
  queueWaitMsAvg: s.queueWaitMsAvg
})

export class InvalidRange extends Data.TaggedError("InvalidRange")<{ readonly message: string }> {}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/**
 * An RFC 3339 time: four-digit year, two-digit month, day, minute and second, a one or two digit
 * hour, an optional fraction after "." or ",", then "Z" or ±hh:mm. The fraction is kept to
 * the millisecond.
 */
export const parseRFC3339 = (s: string): Date | undefined => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d+))?(?:(Z)|([+-])(\d{2}):(\d{2}))$/.exec(s)
  if (m === null) return undefined
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = m.slice(1, 7).map(Number)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = month === 2 && leap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0)
  if (month < 1 || month > 12 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59) return undefined
  let offset = 0
  if (m[8] === undefined) {
    const oh = Number(m[10])
    const om = Number(m[11])
    if (oh > 24 || om > 60) return undefined
    offset = (m[9] === "-" ? -1 : 1) * (oh * 60 + om) * 60_000
  }
  const ms = Number(((m[7] ?? "") + "000").slice(0, 3))
  const t = new Date(0)
  t.setUTCFullYear(year, month - 1, day)
  t.setUTCHours(hour, minute, second, ms)
  return new Date(t.getTime() - offset)
}

/** Reads 24h, 7d or 30d (default 7d), or explicit RFC 3339 times, not both. */
export const parseRange = (
  rng: string,
  from: string,
  to: string,
  now: Date
): Result.Result<{ readonly from: Date; readonly to: Date }, InvalidRange> => {
  const fail = (message: string) => Result.fail(new InvalidRange({ message }))
  let end = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS
  if (from !== "" || to !== "") {
    if (rng !== "") return fail("give range, or from and to, not both")
    let start = end - 7 * DAY_MS
    if (from !== "") {
      const t = parseRFC3339(from)
      if (t === undefined) return fail("from must be an RFC 3339 time")
      start = t.getTime()
    }
    if (to !== "") {
      const t = parseRFC3339(to)
      if (t === undefined) return fail("to must be an RFC 3339 time")
      end = t.getTime()
    }
    if (!(start < end)) return fail("from must be before to")
    return Result.succeed({ from: new Date(start), to: new Date(end) })
  }
  const span: Record<string, number> = { "": 7 * DAY_MS, "24h": DAY_MS, "7d": 7 * DAY_MS, "30d": 30 * DAY_MS }
  const d = Object.hasOwn(span, rng) ? span[rng] : undefined
  if (d === undefined) return fail("range must be 24h, 7d or 30d")
  return Result.succeed({ from: new Date(end - d), to: new Date(end) })
}

class Accum {
  requests = 0
  failed = 0
  refused = 0
  cancelled = 0
  inputTokens = 0
  outputTokens = 0
  requestsWithTokens = 0
  queueMs = 0
  latency = new Map<number, number>()

  add(status: number, t: Totals): void {
    this.requests += t.requests
    if (status === 499) this.cancelled += t.requests
    else if (status >= 500) this.failed += t.requests
    else if (status >= 400) this.refused += t.requests
    this.inputTokens += t.input
    this.outputTokens += t.output
    this.requestsWithTokens += t.withTokens
    this.queueMs += t.queueMs
    for (const [b, n] of t.latency) this.latency.set(b, (this.latency.get(b) ?? 0) + n)
  }

  finish(): Stats {
    const n = this.requests
    return {
      requests: n,
      failed: this.failed,
      refused: this.refused,
      cancelled: this.cancelled,
      errorRate: n > 0 ? (this.failed + this.refused) / n : 0,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      requestsWithTokens: this.requestsWithTokens,
      latencyMs: {
        p50: n > 0 ? percentile(this.latency, n, 0.5) : null,
        p95: n > 0 ? percentile(this.latency, n, 0.95) : null,
        p99: n > 0 ? percentile(this.latency, n, 0.99) : null,
        approximate: true
      },
      queueWaitMsAvg: n > 0 ? this.queueMs / n : 0
    }
  }
}

const percentile = (hist: ReadonlyMap<number, number>, total: number, p: number): number | null => {
  if (total <= 0) return null
  const rank = Math.ceil(p * total)
  let seen = 0
  for (const b of [...hist.keys()].sort((x, y) => x - y)) {
    seen += hist.get(b) ?? 0
    if (seen >= rank) return bucketMs(b)
  }
  return null
}

interface Sum {
  readonly g: Omit<Group, keyof Stats | "lastHour">
  readonly a: Accum
  /** Unix seconds. */
  last: number
}

/** Sums the rows the query selects: overall, per group and per time step. */
const aggregate = (rows: Iterable<{ readonly key: RowKey; readonly totals: Totals }>, q: Query, step: number) => {
  const group = q.group ?? []
  const all = new Accum()
  const groups = new Map<string, Sum>()
  const points = new Map<number, Accum>()
  for (const { key: k, totals: t } of rows) {
    if (
      (q.principal !== undefined && q.principal !== "" && k.principal !== q.principal) ||
      (q.model !== undefined && q.model !== "" && k.model !== q.model) ||
      (q.route !== undefined && q.route !== "" && k.route !== q.route)
    ) {
      continue
    }
    all.add(k.status, t)
    const slot = Math.floor((k.hour * 1000) / step) * step
    let point = points.get(slot)
    if (point === undefined) points.set(slot, (point = new Accum()))
    point.add(k.status, t)
    if (group.length === 0) continue
    let id = ""
    let principal: Principal | undefined
    if (group.includes("principal")) {
      principal = { kind: k.kind, id: k.principal }
      id += k.kind + "\x00" + k.principal
    }
    id += "\x00"
    const model = group.includes("model") ? k.model : undefined
    if (model !== undefined) id += model
    id += "\x00"
    const route = group.includes("route") ? k.route : undefined
    if (route !== undefined) id += route
    let e = groups.get(id)
    if (e === undefined) {
      e = {
        g: {
          ...(principal === undefined ? {} : { principal }),
          ...(model === undefined ? {} : { model }),
          ...(route === undefined ? {} : { route })
        },
        a: new Accum(),
        last: k.hour
      }
      groups.set(id, e)
    }
    e.last = Math.max(e.last, k.hour)
    e.a.add(k.status, t)
  }
  return { all, groups, points }
}

/** The groups, most requests first, with key labels. */
const namedGroups = (groups: ReadonlyMap<string, Sum>, names: ReadonlyMap<string, string>): Array<Group> => {
  const out: Array<Group> = [...groups.entries()]
    .sort(([a], [b]) => compareBytes(a, b))
    .map(([, e]) => {
      const p = e.g.principal
      const name = p !== undefined && p.kind === "api-key" ? names.get(p.id) : undefined
      return {
        ...e.g,
        ...(p === undefined ? {} : { principal: name === undefined || name === "" ? p : { ...p, name } }),
        lastHour: new Date(e.last * 1000),
        ...e.a.finish()
      }
    })
  out.sort((a, b) => b.requests - a.requests)
  return out
}

const seriesOf = (points: ReadonlyMap<number, Accum>): Array<Point> => {
  const series: Array<Point> = [...points.entries()]
    .sort(([a], [b]) => a - b)
    .map(([s, point]) => {
      const f = point.finish()
      return {
        t: new Date(s),
        requests: f.requests,
        failed: f.failed,
        refused: f.refused,
        cancelled: f.cancelled,
        inputTokens: f.inputTokens,
        outputTokens: f.outputTokens,
        p95Ms: f.latencyMs.p95
      }
    })
  return series
}

/** Usage totals stay on this machine, so their statements are kept out of traces. */
const untraced = Effect.withTracerEnabled(false)

/** Far more readers than can ever run at once; a writer takes them all. */
const READERS = 1 << 16

interface Row {
  readonly hour: number
  readonly principal_kind: string
  readonly principal_id: string
  readonly route: string
  readonly model_id: string
  readonly status: number
  readonly requests: number
  readonly with_tokens: number
  readonly input_tokens: number
  readonly output_tokens: number
  readonly duration_ms: number
  readonly queue_ms: number
  readonly latency: string
}

/** Counts in memory and writes hourly totals. Only serve writes them. */
export class Recorder {
  /** The clock, in ms since the epoch; tests fix it. */
  now: () => number = Date.now

  private pending = new Map<string, { readonly key: RowKey; readonly totals: Totals }>()

  /**
   * Keeps a flush and a clear from interleaving, and a read from seeing counts that have left memory
   * but not reached the database. With `turnstile` it is a read-write lock.
   */
  private readonly io = Semaphore.makeUnsafe(READERS)

  /**
   * A writer holds this while it waits for every `io` permit, and a reader passes through it first, so
   * once a writer is waiting no new reader starts. Without it, a stream of
   * overlapping reports could keep `io` from ever being free: Semaphore lets a smaller later take
   * overtake a larger waiting one.
   */
  private readonly turnstile = Semaphore.makeUnsafe(1)

  private constructor(
    /** The store written to. Tests swap in a closed one. */
    public store: Store.Store,
    private recording: boolean,
    private retention: number
  ) {}

  /** Reads the settings. Recording is on and retention is 30 days unless changed. */
  static make = Effect.fnUntraced(function* (st: Store.Store) {
    const on = yield* st.setting(RECORDING_KEY)
    const days = yield* st.setting(RETENTION_KEY)
    let retention = DEFAULT_RETENTION_DAYS
    if (days !== undefined && /^[+-]?\d+$/.test(days)) {
      const n = Number(days)
      if (n >= MIN_RETENTION_DAYS && n <= MAX_RETENTION_DAYS) retention = n
    }
    return new Recorder(st, on === undefined || on !== "off", retention)
  })

  /** Counts one request. It never waits on the database. */
  add(e: Event): Effect.Effect<void> {
    return Effect.sync(() => this.addNow(e))
  }

  private addNow(e: Event): void {
    if (!this.recording || !ROUTES.includes(e.route)) return
    const at = e.at === undefined ? this.now() : e.at.getTime()
    const key: RowKey = {
      hour: hourOf(at),
      kind: e.kind,
      principal: e.principal,
      route: e.route,
      model: e.model,
      status: e.status
    }
    const d = Math.max(e.durationMs, 0)
    const id = keyId(key)
    let entry = this.pending.get(id)
    if (entry === undefined) {
      entry = { key, totals: emptyTotals() }
      this.pending.set(id, entry)
    }
    const t = entry.totals
    t.requests++
    if (e.hasTokens === true) {
      t.withTokens++
      t.input += e.inputTokens ?? 0
      t.output += e.outputTokens ?? 0
    }
    t.durationMs += Math.floor(d)
    t.queueMs += Math.floor(Math.max(e.queueWaitMs ?? 0, 0))
    const b = bucket(d)
    t.latency.set(b, (t.latency.get(b) ?? 0) + 1)
  }

  private exclusive<A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return this.turnstile.withPermits(1)(this.io.withPermits(READERS)(untraced(effect)))
  }

  private shared<A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.andThen(this.turnstile.withPermits(1)(Effect.void), this.io.withPermits(1)(untraced(effect)))
  }

  /**
   * Writes what is in memory in one transaction. A failure keeps the counts, logs usage.flush-failed,
   * and never reaches a request.
   */
  readonly flush = Effect.fnUntraced({ self: this }, function* () {
    return yield* this.exclusive(
      Effect.suspend(() => {
        const taken = this.pending
        this.pending = new Map()
        if (taken.size === 0) return Effect.void
        return this.write(taken).pipe(
          Effect.tapError((err) =>
            Effect.suspend(() => {
              for (const [id, entry] of taken) {
                const cur = this.pending.get(id)
                if (cur !== undefined) merge(entry.totals, cur.totals)
                this.pending.set(id, entry)
              }
              return Effect.logWarning("Could not write usage totals; they are kept in memory.").pipe(
                Effect.annotateLogs({ event: "usage.flush-failed", error: errorText(err) })
              )
            })
          )
        )
      })
    )
  })

  private write(rows: ReadonlyMap<string, { readonly key: RowKey; readonly totals: Totals }>) {
    const sql = this.store.sql
    return transaction(
      sql,
      Effect.gen(function* () {
        for (const { key: k, totals: t } of rows.values()) {
          const merged = emptyTotals()
          merge(merged, t)
          const old = yield* sql<{ latency: string }>`SELECT latency FROM usage_hourly WHERE hour=${k.hour}
            AND principal_kind=${k.kind} AND principal_id=${k.principal} AND route=${k.route}
            AND model_id=${k.model} AND status=${k.status}`
          const hist = old[0] === undefined ? undefined : decodeLatency(old[0].latency)
          if (hist !== undefined) merge(merged, { ...emptyTotals(), latency: hist })
          yield* sql`INSERT INTO usage_hourly
			(hour, principal_kind, principal_id, route, model_id, status, requests, with_tokens, input_tokens, output_tokens, duration_ms, queue_ms, latency)
			VALUES (${k.hour},${k.kind},${k.principal},${k.route},${k.model},${k.status},${t.requests},${t.withTokens},${t.input},${t.output},${t.durationMs},${t.queueMs},${encodeLatency(merged.latency)})
			ON CONFLICT (hour, principal_kind, principal_id, route, model_id, status) DO UPDATE SET
			requests = requests + excluded.requests, with_tokens = with_tokens + excluded.with_tokens,
			input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
			duration_ms = duration_ms + excluded.duration_ms, queue_ms = queue_ms + excluded.queue_ms, latency = excluded.latency`
        }
      })
    )
  }

  /** The oldest hour retention allows, in ms. */
  private floor(): number {
    return Math.floor(this.now() / HOUR_MS) * HOUR_MS - this.retention * DAY_MS
  }

  /** Removes what is past retention. */
  readonly prune = Effect.fnUntraced({ self: this }, function* () {
    yield* this.exclusive(
      Effect.suspend(() => this.store.sql`DELETE FROM usage_hourly WHERE hour < ${unix(this.floor())}`)
    )
  })

  /** Removes every total, or only those before a time, here and in memory. */
  readonly clear = Effect.fnUntraced({ self: this }, function* (before?: Date) {
    yield* this.exclusive(
      Effect.suspend(() => {
        const cut = before === undefined ? undefined : unix(before.getTime())
        for (const [id, { key }] of this.pending) {
          if (cut === undefined || key.hour < cut) this.pending.delete(id)
        }
        return cut === undefined
          ? this.store.sql`DELETE FROM usage_hourly`
          : this.store.sql`DELETE FROM usage_hourly WHERE hour < ${cut}`
      })
    )
  })

  /** Whether counting is on, and for how many days totals are kept. */
  settings(): { readonly recording: boolean; readonly retentionDays: number } {
    return { recording: this.recording, retentionDays: this.retention }
  }

  /** Keeps totals for this many days. */
  readonly setRetention = Effect.fnUntraced({ self: this }, function* (days: number) {
    if (!Number.isInteger(days) || days < MIN_RETENTION_DAYS || days > MAX_RETENTION_DAYS) {
      return yield* new InvalidRetention({ days })
    }
    yield* this.store.setSetting(RETENTION_KEY, String(days))
    this.retention = days
  })

  /** Turns counting on or off. What exists stays until it is cleared or ages out. */
  readonly setRecording = Effect.fnUntraced({ self: this }, function* (on: boolean) {
    yield* this.store.setSetting(RECORDING_KEY, on ? "on" : "off")
    this.recording = on
  })

  private readonly pruneOrWarn: Effect.Effect<void> = Effect.suspend(() => this.prune()).pipe(
    Effect.catch((err) =>
      Effect.logWarning("Could not prune usage totals.").pipe(
        Effect.annotateLogs({ event: "usage.prune-failed", error: errorText(err) })
      )
    )
  )

  /**
   * Writes every 30 s and prunes hourly, for the scope's lifetime; it prunes once first. Closing the
   * scope stops it after one last write.
   */
  readonly start: Effect.Effect<void, never, Scope.Scope> = Effect.suspend(() => {
    let pruned = false
    const firstPrune = Effect.uninterruptible(
      Effect.suspend(() => {
        pruned = true
        return this.pruneOrWarn
      })
    )
    // Flush logs a failure and keeps the counts in memory, and the next tick retries.
    const flushes = Effect.forever(
      Effect.andThen(
        Effect.sleep(FLUSH_INTERVAL_MS),
        Effect.suspend(() =>
          this.pending.size === 0 ? Effect.void : Effect.uninterruptible(Effect.ignore(this.flush()))
        )
      )
    )
    const prunes = Effect.forever(
      Effect.andThen(Effect.sleep(PRUNE_INTERVAL_MS), Effect.uninterruptible(this.pruneOrWarn))
    )
    const loop = Effect.andThen(firstPrune, Effect.all([flushes, prunes], { concurrency: "unbounded", discard: true }))
    return Effect.asVoid(
      Effect.acquireRelease(Effect.forkDetach(loop), (fiber) =>
        Fiber.interrupt(fiber).pipe(
          Effect.andThen(Effect.suspend(() => (pruned ? Effect.void : this.pruneOrWarn))),
          // There is no next tick, so what this can't write goes when the process does.
          Effect.andThen(
            this.flush().pipe(
              Effect.catch((err) =>
                Effect.logWarning("The last usage totals could not be written and are lost.").pipe(
                  Effect.annotateLogs({ event: "usage.last-flush-failed", error: errorText(err) })
                )
              )
            )
          )
        )
      )
    )
  })

  /** The stored totals of the hours in [lo, hi), with what has not reached the database added. */
  private rows(lo: number, hi: number) {
    return Effect.gen({ self: this }, function* () {
      const rows = new Map<string, { readonly key: RowKey; readonly totals: Totals }>()
      const list = yield* this.store.sql<Row>`SELECT hour, principal_kind, principal_id, route, model_id, status,
          requests, with_tokens, input_tokens, output_tokens, duration_ms, queue_ms, latency FROM usage_hourly
          WHERE hour >= ${lo} AND hour < ${hi}`
      for (const r of list) {
        const key: RowKey = {
          hour: Number(r.hour),
          kind: r.principal_kind,
          principal: r.principal_id,
          route: r.route,
          model: r.model_id,
          status: Number(r.status)
        }
        rows.set(keyId(key), {
          key,
          totals: {
            requests: Number(r.requests),
            withTokens: Number(r.with_tokens),
            input: Number(r.input_tokens),
            output: Number(r.output_tokens),
            durationMs: Number(r.duration_ms),
            queueMs: Number(r.queue_ms),
            latency: decodeLatency(r.latency) ?? new Map()
          }
        })
      }
      for (const [id, { key, totals }] of this.pending) {
        if (key.hour < lo || key.hour >= hi) continue
        const cur = rows.get(id)
        if (cur !== undefined) merge(cur.totals, totals)
        else {
          const c = emptyTotals()
          merge(c, totals)
          rows.set(id, { key, totals: c })
        }
      }
      return rows
    })
  }

  /** Answers a query from the database and what is still in memory. */
  readonly report = Effect.fnUntraced(
    { self: this },
    function* (q: Query) {
      let from = q.from.getTime()
      const to = q.to.getTime()
      const floor = this.floor()
      if (from < floor) from = floor
      const day = to - from > 7 * DAY_MS + HOUR_MS
      const step = day ? DAY_MS : HOUR_MS
      const lo = hourOf(from)
      const hi = unix(to)

      const rows = yield* this.rows(lo, hi)
      const group = q.group ?? []
      const { all, groups, points } = aggregate(rows.values(), q, step)
      const names = yield* this.keyNames(group)
      const report: Report = {
        object: "localbase.usage",
        scope: "self",
        range: { from: new Date(from), to: new Date(to), step: day ? "day" : "hour" },
        recording: this.recording,
        retentionDays: this.retention,
        totals: all.finish(),
        groups: namedGroups(groups, names),
        series: seriesOf(points)
      }
      return report
    },
    (effect) => this.shared(effect)
  )

  /** Keys' labels, read when usage is read. The table holds ids only. */
  private keyNames(group: ReadonlyArray<string>): Effect.Effect<ReadonlyMap<string, string>> {
    if (!group.includes("principal")) return Effect.succeed(new Map())
    return this.store.sql<{ id: string; name: string }>`SELECT id, name FROM api_keys`.pipe(
      Effect.map((rows) => new Map(rows.map((r) => [r.id, r.name]))),
      Effect.orElseSucceed(() => new Map<string, string>())
    )
  }
}
