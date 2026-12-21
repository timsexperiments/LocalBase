// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Sending a batch and reporting failures (internal/otlp/export.go): two attempts within five
 * seconds, retrying 429/502/503/504 and transport errors (Retry-After honoured when it fits), a
 * collector's partial success counted as a failure, and one diagnostic per outage instead of one per
 * failed batch. Failure text never includes the endpoint, headers or body.
 */
import { Effect, Result } from "effect"
import { makeFetch } from "../localhttp/localhttp.ts"
import { boundedText } from "../obs/event.ts"
import { fields } from "./wire.ts"

/** Export limits (TS otel.ts). */
export const MAX_QUEUE = 2048
export const MAX_BATCH = 256
export const EXPORT_DELAY_MS = 1000
export const EXPORT_TIMEOUT_MS = 5000
export const CLOSE_DEADLINE_MS = 5000
export const MAX_ATTEMPTS = 2
export const RETRY_BASE_MS = 250

/** How often one failing channel logs during an outage. */
export const SUMMARY_INTERVAL_MS = 10 * 60 * 1000

/**
 * Reports exporter problems (severity info|warn|error). The caller writes it to the local log only,
 * never back through the exporter.
 */
export type Diagnostic = (severity: string, message: string, attrs: Record<string, unknown>) => void

// --- Retry-After --------------------------------------------------------------------

const isDigits = (s: string) => /^[0-9]+$/.test(s)

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const day = `(?:${DAYS.join("|")})`
const longDay = `(?:${LONG_DAYS.join("|")})`
const month = `(${MONTHS.join("|")})`
const clock = "(\\d{2}):(\\d{2}):(\\d{2})"
const RFC1123 = new RegExp(`^${day}, (\\d{2}) ${month} (\\d{4}) ${clock} GMT$`)
const RFC850 = new RegExp(`^${longDay}, (\\d{2})-${month}-(\\d{2}) ${clock} GMT$`)
const ANSIC = new RegExp(`^${day} ${month} ( \\d|\\d{1,2}) ${clock} (\\d{4})$`)

const utc = (y: number, mon: string, d: number, h: number, mi: number, s: number): number | undefined => {
  const m = MONTHS.indexOf(mon)
  if (h > 23 || mi > 59 || s > 59 || d < 1) return undefined
  const t = Date.UTC(y, m, d, h, mi, s)
  return new Date(t).getUTCDate() === d ? t : undefined
}

