// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// net/http's discard of a body a handler left unread (server.go, maxPostHandlerReadBytes): a small
// remainder is read and thrown away as the answer's header goes out, and the connection carries the
// next request; a larger one closes it after the answer. Found by the e2e parity gate: Go's client
// reused a connection the Effect gateway had ended after an unload that ignored its `{}` body, and
// the next POST failed with EOF (test/system TestAManagementChangeKeepsARealOverride). And a body
// whose client left: its read fails at once, as a read from Go's closed connection does, so a
// request held on it ends (test/chaos TestSlowBodies counts them).
import { describe, expect, test } from "bun:test"
import { connect } from "node:net"
import { Effect } from "effect"
import {
  BodyGone,
  BodyGuard,
  DEFAULT_LIMITS,
  discardUnread,
  MAX_POST_HANDLER_READ_BYTES
} from "../../../src/gateway/httpx/limits.ts"
import { newGateway } from "../gatewaytest.ts"

interface Exchange {
  readonly first: string
  readonly second: string | undefined
}

/** Sends first, reads its whole answer, then sends a second request on the same connection. */
const twoOnOneConnection = (port: number, first: string): Promise<Exchange> =>
  new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port }, () => sock.write(first))
    sock.setTimeout(20_000, () => sock.destroy(new Error("timed out")))
    let buf = ""
    let answer1: string | undefined
    const done = () => resolve({ first: answer1 ?? buf, second: answer1 === undefined ? undefined : buf || undefined })
    sock.on("data", (c: Buffer) => {
      buf += c.toString("utf8")
      if (answer1 !== undefined) return
      const end = buf.indexOf("\r\n\r\n")
      if (end < 0) return
      const length = Number(/\r\ncontent-length: *(\d+)/i.exec(buf.slice(0, end))?.[1] ?? 0)
      if (buf.length < end + 4 + length) return
      answer1 = buf.slice(0, end + 4 + length)
      buf = buf.slice(end + 4 + length)
      sock.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
    })
    sock.on("close", done)
    sock.on("error", (e) => (answer1 === undefined ? reject(e) : done()))
  })

const withBody = (body: string) =>
  `GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`

describe("a body the handler left unread", () => {
  test("a small one is thrown away and the connection carries the next request", async () => {
    const g = await newGateway({ noModel: true })
    const { first, second } = await twoOnOneConnection(g.listening.port, withBody("hello"))
    expect(first).toStartWith("HTTP/1.1 200")
    expect(first.toLowerCase()).not.toContain("connection: close")
    expect(second).toStartWith("HTTP/1.1 200")
  })

  test("one past the bound closes the connection after the answer", async () => {
    const g = await newGateway({ noModel: true })
    const { first, second } = await twoOnOneConnection(
      g.listening.port,
      withBody("x".repeat(MAX_POST_HANDLER_READ_BYTES + 1024))
    )
    expect(first).toStartWith("HTTP/1.1 200")
    expect(first.toLowerCase()).toContain("connection: close")
    expect(second).toBeUndefined()
  })
})

describe("a body whose connection went", () => {
  test("a read waiting for more fails at once, and so does every read after it", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
    const g = new BodyGuard(stream, DEFAULT_LIMITS)
    g.authenticated()
    controller.enqueue(new TextEncoder().encode("a"))
    expect(await g.read()).toBeDefined()
    const waiting = g.read()
    g.connectionGone()
    await expect(waiting).rejects.toBeInstanceOf(BodyGone)
    await expect(g.read()).rejects.toBeInstanceOf(BodyGone)
    expect(g.done).toBe(false)
  })

  test("a body that had ended is not touched", async () => {
    const g = new BodyGuard(new Blob(["all"]).stream(), DEFAULT_LIMITS)
    expect(await g.read()).toBeDefined()
    expect(await g.read()).toBeUndefined()
    g.connectionGone()
    expect(await g.read()).toBeUndefined()
  })
})

/** A body of size bytes in chunks of 1 KiB, counting what was taken from it; fails after failAt bytes if set. */
const counted = (size: number, failAt?: number) => {
  const piece = new Uint8Array(1024)
  const state = { sent: 0 }
  const stream = new ReadableStream<Uint8Array>(
    {
      pull: (c) => {
        if (failAt !== undefined && state.sent >= failAt) return c.error(new Error("connection reset"))
        if (state.sent >= size) return c.close()
        const n = Math.min(piece.length, size - state.sent)
        state.sent += n
        c.enqueue(piece.subarray(0, n))
      }
    },
    { highWaterMark: 0 }
  )
  return { stream, state }
}

