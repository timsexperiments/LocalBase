// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/otlp: encode.go, decode.go, wire.go, export.go (partialSuccess). The expected bytes were
// written by the Go build's encodeSpans and encodeLogs for the same span and event.
import { expect, test } from "bun:test"
import { Result } from "effect"
import { decodeTraces, OtlpNumber } from "../../src/otlp/decode.ts"
import { anyValue, encodeLogs, encodeSpans, eventTime, identity, logRecord } from "../../src/otlp/encode.ts"
import { parseHttpTime, partialSuccess, transportFailure } from "../../src/otlp/export.ts"
import { Buf, fields } from "../../src/otlp/wire.ts"

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")

const GO_SPANS =
  "0afd020a5e0a1c0a0c736572766963652e6e616d65120c0a0a6c6f63616c2d626173650a200a11736572766963652e6e616d657370616365120b0a096c6f63616c626173650a1a0a0f736572766963652e76657273696f6e12070a05312e322e331000129a020a130a0a6c6f63616c2d626173651205312e322e331282020a100af7651916cd43dd8448eb211c80319c120801020304050607081a03763d31220808070605040302012a06474554202f7830023915cd853dfe9c971741ffc9c471fe9c97174a080a016112030a01784a070a0162120218024a0e0a0163120921000000000000f83f4a070a0164120210014a0e0a0165120921000000000000b0434a100a0166120b18fdffffffffffffffff014a070a016712020a0050005a4c0900c21542fe9c97171209657863657074696f6e1a190a0e657863657074696f6e2e7479706512070a054572726f721a1b0a11657863657074696f6e2e6d65737361676512060a04626f6f6d600070007a081204626f6f6d1802850101030000"

const GO_LOGS =
  "0add040a5e0a1c0a0c736572766963652e6e616d65120c0a0a6c6f63616c2d626173650a200a11736572766963652e6e616d657370616365120b0a096c6f63616c626173650a1a0a0f736572766963652e76657273696f6e12070a05312e322e33100012fa030a130a0a6c6f63616c2d626173651205312e322e3312e20309c014a19a8534e01810111a054552524f522a030a016d321b0a126c6f63616c626173652e6576656e745f696412050a03696431321e0a186c6f63616c626173652e736368656d615f76657273696f6e12021802321c0a0a6576656e742e6e616d65120e0a0c687474702e7265717565737432180a0e6576656e742e63617465676f727912060a046874747032200a136c6f63616c626173652e636f6d706f6e656e7412090a0767617465776179321b0a116c6f63616c626173652e72756e74696d6512060a046f766572321b0a146c6f63616c626173652e726571756573745f696412030a0172321c0a13687474702e726571756573742e6d6574686f6412050a0347455432120a0a687474702e726f75746512040a022f7032200a19687474702e726573706f6e73652e7374617475735f636f6465120318f40332270a1a6c6f63616c626173652e687474702e6475726174696f6e5f6d73120921000000000000f43f32110a0a6572726f722e7479706512030a014532160a0d6572726f722e6d65737361676512050a036d736732110a0a6572726f722e636f646512030a016332080a016b12030a017632070a016e12021803380045010000004a100af7651916cd43dd8448eb211c80319c52080102030405060708590000b49376e2fa18"

test("spans encode as Go encodes them", () => {
  const bytes = encodeSpans(identity("1.2.3"), [
    {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "0102030405060708",
      traceState: "v=1",
      parentSpanId: "0807060504030201",
      name: "GET /x",
      kind: 2,
      start: 1700000000123456789n,
      end: 1700000000999999999n,
      attributes: [
        ["a", "x"],
        ["b", 2],
        ["c", 1.5],
        ["d", true],
        ["e", 2 ** 60],
        ["f", -3],
        ["g", ""]
      ],
      events: [
        {
          time: 1700000000200000000n,
          name: "exception",
          attrs: [
            ["exception.type", "Error"],
            ["exception.message", "boom"]
          ]
        }
      ],
      statusCode: 2,
      statusMessage: "boom",
      sampled: true,
      remoteParent: true
    }
  ])
  expect(hex(bytes)).toBe(GO_SPANS)
  const d = decodeTraces(bytes)
  expect(Result.isSuccess(d)).toBe(true)
  if (Result.isSuccess(d)) {
    const resourceSpans = d.success["resourceSpans"] as Array<Record<string, unknown>>
    const scopeSpans = resourceSpans[0]?.["scopeSpans"] as Array<Record<string, unknown>>
    const span = (scopeSpans[0]?.["spans"] as Array<Record<string, unknown>>)[0]
    expect(span?.["attributes"]).toEqual({
      a: "x",
      b: new OtlpNumber(2, true),
      c: new OtlpNumber(1.5, false),
      d: true,
      e: new OtlpNumber(2 ** 60, false),
      f: new OtlpNumber(-3, true),
      g: ""
    })
    expect(span?.["flags"]).toBe(0x301)
    expect(span?.["startTimeUnixNano"]).toBe(1700000000123456789)
  }
})

