// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A client that stops reading lets go of what its request holds and is counted, and shutdown leaves no socket open. */
import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { connect } from "node:net"
import { bufferConn } from "../../../src/gateway/conn.ts"
import type { Limits } from "../../../src/gateway/httpx/limits.ts"
import { Recorder } from "../../../src/gateway/httpx/recorder.ts"
import { chatBody, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"
import { chatAndStopReading, dial } from "../socket.ts"
import { totals } from "./usagetest.ts"

const gateway = async (limits: Partial<Limits>) => {
  const g = await newGateway({ fake: true, countUsage: true, limits })
  return { g, ...(await g.apiKey()) }
}

describe("a client that stops reading", () => {
  test.each([
    ["a stream", true, "fake:burst 500000"],
    ["a whole answer", false, "fake:reply " + "x".repeat(20 << 20)]
  ] as const)(
    "%s: gives its slot back, and counts once as cancelled",
    async (_name, stream, content) => {
      const { g, id, raw } = await gateway({ writeStall: 300 })
      const c = await chatAndStopReading(g, raw, stream, content)
      const active = () => g.llm.snapshot().active
      expect(await waitFor(30_000, () => active() !== 0)).toBe(true)
      expect(await waitFor(30_000, () => active() === 0)).toBe(true)
      expect(c.closed()).toBe(false)
      const left = () => g.logs.events("http.request").some((e) => e.ann["http.status"] === 499)
      expect(await waitFor(30_000, left)).toBe(true)
      expect(await waitFor(5000, async () => (await totals(g, id)).requests > 0)).toBe(true)
      const t = await totals(g, id)
      expect([t.requests, t.cancelled, t.failed, t.refused, t.errorRate]).toEqual([1, 1, 0, 0, 0])
      if (!stream) expect([t.inputTokens, t.outputTokens]).toEqual([3, 5])
      expect((await g.chat("hi", {}, { token: raw })).status).toBe(200)
    },
    60_000
  )

  test("is not one that waits for a quiet model", async () => {
    const { g, raw } = await gateway({ writeStall: 500 })
    const start = Date.now()
    expect((await g.chat("fake:slow 20", { stream: true }, { token: raw })).body).toContain("[DONE]")
    expect(Date.now() - start).toBeGreaterThanOrEqual(750)
  })

  test("is not one that reads slowly", async () => {
    const { g, raw } = await gateway({ writeStall: 1000 })
    const size = 20 << 20
    const start = Date.now()
    const res = await g.fetch("/v1/chat/completions", {
      method: "POST",
      token: raw,
      headers: { "Content-Type": "application/json" },
      body: chatBody("fake:reply " + "x".repeat(size))
    })
    let got = 0
    let rested = 0
    for await (const chunk of res.body!) {
      got += chunk.length
      if (got > (rested + 1) * (size / 10)) {
        rested++
        await Bun.sleep(150)
      }
    }
    expect(got).toBeGreaterThanOrEqual(size)
    expect(Date.now() - start).toBeGreaterThanOrEqual(1200)
  }, 30_000)
})

test("only a video start that was accepted waits for its job to be counted", async () => {
  const { g, id } = await gateway({})
  const failToSend = async (path: string, status: number) => {
    const rec = new Recorder(bufferConn(0).conn)
    Object.assign(rec, { status, sendFailed: true, auth: { kind: "api-key", id, name: "", permissions: [] } })
    await Effect.runPromise(g.server.recordUsage(rec, path, rec.finalStatus(), 1))
    return (await totals(g, id)).cancelled
  }
  expect(await failToSend("/v1/videos", 202)).toBe(0)
  expect(await failToSend("/v1/videos", 200)).toBe(1)
  expect(await failToSend("/v1/chat/completions", 200)).toBe(2)
})

test("one answer's write deadline doesn't reach the next request, or the 100 Continue", async () => {
  const STALL = 200
  const { g } = await gateway({ writeStall: STALL })
  g.server.mux.handle(
    "/test/reads",
    Effect.gen(function* () {
      yield* Effect.ignore((yield* HttpServerRequest.HttpServerRequest).text)
      return HttpServerResponse.empty({ status: 204 })
    })
  )
  const c = await dial(g)
  c.head("GET /health")
  expect((await c.answer()).status).toBe(200)
  await Bun.sleep(3 * STALL)
  c.head("POST /test/reads", "Content-Length: 2", "Expect: 100-continue")
  expect((await c.answer(1)).status).toBe(100)
  c.write("ok")
  expect((await c.answer(2)).status).toBe(204)
})

test("what was written early leaves when the answer ends late", async () => {
  const { g } = await gateway({ writeStall: 200 })
  const late = Stream.drain(Stream.fromEffect(Effect.sleep(600)))
  const body = Stream.concat(Stream.make(new TextEncoder().encode("written early")), late)
  g.server.mux.handle("/test/late", Effect.succeed(HttpServerResponse.stream(body)))
  expect(await (await g.fetch("/test/late")).text()).toBe("written early")
})

test.each(["disconnect", "shutdown"])("a %s cancels an answer that has gone quiet", async (how) => {
  const g = await newGateway()
  let cancelled = 0
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(Buffer.from("first")),
    cancel: () => void cancelled++
  })
  g.server.mux.handle("/test/quiet", Effect.succeed(HttpServerResponse.raw(body)))
  const c = await dial(g)
  c.head("GET /test/quiet")
  expect(await waitFor(2000, () => c.text().includes("first"))).toBe(true)
  if (how === "disconnect") c.close()
  else await Effect.runPromise(g.listening.shutdown(10))
  expect(await waitFor(1000, () => c.closed() && cancelled === 1 && !body.locked)).toBe(true)
})

test("shutdown closes a socket still sending its first request", async () => {
  const g: Gateway = await newGateway()
  const sock = connect({ host: "127.0.0.1", port: g.listening.port }, () => sock.write("GET /health HTTP/1.1\r\n"))
  await Bun.sleep(50)
  sock.resume()
  await Effect.runPromise(g.listening.shutdown(0))
  expect(await waitFor(1000, () => sock.destroyed)).toBe(true)
})
