// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How many connections are open at once, in all and from one address. */
import { afterEach, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import * as http from "node:http"
import * as net from "node:net"
import * as N from "../../src/netlimit/netlimit.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
afterEach(undo.run)

class FakeConn implements N.Conn {
  wrote = ""
  private readonly onClose: Array<() => void> = []
  constructor(readonly remoteAddress: string) {}
  end(data: string) {
    this.wrote += data
  }
  destroy() {}
  setTimeout() {}
  on() {}
  once(_event: "close", listener: () => void) {
    this.onClose.push(listener)
  }
  close() {
    for (const listener of this.onClose) listener()
  }
}

/** Connects from these addresses in turn, and says which were let in. */
const connecting = (limiter: N.Limiter, ...addresses: Array<string>) =>
  addresses.map((address) => {
    const conn = new FakeConn(address)
    let admitted = false
    N.handle(limiter, conn, () => (admitted = true))
    expect(conn.wrote.includes("503")).toBe(!admitted)
    return { admitted, conn }
  })

test.each<[string, N.ConnLimits, Array<[string, boolean]>]>([
  [
    "an address by itself",
    { global: 0, perIp: 2 },
    [
      ["192.0.2.1", true],
      ["::ffff:192.0.2.1", true],
      ["192.0.2.1", false],
      ["192.0.2.2", true]
    ]
  ],
  [
    "an IPv6 address by its network",
    { global: 0, perIp: 1 },
    [
      ["2001:db8:1:2::1", true],
      ["2001:db8:1:2::2", false],
      ["2001:db8:1:3::1", true]
    ]
  ],
  [
    "this machine only in all, for a tunnel on it connects for everyone behind it",
    { global: 3, perIp: 1 },
    [
      ["127.0.0.1", true],
      ["::1", true],
      ["::ffff:127.0.0.1", true],
      ["127.0.0.1", false]
    ]
  ]
])("counts %s", (_, limits, expected) => {
  const came = connecting(new N.Limiter(limits), ...expected.map(([address]) => address))
  expect(came.map(({ conn, admitted }) => [conn.remoteAddress, admitted])).toEqual(expected)
})

test("a connection that closes, even twice, frees one place", () => {
  const limiter = new N.Limiter({ global: 2, perIp: 2 })
  const [first] = connecting(limiter, "192.0.2.1", "192.0.2.1")
  first?.conn.close()
  first?.conn.close()
  expect(connecting(limiter, "192.0.2.1", "192.0.2.1").map((c) => c.admitted)).toEqual([true, false])
})

test("refusals are logged at most once a minute, with how many there were", () => {
  const limiter = new N.Limiter({ global: 1, perIp: 0 })
  const start = 1_000_000
  expect([
    limiter.noteRefused("global", start),
    limiter.noteRefused("per-ip", start + 1),
    limiter.noteRefused("global", start + 30_000),
    limiter.noteRefused("global", start + 60_000)
  ]).toEqual([{ global: 1, perIp: 0 }, undefined, undefined, { global: 2, perIp: 1 }])
})

test("over the cap a real client gets a whole answer, no handler runs, and it's logged", async () => {
  let handled = 0
  const server = http.createServer((_, res) => {
    handled++
    res.end("ok")
  })
  const listener = net.createServer()
  undo.add(() => listener.close())
  const logs: Array<Readonly<Record<string, unknown>>> = []
  const logger = Logger.make(({ fiber }) => void logs.push(fiber.getRef(References.CurrentLogAnnotations)))
  await Effect.runPromise(
    N.limitConnections(listener, { global: 1, perIp: 0 }, (socket) => server.emit("connection", socket)).pipe(
      Effect.provide(Logger.layer([logger]))
    )
  )
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve))
  const { port } = listener.address() as net.AddressInfo
  const ask = () => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000), keepalive: false })
  const holder = net.connect(port, "127.0.0.1")
  undo.add(() => holder.destroy())
  await new Promise((resolve) => holder.once("connect", resolve))
  await Bun.sleep(50)

  const refused = await ask()
  expect([refused.status, refused.headers.get("retry-after"), handled]).toEqual([503, "5", 0])
  expect(await refused.json()).toMatchObject({ error: { code: "too_busy" } })
  await Bun.sleep(10)
  expect(logs).toMatchObject([{ event: "gateway.connections-refused", over_global: 1 }])
  holder.destroy()
  await Bun.sleep(50)
  expect([await (await ask()).text(), handled]).toEqual(["ok", 1])
})

test("without caps the listener is left alone", async () => {
  const limited = N.limitConnections(net.createServer(), { global: 0, perIp: 0 }, () => {})
  expect(await Effect.runPromise(limited)).toBeUndefined()
})

test.each([
  [4096, 1 << 20, 4096],
  [4096, 1024, 896],
  [4096, 256, 128],
  [4096, 100, 64],
  [0, 256, 0],
  [4096, 0, 4096]
])("a cap of %d with %d files that may be open is %d", (global, files, want) => {
  expect(N.capForFileLimit(global, files)).toBe(want)
})
