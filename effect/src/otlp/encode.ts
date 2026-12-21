// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * ExportTraceServiceRequest and ExportLogsServiceRequest bodies, byte for byte what the Go build
 * writes (internal/otlp/encode.go, itself the JS transformer's output): attribute values as the JS
 * transformer encodes them, the resource and scope LocalBase names, the span flags, and log records
 * made from stored events.
 */
import { Buf } from "./wire.ts"
import { idBytes, type RunSpan, type SpanEvent, validIds } from "./trace.ts"

/** An attribute: key and value, in the order it was set. */
export type Attr = readonly [string, unknown]

const TWO_53 = 2 ** 53

/**
 * An attribute value as the JS transformer encodes it: strings, booleans, integral numbers (up to
 * 2^53) as int_value, other numbers as double_value; bigints as int_value. Anything else is an
 * empty AnyValue.
 */
export const anyValue = (v: unknown): Buf => {
  const b = new Buf()
  switch (typeof v) {
    case "string":
      b.tag(1, 2).bytesFieldAlways(v)
      break
    case "boolean":
      b.tag(2, 0).varint(v ? 1 : 0)
      break
    case "bigint":
      b.tag(3, 0).varint(BigInt.asUintN(64, v))
      break
    case "number":
      if (Number.isInteger(v) && Math.abs(v) <= TWO_53) b.tag(3, 0).varint(BigInt(v))
      else b.double(4, v)
      break
  }
  return b
}

/** Repeated KeyValue fields. */
export const encodeKVs = (field: number, attrs: Iterable<Attr>): Buf => {
  const out = new Buf()
  for (const [key, value] of attrs) out.message(field, new Buf().str(1, key).message(2, anyValue(value)))
  return out
}

/** The resource and instrumentation scope every request names. */
export interface Identity {
  readonly resource: Buf
  readonly scope: Buf
}

export const identity = (version: string): Identity => ({
  resource: encodeKVs(1, [
    ["service.name", "local-base"],
    ["service.namespace", "localbase"],
    ["service.version", version]
  ]).uintAlways(2, 0),
  scope: new Buf().str(1, "local-base").str(2, version)
})

const envelope = (id: Identity, records: Buf): Uint8Array => {
  const scoped = new Buf().message(1, id.scope).append(records)
  const resource = new Buf().message(1, id.resource).message(2, scoped)
  return new Buf().message(1, resource).finish()
}

/** Span flags: W3C trace flags plus the has-is-remote bit, and is-remote for a remote parent. */
export const spanFlags = (s: { readonly sampled: boolean; readonly remoteParent: boolean }): number =>
  0x100 | (s.sampled ? 1 : 0) | (s.remoteParent ? 0x200 : 0)

/** What an exported span carries. */
export interface SpanData {
  readonly traceId: string
  readonly spanId: string
  readonly traceState: string
  /** The parent's span id, when it has a valid parent. */
  readonly parentSpanId: string | undefined
  readonly name: string
  readonly kind: number
  /** Unix nanoseconds. */
  readonly start: bigint
  readonly end: bigint
  readonly attributes: Iterable<Attr>
  readonly events: ReadonlyArray<SpanEvent>
  readonly statusCode: number
  readonly statusMessage: string
  readonly sampled: boolean
  readonly remoteParent: boolean
}

/** A span's export data. */
export const spanData = (s: RunSpan): SpanData => {
  const parent = s.parent._tag === "Some" ? s.parent.value : undefined
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    traceState: s.traceState,
    parentSpanId: parent !== undefined && validIds(parent.traceId, parent.spanId) ? parent.spanId : undefined,
    name: s.name,
    kind: s.kindNumber,
    start: s.status.startTime,
    end: s.status._tag === "Ended" ? s.status.endTime : 0n,
    attributes: s.attributes,
    events: s.events,
    statusCode: s.statusCode,
    statusMessage: s.statusMessage,
    sampled: s.sampled,
    remoteParent: s.remoteParent
  }
}

/** An ExportTraceServiceRequest. */
export const encodeSpans = (id: Identity, spans: ReadonlyArray<SpanData>): Uint8Array => {
  const records = new Buf()
  for (const s of spans) {
    const m = new Buf().bytesField(1, idBytes(s.traceId, 16)).bytesField(2, idBytes(s.spanId, 8)).str(3, s.traceState)
    if (s.parentSpanId !== undefined) m.bytesField(4, idBytes(s.parentSpanId, 8))
    m.str(5, s.name).uint(6, s.kind).fixed64(7, s.start).fixed64(8, s.end)
    m.append(encodeKVs(9, s.attributes)).uintAlways(10, 0)
    for (const e of s.events) {
      m.message(11, new Buf().fixed64(1, e.time).str(2, e.name).append(encodeKVs(3, e.attrs)))
    }
    m.uintAlways(12, 0).uintAlways(14, 0)
    m.message(15, new Buf().str(2, s.statusMessage).uintAlways(3, s.statusCode))
    m.fixed32(16, spanFlags(s))
    records.message(2, m)
  }
  return envelope(id, records)
}

// --- logs -------------------------------------------------------------------------

/** One exported log record. */
export interface LogRecordData {
  /** Unix nanoseconds as Go's nanos writes them (see {@link eventTime}). */
  readonly time: bigint
  readonly observed: bigint
  readonly severity: number
  readonly severityText: string
  readonly body: string
  readonly attrs: ReadonlyArray<Attr>
  readonly traceId: Uint8Array | undefined
  readonly spanId: Uint8Array | undefined
}