/** http.ParseTime: an HTTP date in milliseconds, or undefined. */
export const parseHttpTime = (v: string): number | undefined => {
  let m = RFC1123.exec(v)
  if (m !== null) return utc(Number(m[3]), m[2] ?? "", Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
  m = RFC850.exec(v)
  if (m !== null) {
    const yy = Number(m[3])
    return utc(yy >= 69 ? 1900 + yy : 2000 + yy, m[2] ?? "", Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
  }
  m = ANSIC.exec(v)
  if (m !== null) {
    return utc(Number(m[6]), m[1] ?? "", Number((m[2] ?? "").trim()), Number(m[3]), Number(m[4]), Number(m[5]))
  }
  return undefined
}

/**
 * TS retryDelayMilliseconds: Retry-After seconds or an HTTP date; invalid or past values use the
 * fallback; a delay that doesn't fit before the deadline suppresses the retry (undefined). Times in
 * milliseconds.
 */
export const retryDelay = (retryAfter: string, now: number, deadline: number, fallback: number): number | undefined => {
  let delay = fallback
  if (retryAfter !== "") {
    if (isDigits(retryAfter)) {
      const n = Number(retryAfter)
      if (n > 1e6) return undefined // far beyond any deadline
      delay = n * 1000
    } else if (!(retryAfter.length > 1 && retryAfter[0] === "-" && isDigits(retryAfter.slice(1)))) {
      const at = parseHttpTime(retryAfter)
      if (at !== undefined && at >= now) delay = at - now
    }
  }
  if (delay < 0 || delay >= deadline - now) return undefined
  return delay
}

// --- failures -----------------------------------------------------------------------

/** One failed export (TS ExportFailureReport). */
export interface Report {
  readonly signal: string
  readonly severity: string
  readonly message: string
  readonly summary?: string | undefined
  readonly detail: string
  readonly items: number
  readonly attrs?: Readonly<Record<string, unknown>> | undefined
}

interface Outage {
  readonly signal: string
  readonly summary: string
  readonly since: number
  lastFailure: number
  lastReport: number
  readonly detail: string
  latest: string
  failures: number
  suppressed: number
  suppressedItems: number
}

/**
 * Collapses repeated failures into one event per outage (TS ExportFailureReporter, #358): the
 * first failure is reported in full, repeats are counted and summarized at most once per interval,
 * recovery is reported, and flush reports what is still uncovered. Times in milliseconds.
 */
export class Reporter {
  private readonly outages = new Map<string, Outage>()
  interval = SUMMARY_INTERVAL_MS

  constructor(
    private readonly diag: Diagnostic,
    private readonly now: () => number = Date.now
  ) {}

  /** Whether a channel is in an outage. */
  failing(channel: string): boolean {
    return this.outages.has(channel)
  }

  failure(channel: string, rep: Report): void {
    const now = this.now()
    let o = this.outages.get(channel)
    if (o !== undefined && now - o.lastFailure >= this.interval) {
      if (o.suppressed > 0) this.summarize(o, o.lastFailure)
      this.outages.delete(channel)
      o = undefined
    }
    if (o === undefined) {
      this.outages.set(channel, {
        signal: rep.signal,
        summary: rep.summary === undefined || rep.summary === "" ? "OTLP export still failing." : rep.summary,
        since: now,
        lastFailure: now,
        lastReport: now,
        detail: rep.detail,
        latest: rep.detail,
        failures: 1,
        suppressed: 0,
        suppressedItems: 0
      })
      this.diag(rep.severity, rep.message, { signal: rep.signal, ...rep.attrs, detail: rep.detail })
      return
    }
    o.lastFailure = now
    o.failures++
    o.suppressed++
    o.suppressedItems += rep.items
    o.latest = rep.detail
    if (now - o.lastReport >= this.interval) this.summarize(o, now)
  }

  recovered(channel: string): void {
    const o = this.outages.get(channel)
    if (o === undefined) return
    this.outages.delete(channel)
    this.diag("info", "OTLP export recovered.", this.attributes(o, this.now()))
  }

  flush(): void {
    const now = this.now()
    for (const k of [...this.outages.keys()].sort()) {
      const o = this.outages.get(k)
      if (o !== undefined && o.suppressed > 0) this.summarize(o, now)
    }
  }

  private summarize(o: Outage, now: number): void {
    this.diag("warn", o.summary, this.attributes(o, now))
    o.lastReport = now
    o.suppressed = 0
    o.suppressedItems = 0
  }

  private attributes(o: Outage, now: number): Record<string, unknown> {
    const a: Record<string, unknown> = {
      signal: o.signal,
      failingForMs: Math.trunc(now - o.since),
      failures: o.failures,
      suppressedFailures: o.suppressed,
      detail: o.detail
    }
    if (o.suppressedItems > 0) a["suppressedItems"] = o.suppressedItems
    if (o.latest !== o.detail) a["latestDetail"] = o.latest
    return a
  }
}

// --- sending ------------------------------------------------------------------------

const RETRYABLE = new Set([429, 502, 503, 504])

const TRANSPORT_CODES: Record<string, string> = {
  ConnectionRefused: "ConnectionRefused",
  ECONNREFUSED: "ConnectionRefused",
  ECONNRESET: "ECONNRESET",
  ENOTFOUND: "ENOTFOUND",
  EHOSTUNREACH: "EHOSTUNREACH",
  ENETUNREACH: "EHOSTUNREACH"
}

/** A connection failure named by code, as Bun reports it. */
export const transportFailure = (err: unknown): string => {
  const code =
    typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
      ? TRANSPORT_CODES[err.code]
      : undefined
  return code === undefined ? "collector unreachable" : `collector unreachable (${code})`
}

const MAX_INT64 = 2n ** 63n - 1n
const MIN_INT64 = -(2n ** 63n)

/**
 * strconv.ParseInt(fmt.Sprint(v), 10, 64) with its error ignored: 0 when it isn't an integer, and
 * an out-of-range value clamped to the int64 limits, as ParseInt returns them.
 */
const goInt = (v: unknown): bigint => {
  const s =
    typeof v === "number"
      ? Number.isInteger(v) && Math.abs(v) < 1e6 // fmt prints larger floats in e-notation
        ? String(v)
        : ""
      : typeof v === "string"
        ? v
        : ""
  if (!/^[+-]?\d+$/.test(s)) return 0n
  const n = BigInt(s)
  return n > MAX_INT64 ? MAX_INT64 : n < MIN_INT64 ? MIN_INT64 : n
}

/**
 * A collector response's partial_success: items it rejected count as a failed export (TS ignores
 * the body; the reporter should know about lost telemetry). The collector's message is redacted
 * and bounded like any external text. Undefined when nothing was rejected.
 */
export const partialSuccess = (
  contentType: string,
  body: Uint8Array,
  unit: string,
  count: number
): string | undefined => {
  let rejected = 0n // int64, printed exactly
  let message = ""
  if (contentType.includes("json")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder().decode(body))
    } catch {
      return undefined
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      // json.Unmarshal matches the field name case-insensitively; the last match wins.
      let ps: unknown
      for (const [k, v] of Object.entries(parsed)) if (k.toLowerCase() === "partialsuccess") ps = v
      if (typeof ps === "object" && ps !== null && !Array.isArray(ps)) {
        for (const [k, v] of Object.entries(ps)) {
          if (k.startsWith("rejected")) rejected = goInt(v)
          else if (k === "errorMessage") message = typeof v === "string" ? v : ""
        }
      } else if (ps !== undefined && ps !== null) return undefined
    }
  } else {
    const outer = fields(body)
    if (Result.isFailure(outer)) return undefined
    for (const f of outer.success) {
      if (f.num !== 1 || f.wire !== 2) continue
      const inner = fields(f.bytes)
      if (Result.isFailure(inner)) return undefined
      for (const g of inner.success) {
        if (g.num === 1 && g.wire === 0) rejected = BigInt.asIntN(64, g.value)
        else if (g.num === 2 && g.wire === 2) message = new TextDecoder().decode(g.bytes)
      }
    }
  }
  if (rejected <= 0n) return undefined
  let detail = `collector rejected ${rejected} of ${count} ${unit}`
  if (message !== "") detail += ": " + boundedText(message, 256)
  return detail
}