const readBytes = async (g: BodyGuard, n: number) => {
  let got = 0
  while (got < n) got += (await g.read())!.length
}

const run = (g: BodyGuard, contentLength: number | undefined, expectContinue = false) =>
  Effect.runPromise(discardUnread(g, contentLength, expectContinue))

// Go 1.26: net/http keeps its own body (w.reqBody) and Expect reader (w.ecReader) whatever the
// handler set r.Body to, so writeHeader's stock rules hold for the gateway's guarded body.
describe("discardUnread follows net/http's writeHeader", () => {
  const MAX = MAX_POST_HANDLER_READ_BYTES

  test("a touched Content-Length body with the bound or more left closes without reading", async () => {
    const size = MAX + 64 * 1024
    const { stream, state } = counted(size)
    const g = new BodyGuard(stream, DEFAULT_LIMITS)
    await readBytes(g, 32 * 1024)
    expect(await run(g, size)).toEqual({ close: true })
    expect(state.sent).toBe(32 * 1024)
  })

  test("a touched Content-Length body with less than the bound left is read through and kept", async () => {
    const size = MAX + 64 * 1024
    const { stream, state } = counted(size)
    const g = new BodyGuard(stream, DEFAULT_LIMITS)
    await readBytes(g, 128 * 1024)
    expect(await run(g, size)).toEqual({ close: false })
    expect(state.sent).toBe(size)
  })

  test("a chunked body that ends within the bound is read through and kept", async () => {
    const { stream, state } = counted(MAX)
    const g = new BodyGuard(stream, DEFAULT_LIMITS)
    expect(await run(g, undefined)).toEqual({ close: false })
    expect(state.sent).toBe(MAX)
  })

  test("a chunked body past the bound is read one past it, then closed", async () => {
    const { stream, state } = counted(MAX * 2)
    const g = new BodyGuard(stream, DEFAULT_LIMITS)
    expect(await run(g, undefined)).toEqual({ close: true })
    expect(state.sent).toBeGreaterThan(MAX)
    expect(state.sent).toBeLessThan(MAX + 2048)
  })

  test("a read that fails closes", async () => {
    const { stream } = counted(4096, 2048)
    const g = new BodyGuard(stream, DEFAULT_LIMITS)
    expect(await run(g, 4096)).toEqual({ close: true })
  })

  test("Expect: 100-continue with the body not ended closes without reading, sent 100 or not", async () => {
    for (const before of [0, 1024]) {
      const { stream, state } = counted(4096)
      const g = new BodyGuard(stream, DEFAULT_LIMITS)
      await readBytes(g, before)
      expect(await run(g, 4096, true)).toEqual({ close: true })
      expect(state.sent).toBe(before)
    }
  })

  test("Expect: 100-continue whose declared body was all read is kept", async () => {
    const { stream } = counted(4096)
    const g = new BodyGuard(stream, DEFAULT_LIMITS)
    await readBytes(g, 4096)
    expect(await run(g, 4096, true)).toEqual({ close: false })
  })
})

describe("on the wire", () => {
  test("a chunked body within the bound is thrown away and the connection kept", async () => {
    const g = await newGateway({ noModel: true })
    const chunk = "x".repeat(1000)
    const { first, second } = await twoOnOneConnection(
      g.listening.port,
      `GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n${(1000).toString(16)}\r\n${chunk}\r\n0\r\n\r\n`
    )
    expect(first).toStartWith("HTTP/1.1 200")
    expect(first.toLowerCase()).not.toContain("connection: close")
    expect(second).toStartWith("HTTP/1.1 200")
  })

  test("an Expect: 100-continue body never asked for closes the connection after the answer", async () => {
    const g = await newGateway({ noModel: true })
    const { first, second } = await twoOnOneConnection(
      g.listening.port,
      "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\n"
    )
    expect(first).toStartWith("HTTP/1.1 200")
    expect(first.toLowerCase()).toContain("connection: close")
    expect(second).toBeUndefined()
  })
})