const SEVERITY_NUMBERS: Record<string, number> = { debug: 5, info: 9, warn: 13, error: 17 }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const str = (o: Record<string, unknown>, k: string): string => {
  const v = o[k]
  return typeof v === "string" ? v : ""
}

const upper = (s: string) => s.replace(/[a-z]/g, (c) => c.toUpperCase())

// What Go's time.Parse(time.RFC3339Nano, …) accepts: a one- or two-digit hour, '.' or ',' before
// any number of fraction digits, "Z" or an offset up to ±24:60.
const RFC3339_NANO = /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/

const isLeap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
const daysIn = (m: number, y: number) => (m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31)

/** Days since 1970-01-01 of a proleptic Gregorian date (any year Go's parser reads). */
const daysFromCivil = (y0: number, m: number, d: number): number => {
  const y = m <= 2 ? y0 - 1 : y0
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}

/** uint64(time.Time{}.UnixNano()): the zero time (year 1) wraps past int64. */
export const ZERO_TIME_NANOS = BigInt.asUintN(64, -62135596800n * 1_000_000_000n)

/**
 * Go's nanos(t) of time.Parse(time.RFC3339Nano, s) truncated to the millisecond: Unix nanoseconds
 * as uint64 (wrapping, as UnixNano does outside 1678–2262). A timestamp that doesn't parse is the
 * zero time, whose value is not 0.
 */
export const eventTime = (s: string): bigint => {
  const m = RFC3339_NANO.exec(s)
  if (m === null) return ZERO_TIME_NANOS
  const [year, month, day, hour, min, sec] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number
  ]
  if (month < 1 || month > 12 || day < 1 || day > daysIn(month, year) || hour > 23 || min > 59 || sec > 59)
    return ZERO_TIME_NANOS
  let offset = 0
  if (m[8] !== undefined) {
    const oh = Number(m[9])
    const om = Number(m[10])
    if (oh > 24 || om > 60) return ZERO_TIME_NANOS
    offset = (m[8] === "-" ? -1 : 1) * (oh * 60 + om) * 60
  }
  const ms = Number((m[7] ?? "").slice(0, 3).padEnd(3, "0"))
  const unix = BigInt(daysFromCivil(year, month, day) * 86400 + hour * 3600 + min * 60 + sec - offset)
  return BigInt.asUintN(64, unix * 1_000_000_000n + BigInt(ms) * 1_000_000n)
}

const hexId = (s: string, size: number): Uint8Array | undefined =>
  s.length === size * 2 && /^[0-9a-fA-F]+$/.test(s) ? Uint8Array.from(Buffer.from(s, "hex")) : undefined

const setAttr = (attrs: Array<Attr>, k: string, v: unknown) => {
  const i = attrs.findIndex((a) => a[0] === k)
  if (i >= 0) attrs[i] = [k, v]
  else attrs.push([k, v])
}

/**
 * The log record for a stored event (TS ActiveOtelRuntime.emit): the message is the body, the
 * event's fields and attributes become attributes, and its trace correlation becomes the record's
 * context.
 */
export const logRecord = (event: Record<string, unknown>, observed: bigint): LogRecordData => {
  const sev = str(event, "severity")
  const attrs: Array<Attr> = [
    ["localbase.event_id", str(event, "id")],
    ["localbase.schema_version", event["schemaVersion"]],
    ["event.name", str(event, "eventName")],
    ["event.category", str(event, "category")],
    ["localbase.component", str(event, "component")],
    ["localbase.runtime", str(event, "runtime")]
  ]
  const requestId = str(event, "requestId")
  if (requestId !== "") attrs.push(["localbase.request_id", requestId])
  const http = event["http"]
  if (isObject(http)) {
    attrs.push(
      ["http.request.method", http["method"]],
      ["http.route", http["path"]],
      ["http.response.status_code", http["status"]],
      ["localbase.http.duration_ms", http["durationMs"]]
    )
  }
  const error = event["error"]
  if (isObject(error)) {
    attrs.push(["error.type", error["type"]], ["error.message", error["message"]])
    const code = str(error, "code")
    if (code !== "") attrs.push(["error.code", code])
  }
  const attributes = event["attributes"]
  if (isObject(attributes)) for (const [k, v] of Object.entries(attributes)) setAttr(attrs, k, v)
  const trace = event["trace"]
  return {
    time: eventTime(str(event, "timestamp")),
    observed,
    severity: SEVERITY_NUMBERS[sev] ?? 0,
    severityText: upper(sev),
    body: str(event, "message"),
    attrs,
    traceId: isObject(trace) ? hexId(str(trace, "traceId"), 16) : undefined,
    spanId: isObject(trace) ? hexId(str(trace, "spanId"), 8) : undefined
  }
}

/** An ExportLogsServiceRequest. */
export const encodeLogs = (id: Identity, records: ReadonlyArray<LogRecordData>): Uint8Array => {
  const out = new Buf()
  for (const r of records) {
    const m = new Buf().fixed64(1, r.time).uint(2, r.severity).str(3, r.severityText)
    m.message(5, anyValue(r.body))
    m.append(encodeKVs(6, r.attrs)).uintAlways(7, 0)
    if (r.traceId !== undefined && r.spanId !== undefined) {
      m.fixed32(8, 1).bytesField(9, r.traceId).bytesField(10, r.spanId)
    }
    m.fixed64(11, r.observed)
    out.message(2, m)
  }
  return envelope(id, out)
}
