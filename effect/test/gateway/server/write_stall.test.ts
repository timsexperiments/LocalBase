// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * write_stall_test.go: a client that stops reading lets go of what its request holds and is counted
 * as cancelled; a quiet stream and a slow reader are not stalled.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { connect, type Socket } from "node:net"
import { DEFAULT_KEY_SCOPES, type Principal } from "../../../src/auth/auth.ts"
import { bufferConn } from "../../../src/gateway/conn.ts"
import type { Limits } from "../../../src/gateway/httpx/limits.ts"
import { Recorder } from "../../../src/gateway/httpx/recorder.ts"
import { createAPIKey } from "../../../src/store/keys.ts"
import { CHAT_MODEL, chatBody, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"

const HOUR = 3_600_000

const gateway = async (limits: Partial<Limits>) => {
  const g = await newGateway({ fake: true, countUsage: true, limits })
  const k = await Effect.runPromise(createAPIKey(g.store.sql, "k", DEFAULT_KEY_SCOPES))
  return { g, id: k.key.id, key: k.raw }
}

const rawChat = (g: Gateway, key: string, stream: boolean, content: string) => {
  const body = JSON.stringify({ model: CHAT_MODEL, stream, messages: [{ role: "user", content }] })
  return `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${g.listening.port}\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

/** A connection that sends request and then never reads. */
const sendAndStopReading = (g: Gateway, request: string): Promise<Socket> =>
  new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port: g.listening.port }, () => {
      sock.pause()
      sock.write(request)
      resolve(sock)
    })
    sock.on("error", () => {})
  })

const totals = (g: Gateway, principal: string) => {
  const now = Date.now()
  return Effect.runPromise(
    g.usage!.report({ from: new Date(now - HOUR), to: new Date(now + 2 * HOUR), principal })
  ).then((r) => r.totals)
}

const cases = [
  ["streaming", true, "fake:burst 500000"],
  ["plain", false, "fake:reply " + "x".repeat(20 << 20)]
] as const

// A client that stops reading lets go of what its request holds, and someone else can chat.
describe("a client that stops reading lets go", () => {
  test.each(cases)(
    "%s",
    async (_name, stream, content) => {
      const { g, key } = await gateway({ writeStall: 300 })
      const sock = await sendAndStopReading(g, rawChat(g, key, stream, content))
      // The slot is taken, and then given back with the client still connected and not reading.
      expect(await waitFor(60_000, () => g.llm.snapshot().active !== 0 || g.llm.snapshot().waiting !== 0)).toBe(true)
      expect(await waitFor(60_000, () => g.llm.snapshot().active === 0)).toBe(true)
      // It's on record as a client that went away, not as an answer that arrived.
      expect(await waitFor(60_000, () => g.logs.events("http.request").some((e) => e.ann["http.status"] === 499))).toBe(
        true
      )
      const res = await g.fetch("/v1/chat/completions", {
        method: "POST",
        token: key,
        headers: { "Content-Type": "application/json" },
        body: chatBody("hi")
      })
      await res.text()
      expect(res.status).toBe(200)
      sock.destroy()
    },
    90_000
  )
})

// Through the gateway and into usage: a client that stopped reading isn't a success and isn't an
// error, and what it asked for still counts, since the work was done.
describe("an answer cut short counts as cancelled", () => {
  test.each(cases)(
    "%s",
    async (_name, stream, content) => {
      const { g, id, key } = await gateway({ writeStall: 300 })
      const sock = await sendAndStopReading(g, rawChat(g, key, stream, content))
      let got = await totals(g, id)
      expect(
        await waitFor(60_000, async () => {
          got = await totals(g, id)
          return got.requests >= 1
        })
      ).toBe(true)
      expect([got.requests, got.cancelled, got.failed, got.refused, got.errorRate]).toEqual([1, 1, 0, 0, 0])
      if (!stream) expect([got.inputTokens, got.outputTokens]).toEqual([3, 5])
      sock.destroy()
    },
    90_000
  )
})

// Silence isn't a stall: the deadline is for something being sent, so a model that takes its time
// can take longer than the limit between words and over the whole answer.
test("a quiet stream is not a stalled one", async () => {
  const { g, key } = await gateway({ writeStall: 1000 })
  const start = Date.now()
  const res = await g.fetch("/v1/chat/completions", {
    method: "POST",
    token: key,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: CHAT_MODEL, stream: true, messages: [{ role: "user", content: "fake:slow 40" }] })
  })
  const out = await res.text()
  expect(out).toContain("[DONE]")
  expect(Date.now() - start).toBeGreaterThanOrEqual(1500)
}, 30_000)

// Slow isn't stalled either: a client that keeps reading gets all of an answer that takes longer
// than the limit.
test("a slow reader gets everything", async () => {
  const { g, key } = await gateway({ writeStall: 4000 })
  const size = 20 << 20
  const start = Date.now()
  let got = 0
  let ended = false
  const sock = connect({ host: "127.0.0.1", port: g.listening.port }, () =>
    sock.write(rawChat(g, key, false, "fake:reply " + "x".repeat(size)))
  )
  sock.on("error", () => {})
  sock.on("end", () => (ended = true))
  sock.on("close", () => (ended = true))
  // About 1 MiB every 300 ms.
  sock.on("data", (c: Buffer) => {
    got += c.length
    if (got % (1 << 20) < c.length) {
      sock.pause()
      setTimeout(() => sock.resume(), 300)
    }
  })
  expect(await waitFor(60_000, () => got >= size || ended)).toBe(true)
  expect(got).toBeGreaterThanOrEqual(size)
  expect(Date.now() - start).toBeGreaterThanOrEqual(4000)
  sock.destroy()
}, 90_000)

// The video start's answer is not what counts: the job counts once, when it ends. Anything else cut
// short does count, on the same route too.
test("a video start that fails to send counts nothing", async () => {
  const { g, id } = await gateway({})
  const who: Principal = { kind: "api-key", id, name: "", permissions: DEFAULT_KEY_SCOPES }
  const send = async (label: string, sent: number) => {
    const rec = new Recorder(bufferConn(0).conn)
    rec.status = sent
    rec.sendFailed = true
    rec.auth = who
    await Effect.runPromise(g.server.recordUsage(rec, label, rec.finalStatus(), 1))
    await Effect.runPromise(g.usage!.flush())
  }
  await send("/v1/videos", 202)
  expect((await totals(g, id)).requests).toBe(0)
  await send("/v1/videos", 200)
  await send("/v1/chat/completions", 200)
  const t = await totals(g, id)
  expect([t.requests, t.cancelled]).toEqual([2, 2])
})

/** Reads one HTTP/1.1 answer (head and a Content-Length or empty body) from what a socket received. */
const answers = (text: string): Array<{ readonly status: number; readonly head: string }> => {
  const out: Array<{ status: number; head: string }> = []
  let rest = text
  for (;;) {
    const split = rest.indexOf("\r\n\r\n")
    if (split < 0) return out
    const head = rest.slice(0, split)
    const status = Number(head.slice(0, head.indexOf("\r\n") < 0 ? undefined : head.indexOf("\r\n")).split(" ")[1])
    const length = /\r\ncontent-length: *(\d+)/i.exec(head)
    const n = length === null ? 0 : Number(length[1])
    if (rest.length < split + 4 + n) return out
    out.push({ status, head })
    rest = rest.slice(split + 4 + n)
  }
}

// What one answer's write deadline set doesn't reach the next request on the connection, or what
// the server writes on its own (the 100 Continue).
test("an earlier deadline does not reach the next request", async () => {
  const stall = 200
  const { g } = await gateway({ writeStall: stall })
  g.server.mux.handle(
    "/test-only-reads",
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      yield* Effect.ignore(req.text)
      return HttpServerResponse.empty({ status: 204 })
    })
  )
  const host = `127.0.0.1:${g.listening.port}`
  let text = ""
  const sock = await new Promise<Socket>((resolve) => {
    const s = connect({ host: "127.0.0.1", port: g.listening.port }, () => resolve(s))
    s.on("data", (c: Buffer) => (text += c.toString("latin1")))
    s.on("error", () => {})
  })
  try {
    sock.write(`GET /health HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
    expect(await waitFor(5000, () => answers(text).length === 1)).toBe(true)
    await new Promise((r) => setTimeout(r, 3 * stall))
    const before = text.length
    sock.write(`POST /test-only-reads HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n`)
    expect(await waitFor(30_000, () => text.slice(before).includes("\r\n\r\n"))).toBe(true)
    expect(text.slice(before).startsWith("HTTP/1.1 100")).toBe(true)
    const interim = text.length
    sock.write("ok")
    expect(await waitFor(30_000, () => answers(text.slice(interim)).length === 1)).toBe(true)
    expect(answers(text.slice(interim))[0]?.status).toBe(204)
  } finally {
    sock.destroy()
  }
})

