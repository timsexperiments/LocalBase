// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A stand-in OTLP/HTTP collector and just enough protobuf decoding to read what it received. */

type Fields = Map<number, Array<Uint8Array | bigint>>

const parse = (bytes: Uint8Array): Fields => {
  const fields: Fields = new Map()
  let i = 0
  const varint = () => {
    let value = 0n
    for (let shift = 0n; ; shift += 7n) {
      const byte = bytes[i++] ?? 0
      value |= BigInt(byte & 0x7f) << shift
      if (byte < 0x80) return value
    }
  }
  const take = (length: number) => bytes.subarray(i, (i += length))
  while (i < bytes.length) {
    const tag = Number(varint())
    const wire = tag & 7
    const value = wire === 0 ? varint() : wire === 2 ? take(Number(varint())) : take(wire === 1 ? 8 : 4)
    fields.set(tag >> 3, [...(fields.get(tag >> 3) ?? []), value])
  }
  return fields
}

const messages = (f: Fields, n: number) => (f.get(n) ?? []).map((v) => parse(v as Uint8Array))
const text = (f: Fields, n: number) => new TextDecoder().decode((f.get(n)?.[0] as Uint8Array | undefined) ?? undefined)
const hex = (f: Fields, n: number) => Buffer.from((f.get(n)?.[0] as Uint8Array | undefined) ?? []).toString("hex")
const int = (f: Fields, n: number) => Number(f.get(n)?.[0] ?? 0n)
const nanos = (f: Fields, n: number) => Buffer.from(f.get(n)?.[0] as Uint8Array).readBigUInt64LE()

const value = (v: Fields): unknown => {
  if (v.has(1)) return text(v, 1)
  if (v.has(2)) return int(v, 2) === 1
  if (v.has(3)) return int(v, 3)
  if (v.has(4)) return Buffer.from(v.get(4)?.[0] as Uint8Array).readDoubleLE()
  return messages(v, 5).flatMap((a) => messages(a, 1).map(value))
}

const attributes = (f: Fields, n: number): Record<string, unknown> =>
  Object.fromEntries(messages(f, n).map((kv) => [text(kv, 1), value(messages(kv, 2)[0] ?? new Map())]))

const records = (body: Uint8Array) =>
  messages(parse(body), 1).flatMap((resource) => messages(resource, 2).flatMap((scope) => messages(scope, 2)))

export const decodeSpans = (body: Uint8Array) =>
  records(body).map((s) => {
    const status = messages(s, 15)[0] ?? new Map()
    return {
      traceId: hex(s, 1),
      spanId: hex(s, 2),
      parentSpanId: hex(s, 4),
      name: text(s, 5),
      kind: int(s, 6),
      start: nanos(s, 7),
      end: nanos(s, 8),
      attributes: attributes(s, 9),
      events: messages(s, 11).map((e) => ({ name: text(e, 2), attributes: attributes(e, 3) })),
      status: { code: int(status, 3), message: text(status, 2) }
    }
  })

export const decodeLogs = (body: Uint8Array) =>
  records(body).map((r) => ({
    severity: text(r, 3),
    body: value(messages(r, 5)[0] ?? new Map()),
    attributes: attributes(r, 6),
    traceId: hex(r, 9),
    spanId: hex(r, 10)
  }))

/** Answers with `respond` and keeps what arrived; spans are under `/v1/traces`, logs under `/v1/logs`. */
export const collector = (respond: (path: string) => Response | Promise<Response> = () => new Response(null)) => {
  const requests: Array<{ readonly path: string; readonly headers: Headers; readonly body: Uint8Array }> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname
      requests.push({ path, headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) })
      return respond(path)
    }
  })
  const bodies = (path: string) => requests.filter((r) => r.path === path).map((r) => r.body)
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    spans: (path = "/v1/traces") => bodies(path).flatMap(decodeSpans),
    logs: (path = "/v1/logs") => bodies(path).flatMap(decodeLogs),
    /** Everything received, as bytes a secret would be visible in. */
    raw: () => requests.map((r) => Buffer.from(r.body).toString("latin1")).join(""),
    stop: () => server.stop(true)
  }
}
