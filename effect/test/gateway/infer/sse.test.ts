// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The relay's event-stream reader (internal/gateway/infer relay.go relaySSE): run_limits_test.go,
// relay_idle_test.go, and the stream rewriting the earlier Effect slice's sse tests pinned.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  bodyRead,
  idleText,
  type Read,
  relaySSE,
  SSE_EVENT_LIMIT,
  UPSTREAM_INVALID_STREAM
} from "../../../src/gateway/infer/sse.ts"
import type { Obj } from "../../../src/gateway/infer/validate.ts"

const encoder = new TextEncoder()

/** A Read over chunks made on demand, so that the test itself holds none of the stream. */
const chunks = (next: () => Uint8Array | undefined): Read => Effect.sync(next)

const fromText = (text: string, size = 4096): Read => {
  const bytes = encoder.encode(text)
  let at = 0
  return chunks(() => {
    if (at >= bytes.length) return undefined
    const c = bytes.subarray(at, at + size)
    at += size
    return c
  })
}

const relay = async (read: Read, eventLimit: number, observe: (o: Obj) => void = () => {}) => {
  let out = ""
  const r = await Effect.runPromise(
    relaySSE(
      read,
      (s) =>
        Effect.sync(() => {
          out += s
          return true
        }),
      { modelId: "public-id", observe, interrupted: () => false, eventLimit, idleLimitMs: 300_000 }
    )
  )
  return { ...r, out }
}

describe("run limits", () => {
  // A line that never ends costs the limit and no more, and the client is told.
  test("an endless upstream line stops at the limit", async () => {
    let read = 0
    const chunk = new Uint8Array(32 << 10).fill(0x78)
    const r = await relay(
      chunks(() => {
        if (read >= 64 << 20) return undefined
        read += chunk.length
        return chunk
      }),
      1 << 20
    )
    expect([r.outcome, r.source]).toEqual(["error", "response_event_limit"])
    expect(r.out).toContain("over the 1 MiB limit")
    expect(read).toBeLessThanOrEqual((1 << 20) + (128 << 10))
  })

  // The same limit covers an event of many short lines.
  test("an event of many lines stops at the limit", async () => {
    const r = await relay(fromText(": comment\n".repeat(200)), 1000)
    expect([r.outcome, r.source]).toEqual(["error", "response_event_limit"])
  })

  // A streaming client's request keeps nothing else: a stream many times the limit goes through.
  test("a stream longer than the limit is fine", async () => {
    const event = `data: {"choices":[{"delta":{"content":"hello"}}]}\n\n`
    const r = await relay(fromText(event.repeat(500) + "data: [DONE]\n\n"), 1000)
    expect([r.outcome, r.source]).toEqual(["completed", ""])
    expect(r.out.split("hello").length - 1).toBe(500)
  })

  // Exactly at the limit is allowed.
  test("a line at the limit passes", async () => {
    const limit = 128 << 10
    const head = `data: {"choices":[{"delta":{"content":"`
    const tail = `"}}]}\n`
    const line = head + "x".repeat(limit - head.length - tail.length - 1) + tail
    const r = await relay(fromText(line + "\n" + "data: [DONE]\n\n"), limit)
    expect(r.outcome).toBe("completed")
  })

  // Go's heap-growth test, on a 64 MiB stream: what is held does not grow with the stream.
  test("a streaming request's heap does not grow with the stream", async () => {
    const event = encoder.encode(`data: {"choices":[{"delta":{"content":"${"x".repeat(4 << 10)}"}}]}\n\n`)
    const total = 64 << 20
    let left = Math.floor(total / event.length)
    let done = false
    Bun.gc(true)
    const base = process.memoryUsage().heapUsed
    let peak = 0
    let writes = 0
    let sent = 0
    const r = await Effect.runPromise(
      relaySSE(
        chunks(() => {
          if (left > 0) {
            left--
            return event
          }
          if (done) return undefined
          done = true
          return encoder.encode("data: [DONE]\n\n")
        }),
        (s) =>
          Effect.sync(() => {
            sent += s.length
            if (++writes % 4096 === 0) {
              Bun.gc(true)
              peak = Math.max(peak, process.memoryUsage().heapUsed)
            }
            return true
          }),
        { modelId: "m", observe: () => {}, eventLimit: SSE_EVENT_LIMIT, idleLimitMs: 300_000 }
      )
    )
    expect(r.outcome).toBe("completed")
    expect(sent).toBeGreaterThan((total * 9) / 10)
    expect(peak - base).toBeLessThan(16 << 20)
  })
})

