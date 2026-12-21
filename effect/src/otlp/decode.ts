// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Decoding export requests into plain values, for tests and stand-in collectors
 * (internal/otlp/decode.go): objects keyed by the proto JSON field names, attributes as a
 * key → value object, ids as hex, kinds and status codes as numbers.
 */
import { Result } from "effect"
import { fields, type WireError } from "./wire.ts"

type Kind = "str" | "bytes" | "uint" | "int" | "fixed64" | "fixed32" | "double" | "bool" | `msg:${string}`

interface FieldSpec {
  readonly name: string
  readonly kind: Kind
  readonly rep: boolean
}

const f = (name: string, kind: Kind, rep = false): FieldSpec => ({ name, kind, rep })

const kv = { 1: f("key", "str"), 2: f("value", "msg:any") }

const SCHEMAS: Record<string, Record<number, FieldSpec>> = {
  traces: { 1: f("resourceSpans", "msg:resourceSpans", true) },
  logs: { 1: f("resourceLogs", "msg:resourceLogs", true) },
  resource: { 1: f("attributes", "msg:kv", true), 2: f("droppedAttributesCount", "uint") },
  scope: {
    1: f("name", "str"),
    2: f("version", "str"),
    3: f("attributes", "msg:kv", true),
    4: f("droppedAttributesCount", "uint")
  },
  resourceSpans: {
    1: f("resource", "msg:resource"),
    2: f("scopeSpans", "msg:scopeSpans", true),
    3: f("schemaUrl", "str")
  },
  scopeSpans: { 1: f("scope", "msg:scope"), 2: f("spans", "msg:span", true), 3: f("schemaUrl", "str") },
  span: {
    1: f("traceId", "bytes"),
    2: f("spanId", "bytes"),
    3: f("traceState", "str"),
    4: f("parentSpanId", "bytes"),
    5: f("name", "str"),
    6: f("kind", "uint"),
    7: f("startTimeUnixNano", "fixed64"),
    8: f("endTimeUnixNano", "fixed64"),
    9: f("attributes", "msg:kv", true),
    10: f("droppedAttributesCount", "uint"),
    11: f("events", "msg:event", true),
    12: f("droppedEventsCount", "uint"),
    13: f("links", "msg:link", true),
    14: f("droppedLinksCount", "uint"),
    15: f("status", "msg:status"),
    16: f("flags", "fixed32")
  },
  event: {
    1: f("timeUnixNano", "fixed64"),
    2: f("name", "str"),
    3: f("attributes", "msg:kv", true),
    4: f("droppedAttributesCount", "uint")
  },
  link: { 1: f("traceId", "bytes"), 2: f("spanId", "bytes"), 4: f("attributes", "msg:kv", true) },
  status: { 2: f("message", "str"), 3: f("code", "uint") },
  resourceLogs: {
    1: f("resource", "msg:resource"),
    2: f("scopeLogs", "msg:scopeLogs", true),
    3: f("schemaUrl", "str")
  },
  scopeLogs: { 1: f("scope", "msg:scope"), 2: f("logRecords", "msg:logRecord", true), 3: f("schemaUrl", "str") },
  logRecord: {
    1: f("timeUnixNano", "fixed64"),
    11: f("observedTimeUnixNano", "fixed64"),
    2: f("severityNumber", "uint"),
    3: f("severityText", "str"),
    5: f("body", "msg:any"),
    6: f("attributes", "msg:kv", true),
    7: f("droppedAttributesCount", "uint"),
    8: f("flags", "fixed32"),
    9: f("traceId", "bytes"),
    10: f("spanId", "bytes"),
    12: f("eventName", "str")
  },
  kv,
  array: { 1: f("values", "msg:any", true) },
  kvlist: { 1: f("values", "msg:kv", true) },
  any: {
    1: f("stringValue", "str"),
    2: f("boolValue", "bool"),
    3: f("intValue", "int"),
    4: f("doubleValue", "double"),
    5: f("arrayValue", "msg:array"),
    6: f("kvlistValue", "msg:kvlist"),
    7: f("bytesValue", "bytes")
  }
}

/** A decoded message: field name → value (a list for a repeated field). */
export type Decoded = Record<string, unknown>

/** An attribute number, with whether it was written as an int or a double (Go's otlp.Number). */
export class OtlpNumber {
  constructor(
    readonly value: number,
    readonly int: boolean
  ) {}
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex")
const textDecoder = new TextDecoder()

const isObject = (v: unknown): v is Decoded => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * An AnyValue's value: a string, boolean, {@link OtlpNumber}, array, or (for a kvlist) a key → value
 * object.
 */
export const plain = (v: unknown): unknown => {
  if (!isObject(v)) return undefined
  for (const [k, x] of Object.entries(v)) {
    switch (k) {
      case "intValue":
        return new OtlpNumber(Number(x), true)
      case "doubleValue":
        return new OtlpNumber(Number(x), false)
      case "arrayValue": {
        const values = isObject(x) && Array.isArray(x["values"]) ? x["values"] : []
        return values.map(plain)
      }
      case "kvlistValue":
        return isObject(x) ? x["attributes"] : undefined
      default:
        return x
    }
  }
  return undefined
}

const decode = (b: Uint8Array, name: string): Result.Result<Decoded, WireError> => {
  const parsed = fields(b)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const schema = SCHEMAS[name] ?? {}
  const out: Decoded = {}
  for (const field of parsed.success) {
    const d = schema[field.num]
    if (d === undefined) {
      const c = 48 + field.num
      out["unknown_" + (c <= 0x10ffff && (c < 0xd800 || c > 0xdfff) ? String.fromCodePoint(c) : "�")] = true
      continue
    }
    let v: unknown
    if (d.kind.startsWith("msg:")) {
      const m = decode(field.bytes, d.kind.slice(4))
      if (Result.isFailure(m)) return Result.fail(m.failure)
      v = m.success
    } else if (d.kind === "str") v = textDecoder.decode(field.bytes)
    else if (d.kind === "bytes") v = hex(field.bytes)
    else if (d.kind === "double") {
      const view = new DataView(new ArrayBuffer(8))
      view.setBigUint64(0, field.value, true)
      v = view.getFloat64(0, true)
    } else if (d.kind === "bool") v = field.value !== 0n
    else if (d.kind === "int") v = Number(BigInt.asIntN(64, field.value))
    else v = Number(field.value)
    if (d.rep) {
      const list = out[d.name]
      if (Array.isArray(list)) list.push(v)
      else out[d.name] = [v]
    } else out[d.name] = v
  }
  // Attributes as a key → plain value object; a kvlist's values likewise.
  for (const key of ["attributes", ...(name === "kvlist" ? ["values"] : [])]) {
    const list = out[key]
    if (!Array.isArray(list)) continue
    const attrs: Decoded = {}
    for (const e of list) {
      if (isObject(e) && typeof e["key"] === "string") attrs[e["key"]] = plain(e["value"])
    }
    out[key === "values" ? "attributes" : key] = attrs
    if (key === "values") delete out["values"]
  }
  return Result.succeed(out)
}

/** Decodes an ExportTraceServiceRequest. */
export const decodeTraces = (b: Uint8Array) => decode(b, "traces")

/** Decodes an ExportLogsServiceRequest. */
export const decodeLogs = (b: Uint8Array) => decode(b, "logs")