test("a stored event encodes as Go's Emit does", () => {
  const event = JSON.parse(
    `{"schemaVersion":2,"id":"id1","timestamp":"2026-10-20T10:00:00.123Z","severity":"error","eventName":"http.request","category":"http","component":"gateway","runtime":"gateway","message":"m","requestId":"r","http":{"method":"GET","path":"/p","status":500,"durationMs":1.25},"error":{"type":"E","message":"msg","code":"c"},"attributes":{"k":"v","n":3,"localbase.runtime":"over"},"trace":{"traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"0102030405060708"}}`
  ) as Record<string, unknown>
  expect(hex(encodeLogs(identity("1.2.3"), [logRecord(event, 1800000000000000000n)]))).toBe(GO_LOGS)
})

test("attribute values", () => {
  expect(hex(anyValue("").finish())).toBe("0a00")
  expect(hex(anyValue(false).finish())).toBe("1000")
  expect(hex(anyValue(2 ** 53).finish())).toBe("1880808080808080 10".replace(" ", ""))
  expect(hex(anyValue(2 ** 53 + 2).finish()).startsWith("21")).toBe(true)
  expect(hex(anyValue(-0).finish())).toBe("1800")
  expect(hex(anyValue(Number.NaN).finish()).startsWith("21")).toBe(true)
  expect(hex(anyValue(5n).finish())).toBe("1805")
  expect(anyValue({ a: 1 }).length).toBe(0)
  expect(anyValue(null).length).toBe(0)
})

test("a log record without a valid trace has no context", () => {
  const r = logRecord({ message: "x", severity: "nope", trace: { traceId: "zz", spanId: "0102030405060708" } }, 1n)
  expect([r.traceId, r.spanId, r.severity, r.severityText, r.time]).toEqual([
    undefined,
    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    0,
    "NOPE",
    11651379494838206464n // the zero time, as Go writes it
  ])
})

test("wire decoding refuses malformed input", () => {
  for (const [b, msg] of [
    [[0x80], "bad tag"],
    [[0x08], "bad varint"],
    [[0x09, 1, 2], "short fixed64"],
    [[0x0d, 1], "short fixed32"],
    [[0x0a, 5, 1], "bad length"],
    [[0x0b], "unsupported wire type"]
  ] as const) {
    const r = fields(new Uint8Array(b))
    expect(Result.isFailure(r) ? r.failure.message : "ok").toBe(msg)
  }
  const ok = fields(new Buf().uint(1, 300).fixed32(2, 7).str(3, "hi").finish())
  expect(Result.isSuccess(ok) ? ok.success.map((f) => [f.num, f.wire, f.value]) : []).toEqual([
    [1, 0, 300n],
    [2, 5, 7n],
    [3, 2, 0n]
  ])
  const unknown = decodeTraces(new Buf().uint(2, 1).finish())
  expect(Result.isSuccess(unknown) ? unknown.success : undefined).toEqual({ unknown_2: true })
})

test("partial success", () => {
  const json = (body: string) => partialSuccess("application/json", new TextEncoder().encode(body), "spans", 3)
  expect(json(`{"partialSuccess":{"rejectedSpans":2}}`)).toBe("collector rejected 2 of 3 spans")
  expect(json(`{"partialSuccess":{"rejectedSpans":"0","errorMessage":"x"}}`)).toBeUndefined()
  expect(json(`{"partialSuccess":{"rejectedLogRecords":2.5}}`)).toBeUndefined()
  expect(json(`{"partialSuccess":{"rejectedSpans":1000000}}`)).toBeUndefined() // fmt prints 1e+06
  expect(json(`{"PartialSuccess":{"rejectedSpans":1}}`)).toBe("collector rejected 1 of 3 spans")
  // ParseInt's error is ignored: an overflowing count reads as MaxInt64 (or MinInt64), and int64
  // counts print exactly.
  expect(json(`{"partialSuccess":{"rejectedSpans":"99999999999999999999"}}`)).toBe(
    "collector rejected 9223372036854775807 of 3 spans"
  )
  expect(json(`{"partialSuccess":{"rejectedSpans":"-99999999999999999999"}}`)).toBeUndefined()
  expect(json(`{"partialSuccess":{"rejectedSpans":"9007199254740993"}}`)).toBe(
    "collector rejected 9007199254740993 of 3 spans"
  )
  const big = new Buf().message(1, new Buf().uint(1, 9007199254740993n)).finish()
  expect(partialSuccess("", big, "spans", 3)).toBe("collector rejected 9007199254740993 of 3 spans")
  expect(json(`not json`)).toBeUndefined()
  expect(json(`{}`)).toBeUndefined()
  expect(partialSuccess("application/x-protobuf", new Uint8Array([0xff]), "spans", 3)).toBeUndefined()
  expect(partialSuccess("", new Uint8Array(0), "spans", 3)).toBeUndefined()
  const long = "x".repeat(300)
  const proto = new Buf().message(1, new Buf().uint(1, 1).str(2, long)).finish()
  expect(partialSuccess("", proto, "log records", 4)).toBe(`collector rejected 1 of 4 log records: ${"x".repeat(255)}…`)
})