describe("idle limit", () => {
  // No limit before a stream's first byte, in the reader itself.
  test("an idle stream waits for its first byte", async () => {
    let aborted = false
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        setTimeout(() => {
          c.enqueue(encoder.encode("data: [DONE]\n\n"))
          c.close()
        }, 400)
      }
    })
    const read = bodyRead(body, 100, () => (aborted = true))
    let text = ""
    for (;;) {
      const c = await Effect.runPromise(read)
      if (c === undefined) break
      text += new TextDecoder().decode(c)
    }
    expect(text).toBe("data: [DONE]\n\n")
    expect(aborted).toBe(false)
  })

  test("a stream that goes quiet after its first byte is ended", async () => {
    let aborted = false
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode("data: {}\n\n"))
      }
    })
    const read = bodyRead(body, 50, () => (aborted = true))
    await Effect.runPromise(read)
    const failed = await Effect.runPromise(Effect.flip(read))
    expect(failed.kind).toBe("idle")
    expect(aborted).toBe(true)
  })

  // The idle limit reads as a person would say it.
  test("the idle limit reads", () => {
    expect(idleText(5 * 60_000)).toBe("5 minutes")
  })
})

const chunk = (delta: object, extra: object = {}) =>
  `data: ${JSON.stringify({ id: "c", model: "/models/x.gguf", choices: [{ index: 0, delta }], ...extra })}\n\n`