const MAX_REPLY = 64 << 10

/** No proxy (Go's transport has none; Bun's fetch would take HTTP_PROXY even for loopback) and no redirect. */
const direct = makeFetch(0)

/**
 * Reads at most 64 KiB of a response body. A read that fails (reset, timed out, aborted) keeps
 * what arrived: Go ignores io.ReadAll's error, so the status alone decides the outcome.
 */
const readReply = async (response: Response): Promise<Uint8Array> => {
  if (response.body === null) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  try {
    while (size < MAX_REPLY) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.length
    }
  } catch {
    // keep what was read
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks).subarray(0, MAX_REPLY)
}

/** Statuses Go's client follows when there is a Location, so its CheckRedirect refuses them. */
const REDIRECTS = new Set([301, 302, 303, 307, 308])

/**
 * The request headers: the user's, each set (Go's Header.Set, so names differing only in case
 * replace each other), then Content-Type set over whatever they held.
 */
const requestHeaders = (headers: Readonly<Record<string, string>>): Headers => {
  const h = new Headers()
  for (const [k, v] of Object.entries(headers)) h.set(k, v)
  h.set("content-type", "application/x-protobuf")
  return h
}

type Attempt =
  | { readonly _tag: "Response"; readonly status: number; readonly retryAfter: string; readonly failure?: string }
  | { readonly _tag: "Transport"; readonly error: unknown; readonly timedOut: boolean }

/**
 * Posts one batch: two attempts within a five-second deadline. Succeeds with undefined, or with
 * the failure's detail. Interrupting it (the exporter closing) aborts the request.
 */
export const send = Effect.fn("otlp.send")(function* (
  endpoint: string,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
  unit: string,
  count: number
) {
  const deadline = Date.now() + EXPORT_TIMEOUT_MS
  let failure = "export deadline exceeded"
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (deadline - Date.now() <= 0) return failure
    const result: Attempt = yield* Effect.promise(async (signal): Promise<Attempt> => {
      const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()))
      try {
        const response = await direct(endpoint, {
          method: "POST",
          headers: requestHeaders(headers),
          body,
          redirect: "manual",
          signal: AbortSignal.any([signal, timeout])
        })
        const retryAfter = response.headers.get("retry-after") ?? ""
        // Go's client refuses to follow a redirect, which is a transport error; other 3xx (and
        // a redirect without a Location) come back as a response.
        if (REDIRECTS.has(response.status) && (response.headers.get("location") ?? "") !== "") {
          void response.body?.cancel().catch(() => undefined)
          return { _tag: "Transport", error: undefined, timedOut: false }
        }
        const reply = await readReply(response)
        if (response.status >= 200 && response.status < 300) {
          const rejected = partialSuccess(response.headers.get("content-type") ?? "", reply, unit, count)
          return rejected === undefined
            ? { _tag: "Response", status: response.status, retryAfter }
            : { _tag: "Response", status: response.status, retryAfter, failure: rejected }
        }
        return { _tag: "Response", status: response.status, retryAfter }
      } catch (error) {
        return { _tag: "Transport", error, timedOut: timeout.aborted || Date.now() >= deadline }
      }
    })
    let retryAfter = ""
    if (result._tag === "Response") {
      if (result.status >= 200 && result.status < 300) return result.failure
      retryAfter = result.retryAfter
      failure = `collector responded with HTTP ${result.status}`
      if (attempt === MAX_ATTEMPTS || !RETRYABLE.has(result.status)) return failure
    } else {
      if (result.timedOut) return `request timed out after ${EXPORT_TIMEOUT_MS} ms`
      failure = transportFailure(result.error)
      if (attempt === MAX_ATTEMPTS) return failure
    }
    const now = Date.now()
    const delay = retryDelay(retryAfter, now, deadline, RETRY_BASE_MS * attempt)
    if (delay === undefined) return failure
    yield* Effect.sleep(delay)
  }
  return failure
})
