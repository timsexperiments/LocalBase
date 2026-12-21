// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reading the event log back (internal/obs/read.go): the newest matching events
 * ({@link snapshot}), following new ones across rotations ({@link follow}), and the human line
 * `local-base logs` prints ({@link human}).
 */
import { Duration, Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { openOwnedRegularSync, readOwnedRegular } from "../safefile/safefile.ts"
import { byteLength, CATEGORIES, RUNTIMES } from "./event.ts"
import { eventNameRe, validEvent } from "./schema.ts"
import { ARCHIVES } from "./sink.ts"

/** Which events to select (logs.ts matchesLogFilters). */
export interface Filters {
  /** Read the audit log instead of the main one. */
  readonly audit?: boolean | undefined
  readonly since?: Date | undefined
  readonly level?: string | undefined
  readonly runtime?: string | undefined
  readonly requestId?: string | undefined
}

const MAX_LINE_BYTES = 16 * 1024

/** A decoded event; raw keeps its JSON for output. */
export interface Event {
  readonly timestamp: string
  readonly severity: string
  readonly runtime: string
  readonly requestId: string
  readonly component: string
  readonly message: string
  readonly http?: {
    readonly method: string
    readonly path: string
    readonly status: number
    readonly durationMs: number
  }
  readonly trace?: { readonly traceId: string; readonly spanId: string }
  readonly raw: string
}

const MAX_INT64 = 2n ** 63n - 1n

const s = (v: unknown): string => (typeof v === "string" ? v : "")

/** Whether a JSON number's source text decodes into a Go int: no fraction, no exponent, in range. */
const isGoInt = (source: string): boolean => /^-?(?:0|[1-9]\d*)$/.test(source) && BigInt(source) <= MAX_INT64

/**
 * A line that is a schema-2 event, decoded; undefined for anything else. An http.status or
 * schemaVersion Go can't read into an int (`200.0`, `2e2`) fails the line, as it does there.
 */
export const parseEvent = (line: string): Event | undefined => {
  if (line.length === 0 || byteLength(line) > MAX_LINE_BYTES) return undefined
  // The source text of the numbers Go decodes into an int (http.status, schemaVersion), by holder.
  const statusSource = new WeakMap<object, string>()
  const versionSource = new WeakMap<object, string>()
  let parsed: unknown
  try {
    parsed = JSON.parse(line, function (this: unknown, key, value, context?: { source?: string }) {
      if (typeof this === "object" && this !== null && context?.source !== undefined) {
        if (key === "status") statusSource.set(this, context.source)
        else if (key === "schemaVersion") versionSource.set(this, context.source)
      }
      return value
    })
  } catch {
    return undefined
  }
  if (!validEvent(parsed) || typeof parsed !== "object" || parsed === null) return undefined
  if (!isGoInt(versionSource.get(parsed) ?? "")) return undefined // 2.0 or 2e0 is no int to Go
  const m = parsed as Record<string, unknown> // checked by validEvent
  if (!eventNameRe.test(s(m["eventName"])) || !CATEGORIES.includes(s(m["category"]))) return undefined
  if (s(m["message"]) === "" || !RUNTIMES.includes(s(m["runtime"]))) return undefined
  let http: Event["http"]
  const h = m["http"]
  if (typeof h === "object" && h !== null) {
    if (!isGoInt(statusSource.get(h) ?? "")) return undefined
    const o = h as Record<string, unknown> // checked by validEvent
    http = {
      method: s(o["method"]),
      path: s(o["path"]),
      status: Number(o["status"]),
      durationMs: Number(o["durationMs"])
    }
  }
  let trace: Event["trace"]
  const t = m["trace"]
  if (typeof t === "object" && t !== null) {
    const o = t as Record<string, unknown> // checked by validEvent
    trace = { traceId: s(o["traceId"]), spanId: s(o["spanId"]) }
  }
  return {
    timestamp: s(m["timestamp"]),
    severity: s(m["severity"]),
    runtime: s(m["runtime"]),
    requestId: s(m["requestId"]),
    component: s(m["component"]),
    message: s(m["message"]),
    ...(http === undefined ? {} : { http }),
    ...(trace === undefined ? {} : { trace }),
    raw: line
  }
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

const daysIn = (month: number, year: number): number =>
  month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31

/**
 * time.Parse(time.RFC3339Nano, …) to milliseconds, or undefined. A day the month doesn't have
 * (2024-02-30) fails, as in Go; Date.parse would roll it over into the next month.
 */
const parseRfc3339 = (ts: string): number | undefined => {
  const m = RFC3339.exec(ts)
  if (m === null) return undefined
  const n = (i: number) => Number(m[i])
  const [year, month, day, hour, min, sec] = [n(1), n(2), n(3), n(4), n(5), n(6)]
  if (month < 1 || month > 12 || day < 1 || day > daysIn(month, year) || hour > 23 || min > 59 || sec > 59) {
    return undefined
  }
  const zone = m[8] ?? "Z"
  if (zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return undefined
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${(m[7] ?? "").slice(0, 4)}${m[8]}`)
  return Number.isNaN(ms) ? undefined : ms
}

export const matches = (f: Filters, e: Event): boolean => {
  if (f.since !== undefined) {
    const t = parseRfc3339(e.timestamp)
    if (t === undefined || t < f.since.getTime()) return false
  }
  return (
    (f.level === undefined || f.level === "" || e.severity === f.level) &&
    (f.runtime === undefined || f.runtime === "" || e.runtime === f.runtime) &&
    (f.requestId === undefined || f.requestId === "" || e.requestId === f.requestId)
  )
}

const isRegular = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isFile()
  } catch {
    return false
  }
}

/** A log's files, oldest first: archives 5..1, then the active file. */
export const logPaths = (rootDir: string, name: string): Array<string> => {
  const dir = join(rootDir, "logs")
  const out: Array<string> = []
  for (let i = ARCHIVES; i >= 1; i--) {
    const p = join(dir, `${name}.${i}.jsonl`)
    if (isRegular(p)) out.push(p)
  }
  const active = join(dir, `${name}.jsonl`)
  if (isRegular(active)) out.push(active)
  return out
}

const decoder = new TextDecoder()

/** Up to limit matching events, oldest first, from the newest end of the log. */
export const snapshot = Effect.fn("obs.snapshot")(function* (rootDir: string, f: Filters, limit: number) {
  const files = logPaths(rootDir, f.audit === true ? "audit" : "events")
  const out: Array<Event> = []
  for (let i = files.length - 1; i >= 0 && out.length < limit; i--) {
    const file = files[i]
    if (file === undefined) continue
    const bytes = yield* readOwnedRegular(file).pipe(Effect.option)
    if (bytes._tag === "None") continue
    const lines = decoder.decode(bytes.value).split("\n")
    for (let j = lines.length - 1; j >= 0 && out.length < limit; j--) {
      const e = parseEvent(lines[j] ?? "")
      if (e !== undefined && matches(f, e)) out.push(e)
    }
  }
  return out.reverse()
})

interface FollowState {
  fd: number
  offset: number
  rest: Uint8Array
  visible: boolean
}

const identity = (fd: number): string => {
  const st = fs.fstatSync(fd, { bigint: true })
  return `${st.dev}:${st.ino}`
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

const closeQuietly = (fd: number) => {
  try {
    fs.closeSync(fd)
  } catch {
    // already closed
  }
}

/** One poll: the complete new lines of every file, oldest file first, draining rotated files. */
const poll = (rootDir: string, states: Map<string, FollowState>): Array<string> => {
  for (const st of states.values()) st.visible = false
  const order: Array<string> = []
  for (const p of logPaths(rootDir, "events")) {
    let fd: number
    try {
      fd = openOwnedRegularSync(p, fs.constants.O_RDONLY)
    } catch {
      continue
    }
    let id: string
    try {
      id = identity(fd)
    } catch {
      closeQuietly(fd)
      continue
    }
    const known = states.get(id)
    if (known !== undefined) {
      known.visible = true
      closeQuietly(fd)
    } else {
      states.set(id, { fd, offset: 0, rest: new Uint8Array(0), visible: true })
    }
    order.push(id)
  }
  for (const [id, st] of states) if (!st.visible) order.unshift(id)
  const lines: Array<string> = []
  for (const id of order) {
    const st = states.get(id)
    if (st === undefined) continue
    let size: number
    try {
      size = Number(fs.fstatSync(st.fd).size)
    } catch {
      continue
    }
    if (size < st.offset) {
      st.offset = 0
      st.rest = new Uint8Array(0)
    }
    if (size > st.offset) {
      const buf = new Uint8Array(size - st.offset)
      let n = 0
      try {
        while (n < buf.length) {
          const r = fs.readSync(st.fd, buf, n, buf.length - n, st.offset + n)
          if (r === 0) break
          n += r
        }
      } catch {
        // what was read so far
      }
      st.offset += n
      const data = concat(st.rest, buf.subarray(0, n))
      const last = data.lastIndexOf(0x0a)
      let complete: Uint8Array = new Uint8Array(0)
      if (last >= 0) {
        complete = data.subarray(0, last + 1)
        st.rest = data.slice(last + 1)
      } else {
        st.rest = data
      }
      if (st.rest.length > MAX_LINE_BYTES) st.rest = new Uint8Array(0)
      lines.push(...decoder.decode(complete).split("\n"))
    }
    if (!st.visible) {
      closeQuietly(st.fd)
      states.delete(id)
    }
  }
  return lines
}

/**
 * Emits matching events from every file of the main log and keeps polling for new ones until
 * interrupted, draining rotated files before releasing them. Fails as emit fails.
 */
export const follow = <E, R>(rootDir: string, f: Filters, emit: (e: Event) => Effect.Effect<void, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Map<string, FollowState>()),
    (states) =>
      Effect.forever(
        Effect.gen(function* () {
          for (const line of poll(rootDir, states)) {
            const e = parseEvent(line)
            if (e !== undefined && matches(f, e)) yield* emit(e)
          }
          yield* Effect.sleep(Duration.millis(200))
        })
      ),
    (states) =>
      Effect.sync(() => {
        for (const st of states.values()) closeQuietly(st.fd)
      })
  ).pipe(Effect.withSpan("obs.follow"))

/**
 * fmt's `%.1f`: the exact binary value rounded half to even, written in full (never in exponent
 * form). toFixed rounds a tie up and switches to exponent form at 1e21.
 */
export const goFixed1 = (x: number): string => {
  if (Number.isNaN(x)) return "NaN"
  if (!Number.isFinite(x)) return x > 0 ? "+Inf" : "-Inf"
  const sign = x < 0 || Object.is(x, -0) ? "-" : ""
  const a = Math.abs(x)
  if (a >= 1e21) return sign + BigInt(a).toString() + ".0" // an integer at this size
  // A tie at one decimal is an exact odd number of quarters (x.25, x.75): round to the even tenth.
  const quarters = a * 4 // exact: a power of two
  if (Number.isInteger(quarters) && quarters % 2 === 1) {
    const below = (BigInt(quarters) * 5n) / 2n // floor(a * 10), exactly
    const tenths = below % 2n === 0n ? below : below + 1n
    return `${sign}${tenths / 10n}.${tenths % 10n}`
  }
  return sign + a.toFixed(1)
}

/** An event as logs.ts formatHumanLogEvent prints it. */
export const human = (e: Event): string => {
  const trace = e.trace === undefined ? "" : ` trace=${e.trace.traceId}/${e.trace.spanId}`
  const req =
    e.http === undefined ? "" : ` ${e.http.method} ${e.http.path} ${e.http.status} ${goFixed1(e.http.durationMs)}ms`
  return `${e.timestamp} ${e.severity.toUpperCase()} ${e.component} ${e.message}${trace}${req}`
}