describe("rewriting", () => {
  test("rewrites model, renames reasoning_content and passes [DONE]", async () => {
    const r = await relay(
      fromText(chunk({ content: "hi", reasoning_content: "think" }) + "data: [DONE]\n\n"),
      SSE_EVENT_LIMIT
    )
    expect([r.outcome, r.source]).toEqual(["completed", ""])
    const [first, done] = r.out.split("\n\n")
    const event = JSON.parse((first ?? "").slice(6))
    expect(event.model).toBe("public-id")
    expect(event.choices[0].delta).toEqual({ content: "hi", reasoning: "think" })
    expect(done).toBe("data: [DONE]")
  })

  test("keeps an existing reasoning field", async () => {
    const r = await relay(
      fromText(chunk({ reasoning: "kept", reasoning_content: "dropped" }) + "data: [DONE]\n\n"),
      SSE_EVENT_LIMIT
    )
    expect(JSON.parse((r.out.split("\n\n")[0] ?? "").slice(6)).choices[0].delta).toEqual({ reasoning: "kept" })
  })

  test("reassembles events split across chunks and CRLF lines", async () => {
    const text = (chunk({ content: "x" }) + "data: [DONE]\n\n").replaceAll("\n", "\r\n")
    const r = await relay(fromText(text, 7), SSE_EVENT_LIMIT)
    expect(r.outcome).toBe("completed")
    expect(r.out).toContain('"content":"x"')
  })

  test("observes usage and timings", async () => {
    const seen: Array<Obj> = []
    await relay(
      fromText(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
          timings: { prompt_ms: 1.5, predicted_ms: 9 }
        })}\n\ndata: [DONE]\n\n`
      ),
      SSE_EVENT_LIMIT,
      (o) => seen.push(o)
    )
    expect(seen[0]?.["usage"]).toEqual({ prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 })
  })

  test("forwards an upstream error event and stops", async () => {
    const r = await relay(
      fromText(`data: {"error":{"message":"boom"}}\n\n` + chunk({ content: "late" })),
      SSE_EVENT_LIMIT
    )
    expect(r.out).toBe(`data: {"error":{"message":"boom"}}\n\n`)
    expect([r.outcome, r.source]).toEqual(["error", "upstream_error_event"])
  })

  test("ends unparseable data with an upstream_error event", async () => {
    const r = await relay(fromText("data: {not json\n\n"), SSE_EVENT_LIMIT)
    expect(r.out).toBe(UPSTREAM_INVALID_STREAM)
    expect(r.source).toBe("response_validation")
  })

  test("a stream without [DONE] is invalid", async () => {
    const r = await relay(fromText(chunk({ content: "x" })), SSE_EVENT_LIMIT)
    expect(r.outcome).toBe("error")
    expect(r.out.endsWith(UPSTREAM_INVALID_STREAM)).toBe(true)
  })
})

describe("stream delivery", () => {
  test("drains queued fragments and flushes complete events before reading again", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode("data: {"))
        c.enqueue(encoder.encode("}\n\ndata: {}\n\n"))
        c.close()
      }
    })
    const read = bodyRead(body, 100, () => {})
    const writes: string[] = []
    const traced = Effect.tap(read, (bytes) =>
      Effect.sync(() => {
        if (bytes === undefined) expect(writes).toEqual(["data: {}\n\ndata: {}\n\n"])
      })
    )
    const result = await Effect.runPromise(
      relaySSE(
        traced,
        (s) =>
          Effect.sync(() => {
            writes.push(s)
            return true
          }),
        {
          modelId: "m",
          observe: () => {},
          eventLimit: SSE_EVENT_LIMIT,
          idleLimitMs: 100
        }
      )
    )
    expect(result.source).toBe("response_validation")
    expect(writes.at(-1)).toBe(UPSTREAM_INVALID_STREAM)
  })

  test("decodes split UTF-8 and preserves complete events before a malformed one", async () => {
    const text = chunk({ content: "東京 🌊" }) + "data: bad\n\n"
    const one = await relay(fromText(text, 1), SSE_EVENT_LIMIT)
    expect(one.out).toContain("東京 🌊")
    expect(one.out.endsWith(UPSTREAM_INVALID_STREAM)).toBe(true)
    expect(await relay(fromText(text), SSE_EVENT_LIMIT)).toEqual(one)
  })

  test("a refused batch stops the relay before another read", async () => {
    let reads = 0
    const result = await Effect.runPromise(
      relaySSE(
        chunks(() => (++reads === 1 ? encoder.encode("data: {}\n\n".repeat(5000)) : undefined)),
        () => Effect.succeed(false),
        {
          modelId: "m",
          observe: () => {},
          eventLimit: SSE_EVENT_LIMIT,
          idleLimitMs: 100
        }
      )
    )
    expect(result.source).toBe("response_cancelled")
    expect(reads).toBe(1)
  })
})

test("a split multibyte sequence cannot turn a partial data line into a delimiter", async () => {
  const input = [encoder.encode("data: {}\n"), new Uint8Array([0xe2]), encoder.encode("\n\ndata: [DONE]\n\n")]
  const result = await relay(
    chunks(() => input.shift()),
    SSE_EVENT_LIMIT
  )
  expect(result.out).toBe("data: {}\n�\n\ndata: [DONE]\n\n")
})

test("a trailing JSON object is ignored as by the Go streaming decoder", async () => {
  const r = await relay(fromText('data: {"b":2,"a":1}{"bad":3}\n\ndata: [DONE]\n\n'), SSE_EVENT_LIMIT)
  expect(r.out).toBe('data: {"a":1,"b":2}\n\ndata: [DONE]\n\n')
})
