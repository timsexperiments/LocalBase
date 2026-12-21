// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/netlimit/connlimit_test.go
import { expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import * as http from "node:http"
import * as net from "node:net"
import * as N from "../../src/netlimit/netlimit.ts"

class FakeConn implements N.Conn {
  wrote = ""
  closed = false
  private onClose: Array<() => void> = []
  constructor(readonly remoteAddress: string) {}
  end(data: string) {
    this.wrote += data
    this.closed = true
  }
  destroy() {
    this.closed = true
  }
  setTimeout() {}
  on() {}
  once(_event: "close", listener: () => void) {
    this.onClose.push(listener)
  }
  /** The accepted side closing it. */
  close() {
    for (const f of this.onClose) f()
  }
}

const conn = (ip: string) => new FakeConn(ip)

/** Hands every connection to the limiter: what was admitted, and how many were refused. */
const acceptAll = (limits: N.ConnLimits, ...conns: Array<FakeConn>) => {
  const limiter = new N.Limiter(limits)
  const admitted: Array<FakeConn> = []
  for (const c of conns) N.handle(limiter, c, (a) => admitted.push(a))
  return { admitted, refused: conns.filter((c) => c.closed).length, limiter }
}

test("per-IP cap", () => {
  const [a1, a2, a3, b1] = [conn("192.0.2.1"), conn("192.0.2.1"), conn("192.0.2.1"), conn("192.0.2.2")]
  const { admitted, refused } = acceptAll({ global: 0, perIp: 2 }, a1, a2, a3, b1)
  expect(admitted).toHaveLength(3)
  expect(refused).toBe(1)
  expect(a3.closed).toBe(true)
  expect(a3.wrote).toContain("503")
})

// A tunnel on this machine connects from loopback for everyone behind it, so only the global cap applies there.
test("loopback is not capped per address", () => {
  const five = acceptAll({ global: 0, perIp: 1 }, ...["127.0.0.1", "127.0.0.1", "127.0.0.1", "::1", "::1"].map(conn))
  expect([five.admitted.length, five.refused]).toEqual([5, 0])
  const capped = acceptAll({ global: 2, perIp: 1 }, ...["127.0.0.1", "127.0.0.1", "::ffff:127.0.0.1"].map(conn))
  expect([capped.admitted.length, capped.refused]).toEqual([2, 1])
})

test("IPv6 counts by network", () => {
  const [a, b, c] = [conn("2001:db8:1:2::1"), conn("2001:db8:1:2::2"), conn("2001:db8:1:3::1")]
  const { admitted } = acceptAll({ global: 0, perIp: 1 }, a, b, c)
  expect(admitted).toHaveLength(2)
  expect(b.closed).toBe(true)
})

test("connection keys", () => {
  expect(N.connKey("192.0.2.1")).toBe("192.0.2.1")
  expect(N.connKey("::ffff:192.0.2.1")).toBe("192.0.2.1")
  expect(N.connKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::")
  expect(N.connKey("127.0.0.1")).toBe("")
  expect(N.connKey("::1")).toBe("")
  expect(N.connKey(undefined)).toBe("")
})

test("closing a connection frees its slot, once", () => {
  const limiter = new N.Limiter({ global: 1, perIp: 1 })
  const admitted: Array<FakeConn> = []
  const accept = (c: FakeConn) => admitted.push(c)
  const first = conn("192.0.2.1")
  N.handle(limiter, first, accept)
  first.close()
  first.close() // twice frees one slot
  const again = conn("192.0.2.1")
  const third = conn("192.0.2.1")
  N.handle(limiter, again, accept)
  expect(again.closed).toBe(false)
  N.handle(limiter, third, accept)
  expect(third.closed).toBe(true)
  expect(limiter.total).toBe(1)
  expect(limiter.perIp.get("192.0.2.1")).toBe(1)
})

test("refusals are logged at most once a minute", () => {
  const limiter = new N.Limiter({ global: 1, perIp: 0 })
  expect(limiter.noteRefused("global", 1_000_000)).toEqual({ global: 1, perIp: 0 })
  expect(limiter.noteRefused("per-ip", 1_000_001)).toBeUndefined()
  expect(limiter.noteRefused("global", 1_030_000)).toBeUndefined()
  expect(limiter.noteRefused("global", 1_060_000)).toEqual({ global: 2, perIp: 1 })
})

test("with no caps the listener is left alone", async () => {
  const listener = net.createServer()
  const got = await Effect.runPromise(N.limitConnections(listener, { global: 0, perIp: 0 }, () => {}))
  expect(got).toBeUndefined()
})

// The refusal is a complete HTTP response, on a real connection, and no handler runs for it.
test("the answer over a cap is a response", async () => {
  let handled = 0
  const server = http.createServer((_req, res) => {
    handled++
    res.end("ok")
  })
  const listener = net.createServer()
  const logs: Array<string> = []
  const logger = Logger.make(({ message, fiber }) => {
    logs.push(`${JSON.stringify(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`)
  })
  await Effect.runPromise(
    N.limitConnections(listener, { global: 1, perIp: 0 }, (s) => server.emit("connection", s)).pipe(
      Effect.provide(Logger.layer([logger]))
    )
  )
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve))
  const { port } = listener.address() as net.AddressInfo
  const first = net.connect(port, "127.0.0.1")
  await new Promise((resolve) => first.once("connect", resolve))
  await Bun.sleep(50) // accepted
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) })
    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).toBe("5")
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("too_busy")
    expect(handled).toBe(0)
    await Bun.sleep(10)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("gateway.connections-refused")
    expect(logs[0]).toContain(`"over_global":1`)
    // The slot is free again once the first connection closes, and what is admitted is served.
    first.destroy()
    await Bun.sleep(50)
    const served = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000), keepalive: false })
    expect([served.status, await served.text(), handled]).toEqual([200, "ok", 1])
  } finally {
    first.destroy()
    listener.close()
    server.close()
  }
})

test.each([
  [4096, 1 << 20, 4096],
  [4096, 1024, 896],
  [4096, 256, 128],
  [4096, 100, 64],
  [0, 256, 0],
  [4096, 0, 4096]
])("capForFileLimit(%p, %p) is %p", (global, files, want) => {
  expect(N.capForFileLimit(global, files)).toBe(want)
})

test("default limits", () => {
  expect(N.DefaultConnLimits).toEqual({ global: 4096, perIp: 256 })
})