test("transport failures are named by code", () => {
  expect(transportFailure({ code: "ConnectionRefused" })).toBe("collector unreachable (ConnectionRefused)")
  expect(transportFailure({ code: "ECONNREFUSED" })).toBe("collector unreachable (ConnectionRefused)")
  expect(transportFailure({ code: "ENETUNREACH" })).toBe("collector unreachable (EHOSTUNREACH)")
  expect(transportFailure({ code: "ENOTFOUND" })).toBe("collector unreachable (ENOTFOUND)")
  expect(transportFailure(new Error("x"))).toBe("collector unreachable")
})

test("HTTP dates", () => {
  const t = Date.UTC(2026, 9, 20, 10, 0, 2)
  expect(parseHttpTime("Tue, 20 Oct 2026 10:00:02 GMT")).toBe(t)
  expect(parseHttpTime("Tuesday, 20-Oct-26 10:00:02 GMT")).toBe(t)
  expect(parseHttpTime("Tue Oct 20 10:00:02 2026")).toBe(t)
  expect(parseHttpTime("Tue Nov  3 10:00:02 2026")).toBe(Date.UTC(2026, 10, 3, 10, 0, 2))
  expect(parseHttpTime("Tue, 31 Feb 2026 10:00:02 GMT")).toBeUndefined()
  expect(parseHttpTime("1.5")).toBeUndefined()
})

// time.Parse(time.RFC3339Nano, …) truncated to the millisecond, as nanos writes it (values Go
// printed): a timestamp Go can't parse is the zero time, which wraps to a non-zero uint64.
test.each([
  ["2026-10-20T10:00:00.123Z", 1792490400123000000n],
  ["2026-10-20T10:00:00.1239Z", 1792490400123000000n],
  ["2026-10-20t10:00:00Z", 11651379494838206464n],
  ["2026-10-20T10:00:00z", 11651379494838206464n],
  ["2026-10-20T24:00:00Z", 11651379494838206464n],
  ["2026-10-20T10:00:00,5Z", 1792490400500000000n],
  ["2026-10-20T1:00:00Z", 1792458000000000000n],
  ["2026-02-29T10:00:00Z", 11651379494838206464n],
  ["2024-02-29T10:00:00Z", 1709200800000000000n],
  ["0000-01-01T00:00:00Z", 11619757094838206464n],
  ["0001-01-01T00:00:00Z", 11651379494838206464n],
  ["9999-12-31T23:59:59.999999999+24:60", 13594537841774828992n],
  ["2026-10-20T10:00:00+05:30", 1792470600000000000n],
  ["2026-10-20T10:00:00-05:30", 1792510200000000000n],
  ["1969-12-31T23:59:59.9995Z", 18446744073708551616n],
  ["1500-06-01T00:00:00Z", 3628020873709551616n],
  ["2300-01-01T00:00:00Z", 10413792000000000000n],
  ["", 11651379494838206464n],
  ["nonsense", 11651379494838206464n],
  ["2026-10-20T10:00:60Z", 11651379494838206464n],
  ["2026-10-20T10:00:00.Z", 11651379494838206464n],
  ["2026-10-20T10:00:00+0530", 11651379494838206464n],
  ["2026-10-20 10:00:00Z", 11651379494838206464n],
  ["1970-01-01T00:00:00Z", 0n],
  ["2026-10-20T10:00:00.1234567890123Z", 1792490400123000000n],
  ["2026-13-01T00:00:00Z", 11651379494838206464n],
  ["2026-10-20T10:00:00+25:00", 11651379494838206464n]
] as const)("event time %p", (timestamp, nanos) => {
  expect(eventTime(timestamp)).toBe(nanos)
  const r = logRecord({ timestamp }, 1n)
  expect(r.time).toBe(nanos)
})
