// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Relaying a backend's event stream: what is rewritten, what ends it, and how little of it is held. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  bodyRead,
  type Read,
  relaySSE,
  SSE_EVENT_LIMIT,
  UPSTREAM_INVALID_STREAM
} from "../../../src/gateway/infer/sse.ts"
import type { Obj } from "../../../src/gateway/infer/validate.ts"

const bytes = (text: string) => new TextEncoder().encode(text)
const DONE = "data: [DONE]\n\n"

/** The text in pieces of this size, each made when it is asked for. */
const pieces = (text: string, size = 4096): Read => {
  const all = bytes(text)
  let at = 0
  return Effect.sync(() => (at >= all.length ? undefined : all.subarray(at, (at += size))))
}

const relay = async (
  read: Read,
  eventLimit = SSE_EVENT_LIMIT,
  write: (s: string) => boolean = () => true,
  observe: (o: Obj) => void = () => {}
) => {
  let out = ""
  const deliver = (s: string) =>
    Effect.sync(() => {
      out += s
      return write(s)
    })
  const options = { modelId: "public-id", observe, interrupted: () => false, eventLimit, idleLimitMs: 300_000 }
  const { outcome, source } = await Effect.runPromise(relaySSE(read, deliver, options))
  return { ended: source === "" ? outcome : `${outcome} ${source}`, out }
}

const event = (delta: object) =>
  `data: ${JSON.stringify({ id: "c", model: "/models/x.gguf", choices: [{ index: 0, delta }] })}\n\n`
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const firstOf = (out: string): any => JSON.parse(out.split("\n\n")[0]!.slice("data: ".length))

describe("an event", () => {
  test("names the public model and the reasoning", async () => {
    const { ended, out } = await relay(pieces(event({ content: "hi", reasoning_content: "think" }) + DONE))
    expect(ended).toBe("completed")
    expect(firstOf(out)).toMatchObject({
      model: "public-id",
      choices: [{ delta: { content: "hi", reasoning: "think" } }]
    })
    expect(out.endsWith(DONE)).toBe(true)
    const both = await relay(pieces(event({ reasoning: "kept", reasoning_content: "dropped" }) + DONE))
    expect(firstOf(both.out).choices[0].delta).toEqual({ reasoning: "kept" })
  })

  test("arrives whole however its bytes were split", async () => {
    const text = event({ content: "東京 🌊" }) + DONE
    const whole = await relay(pieces(text))
    expect(whole.out).toContain("東京 🌊")
    expect(await relay(pieces(text, 1))).toEqual(whole)
    expect((await relay(pieces(text.replaceAll("\n", "\r\n"), 7))).out).toContain("東京 🌊")
  })

  test("isn't ended by half a character", async () => {
    const parts = [bytes("data: {}\n"), new Uint8Array([0xe2]), bytes("\n\n" + DONE)]
    expect((await relay(Effect.sync(() => parts.shift()))).out).toBe("data: {}\n�\n\n" + DONE)
  })

  test("is observed for its usage", async () => {
    const seen: Array<Obj> = []
    const usage = { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 }
    const last = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`
    await relay(pieces(last + DONE), SSE_EVENT_LIMIT, undefined, (o) => seen.push(o))
    expect(seen[0]?.["usage"]).toEqual(usage)
  })
})

const LIMIT = 4096
const HEAD = `data: {"choices":[{"delta":{"content":"`
const TAIL = `"}}]}\n`
const lineOf = (length: number) => HEAD + "x".repeat(length - HEAD.length - TAIL.length - 1) + TAIL
const BAD_DATA = "error response_validation"
const TOO_LONG = "error response_event_limit"
const ERROR = `data: {"error":{"message":"boom"}}\n\n`

test.each([
  ["nothing", "", BAD_DATA, UPSTREAM_INVALID_STREAM],
  ["no [DONE]", event({ content: "x" }), BAD_DATA, UPSTREAM_INVALID_STREAM],
  ["data that isn't JSON", "data: {not json\n\n", BAD_DATA, UPSTREAM_INVALID_STREAM],
  ["good data and then bad", event({ content: "x" }) + "data: bad\n\n", BAD_DATA, UPSTREAM_INVALID_STREAM],
  ["an error event", ERROR + event({ content: "late" }), "error upstream_error_event", ERROR],
  ["an event of too many lines", ": comment\n".repeat(LIMIT), TOO_LONG, ""],
  ["a line at the limit", lineOf(LIMIT) + "\n" + DONE, "completed", DONE],
  ["more than the limit in small events", event({ content: "x" }).repeat(500) + DONE, "completed", DONE],
  ["choices of the wrong shape", 'data: {"choices":[1,null,{"delta":1}]}\n\n' + DONE, "completed", DONE],
  ["no choices", 'data: {"model":1,"choices":{}}\n\n' + DONE, "completed", DONE],
  ["an event name", 'event: x\ndata: {"a":1}\n\n' + DONE, "completed", DONE]
])("a stream of %s", async (_, text, ended, tail) => {
  const relayed = await relay(pieces(text), LIMIT)
  expect(relayed.ended).toBe(ended)
  expect(relayed.out.endsWith(tail)).toBe(true)
})

describe("what is held", () => {
  test("of a line that never ends is the limit and no more", async () => {
    let read = 0
    const chunk = new Uint8Array(32 << 10).fill(0x78)
    const endless = Effect.sync(() => (read >= 64 << 20 ? undefined : ((read += chunk.length), chunk)))
    const { ended, out } = await relay(endless, 1 << 20)
    expect(ended).toBe(TOO_LONG)
    expect(out).toContain("over the 1 MiB limit")
    expect(read).toBeLessThanOrEqual((1 << 20) + (128 << 10))
  })

  test("doesn't grow with the stream", async () => {
    const one = bytes(event({ content: "x".repeat(4 << 10) }))
    const total = 64 << 20
    let left = Math.floor(total / one.length)
    const heap = () => {
      Bun.gc(true)
      return process.memoryUsage().heapUsed
    }
    const base = heap()
    let [peak, writes, sent] = [0, 0, 0]
    const deliver = (s: string) =>
      Effect.sync(() => {
        sent += s.length
        if (++writes % 4096 === 0) peak = Math.max(peak, heap())
        return true
      })
    const read = Effect.sync(() => (left-- > 0 ? one : left === -1 ? bytes(DONE) : undefined))
    const options = { modelId: "m", observe: () => {}, eventLimit: SSE_EVENT_LIMIT, idleLimitMs: 300_000 }
    expect((await Effect.runPromise(relaySSE(read, deliver, options))).outcome).toBe("completed")
    expect(sent).toBeGreaterThan(total * 0.9)
    expect(peak - base).toBeLessThan(16 << 20)
  })

  test("is written before more is read, and a client that left stops the reading", async () => {
    const written: Array<string> = []
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes("data: {"))
        c.enqueue(bytes("}\n\ndata: {}\n\n"))
        c.close()
      }
    })
    let beforeEnd: ReadonlyArray<string> = []
    const read = Effect.tap(
      bodyRead(body, 100, () => {}),
      (more) => Effect.sync(() => void (more === undefined && (beforeEnd = [...written])))
    )
    await relay(read, SSE_EVENT_LIMIT, (s) => written.push(s) > 0)
    expect(beforeEnd).toEqual(["data: {}\n\ndata: {}\n\n"])

    let reads = 0
    const more = Effect.sync(() => (++reads === 1 ? bytes("data: {}\n\n".repeat(5000)) : undefined))
    expect((await relay(more, SSE_EVENT_LIMIT, () => false)).ended).toEndWith("response_cancelled")
    expect(reads).toBe(1)
  })
})