// Something written long before a handler returns still leaves when it does.
test("what is buffered leaves at the end", async () => {
  const stall = 200
  const { g } = await gateway({ writeStall: stall })
  g.server.mux.handle(
    "/test-only-late",
    Effect.succeed(
      HttpServerResponse.stream(
        Stream.concat(
          Stream.make(new TextEncoder().encode("written early")),
          Stream.drain(Stream.fromEffect(Effect.sleep(3 * stall)))
        )
      )
    )
  )
  const res = await g.fetch("/test-only-late")
  expect(await res.text()).toBe("written early")
})

// A producer waiting for the next event has nothing left to write through the recorder.
// Interrupting only the pending read would leave the producer alive.
test.each(["disconnect", "shutdown"])("%s cancels a quiet web response", async (how) => {
  const g = await newGateway()
  let cancelled = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("first"))
    },
    cancel() {
      cancelled++
    }
  })
  g.server.mux.handle("/test-only-quiet", Effect.succeed(HttpServerResponse.raw(body)))
  const sock = await sendAndStopReading(g, "GET /test-only-quiet HTTP/1.1\r\nHost: localhost\r\n\r\n")
  try {
    let received = ""
    sock.on("data", (bytes: Buffer) => (received += bytes.toString("latin1")))
    sock.resume()
    expect(await waitFor(2000, () => received.includes("first"))).toBe(true)
    if (how === "disconnect") sock.destroy()
    else await Effect.runPromise(g.listening.shutdown(10))
    expect(await waitFor(1000, () => sock.destroyed && cancelled === 1 && !body.locked)).toBe(true)
  } finally {
    sock.destroy()
  }
})

test("shutdown closes a socket still waiting for the first request", async () => {
  const g = await newGateway()
  const sock = await sendAndStopReading(g, "GET /health HTTP/1.1\r\nHost: localhost\r\n")
  try {
    sock.resume()
    await Effect.runPromise(g.listening.shutdown(0))
    expect(await waitFor(1000, () => sock.destroyed)).toBe(true)
  } finally {
    sock.destroy()
  }
})
