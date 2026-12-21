// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/gateway/httpx/recorder_test.go and flush_stall_test.go, and the error envelope a recorder
 * reads back.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { connect } from "node:net"
import { DEFAULT_LIMITS, WRITE_PIECE, withDefaults } from "../../../src/gateway/httpx/limits.ts"
import { type Conn, errorKindOf, formatFloatF, Recorder, streamConn } from "../../../src/gateway/httpx/recorder.ts"

const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e)

/** Records what an answer does to its connection (Go's deadlineWriter). */
class DeadlineConn implements Conn {
  readonly headers = new Headers()
  readonly deadlines: Array<number> = []
  readonly pieces: Array<number> = []
  /** Pieces written before each deadline. */
  readonly armed: Array<number> = []
  flushes = 0

  constructor(
    /** The piece that fails, from 1; 0 never. */
    readonly failOn = 0,
    /** How much of it was sent. */
    readonly partial = 0
  ) {}

  writeHeader(): void {}

  write(b: Uint8Array) {
    this.pieces.push(b.length)
    if (this.failOn !== 0 && this.pieces.length === this.failOn) {
      return Effect.succeed({ n: this.partial, error: new Error("the connection is gone") })
    }
    return Effect.succeed({ n: b.length })
  }

  readonly flush = () =>
    Effect.sync(() => {
      this.flushes++
      return {}
    })

  readonly setWriteDeadline = (at: number) => {
    this.deadlines.push(at)
    this.armed.push(this.pieces.length)
  }
}

describe("recorder", () => {
  test("each piece of an answer has its own deadline", async () => {
    const d = new DeadlineConn()
    const rec = new Recorder(d)
    rec.sendsWithin(60_000)
    const size = WRITE_PIECE * 3 + 10
    const start = Date.now()
    const r = await run(rec.write(new Uint8Array(size)))
    expect(r).toEqual({ n: size })
    expect(d.pieces.length).toBe(4)
    let total = 0
    d.pieces.forEach((p, i) => {
      total += p
      expect(p).toBeLessThanOrEqual(WRITE_PIECE)
      // Set just before its piece, and far enough off.
      expect(d.armed[i]).toBe(i)
      const left = (d.deadlines[i] ?? 0) - start
      expect(left).toBeGreaterThanOrEqual(59_000)
      expect(left).toBeLessThanOrEqual(61_000)
    })
    expect(total).toBe(size)
  })

  test("a failed piece ends the answer", async () => {
    const d = new DeadlineConn(2, 7)
    const rec = new Recorder(d)
    rec.sendsWithin(60_000)
    const r = await run(rec.write(new Uint8Array(WRITE_PIECE * 4)))
    expect(r.error).toBeDefined()
    expect(r.n).toBe(WRITE_PIECE + 7)
    expect(d.pieces.length).toBe(2)
  })

  test("a flush has its own deadline", async () => {
    const d = new DeadlineConn()
    const rec = new Recorder(d)
    rec.sendsWithin(60_000)
    const before = d.deadlines.length
    await run(rec.flush())
    expect(d.deadlines.length).toBe(before + 1)
    expect(d.deadlines[before]).toBeGreaterThan(0)
    expect(d.flushes).toBe(1)
  })

  // Nothing says how long to wait, in a recorder made for something inside the gateway.
  test("a recorder with no limit only writes", async () => {
    const d = new DeadlineConn()
    const rec = new Recorder(d)
    expect(await run(rec.write(new Uint8Array(WRITE_PIECE * 2)))).toEqual({ n: WRITE_PIECE * 2 })
    await run(rec.flush())
    expect(d.deadlines.length).toBe(0)
    expect(d.pieces.length).toBe(1)
  })

  test("the write limit is the stated one", () => {
    expect(DEFAULT_LIMITS.writeStall).toBe(60_000)
    expect(WRITE_PIECE).toBe(64 << 10)
    expect(withDefaults({}).writeStall).toBe(60_000)
    expect(withDefaults({ writeStall: 1000 }).writeStall).toBe(1000)
  })

  // What a request came to, for the log and for usage. A status goes out before the answer does.
  test.each([
    [0, false, 200],
    [200, false, 200],
    [204, false, 204],
    [0, true, 499],
    [200, true, 499],
    [302, true, 499],
    [404, true, 404],
    [500, true, 500]
  ])("status %d, failed %p: a failed answer is not a success (%d)", (status, failed, want) => {
    const r = new Recorder(new DeadlineConn())
    r.status = status
    r.sendFailed = failed
    expect(r.finalStatus()).toBe(want)
  })

  test("only a failed piece counts as failed", async () => {
    let rec = new Recorder(new DeadlineConn())
    rec.sendsWithin(60_000)
    await run(rec.write(new Uint8Array(WRITE_PIECE * 2)))
    expect(rec.sendFailed).toBe(false)
    rec = new Recorder(new DeadlineConn(2, 7))
    rec.sendsWithin(60_000)
    await run(rec.write(new Uint8Array(WRITE_PIECE * 2)))
    expect(rec.sendFailed).toBe(true)
  })
})

describe("flush stall", () => {
  /** A connection a client has stopped reading: a write fits, and a flush waits out the deadline and fails. */
  class StallingConn extends DeadlineConn {
    override readonly flush = () =>
      Effect.promise(async () => {
        await Bun.sleep(Math.max(0, (this.deadlines.at(-1) ?? Date.now()) - Date.now()))
        return { error: new Error("i/o timeout") }
      })
  }

  // A flush that can't get out before the write deadline is a failed send, as a short write is. The
  // stream was cut, so the request is a 499, not the 200 that went out first.
  test("a flush that stalls is a failed send", async () => {
    const rec = new Recorder(new StallingConn())
    rec.sendsWithin(50)
    rec.writeHeader(200)
    expect((await run(rec.write(new TextEncoder().encode("data: {}\n\n")))).error).toBeUndefined()
    await run(rec.flush())
    expect(rec.finalStatus()).toBe(499)
  })

  // Through a real server: a client that has stopped reading, and a stream that stops after a flush
  // stalls, before writing again.
  test("a stream cut at a flush is a 499", async () => {
    const stall = 300
    const { promise: final, resolve } = Promise.withResolvers<number>()
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        const { conn, body, end } = streamConn()
        const rec = new Recorder(conn)
        rec.sendsWithin(stall)
        conn.headers.set("Content-Type", "text/event-stream")
        rec.writeHeader(200)
        const event = new TextEncoder().encode("data: " + "x".repeat(1000) + "\n\n")
        void (async () => {
          try {
            for (let i = 0; i < 1 << 16; i++) {
              // up to 64 MiB, far past what the socket buffers hold
              if ((await run(rec.write(event))).error !== undefined) return
              const began = Date.now()
              await run(rec.flush())
              // The flush waited out the deadline: the relay saw the cancel first.
              if (Date.now() - began >= stall - 50) return
            }
          } finally {
            resolve(rec.finalStatus())
            end()
          }
        })()
        return new Response(body, { status: 200, headers: conn.headers })
      }
    })
    const socket = connect({ host: "127.0.0.1", port: server.port ?? 0 })
    try {
      await new Promise<void>((ok) => socket.once("connect", () => ok()))
      socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
      socket.pause() // stops reading
      const got = await Promise.race([final, Bun.sleep(30_000).then(() => -1)])
      expect(got).toBe(499)
    } finally {
      socket.destroy()
      server.stop(true)
    }
  }, 40_000)
})

describe("error kind", () => {
  test.each([
    [
      `{"error":{"message":"m","type":"invalid_request_error","param":null,"code":"model_not_found"}}`,
      "invalid_request_error",
      "model_not_found"
    ],
    [`{"error":{"type":"t","code":404}}`, "t", "404"],
    // json.Unmarshal visits members in order: a later match (exact or folded) wins, merging into the
    // error struct already there; null clears it; a wrong type or a number float64 can't hold fails it.
    [`{"error":{"type":"a","code":"x"},"ERROR":{"type":"b"}}`, "b", "x"],
    [`{"error":{"type":"a"},"error":{"code":"c"}}`, "a", "c"],
    [`{"error":{"type":"a"},"error":null,"Error":{"code":"c"}}`, "", "c"],
    [`{"error":{"type":"a"},"error":{"type":null}}`, "", ""],
    [`{"error":{"type":"a"},"ERROR":"x"}`, "", ""],
    [`{"error":{"type":"a"},"error":[]}`, "", ""],
    [`{"error":{"type":"a","code":"x"},"ERROR":{"type":1}}`, "", "x"],
    [`{"error":{"type":"a","type":"b","TYPE":"c"}}`, "c", ""],
    [`{"error":{"type":"a","code":"x"},"error":{"type":"b","code":{"k":[1,"}"]}}}`, "b", ""],
    [`{"\\u0065rror":{"type":"a"}}`, "a", ""],
    [`{"error":{"ty\\"pe":"q","type":"a\\"}","code":-0}}`, `a"}`, "-0"],
    [`{ "error" : { "type" : "a" , "code" : 3 } , "z" : [ 1 , { } ] } `, "a", "3"],
    [`{"error":{"type":"a","code":1e400}}`, "", ""],
    [`{"error":{"type":"a","code":[1e400]}}`, "", ""],
    [`{"error":{"type":"a","other":1e400}}`, "a", ""],
    [`{"other":1e400,"error":{"type":"a"}}`, "a", ""],
    [`﻿{"error":{"type":"a"}}`, "", ""],
    [`{"error":{"type":"a","x":${"[".repeat(9998)}${"]".repeat(9998)}}}`, "a", ""],
    [`{"error":{"type":"a","x":${"[".repeat(9999)}${"]".repeat(9999)}}}`, "", ""],
    [`{"error":{"type":"t","code":1e21}}`, "t", "1000000000000000000000"],
    [`{"error":{"type":"t","code":1.5e-7}}`, "t", "0.00000015"],
    [`{"ERROR":{"TYPE":"t","Code":"c"}}`, "t", "c"],
    [`{"error":{"type":1,"code":true}}`, "", ""],
    [`{"error":null}`, "", ""],
    [`{"error":"x"}`, "", ""],
    [`[1]`, "", ""],
    [`{"error":{"type":"t"`, "", ""],
    [``, "", ""]
  ])("%s", (body, type, code) => {
    expect(errorKindOf(body)).toEqual({ type, code })
  })

  test("only the start of an error body is read, and only for an error", async () => {
    const rec = new Recorder(new DeadlineConn())
    rec.writeHeader(404)
    await run(rec.write(new TextEncoder().encode(`{"error":{"type":"a",`)))
    await run(rec.write(new TextEncoder().encode(`"code":"b"}}`)))
    expect(rec.errorKind()).toEqual({ type: "a", code: "b" })
    const ok = new Recorder(new DeadlineConn())
    await run(ok.write(new TextEncoder().encode(`{"error":{"type":"a","code":"b"}}`)))
    expect(ok.errorKind()).toEqual({ type: "", code: "" })
    const long = new Recorder(new DeadlineConn())
    long.writeHeader(500)
    await run(long.write(new TextEncoder().encode(`{"error":{"type":"a","code":"b","pad":"${"x".repeat(9000)}"}}`)))
    expect(long.errorKind()).toEqual({ type: "", code: "" }) // cut at 8 KiB: not JSON
  })

  test("FormatFloat 'f'", () => {
    expect(formatFloatF(0)).toBe("0")
    expect(formatFloatF(-0)).toBe("-0")
    expect(formatFloatF(-2.5e22)).toBe("-25000000000000000000000")
    expect(formatFloatF(1.25e-10)).toBe("0.000000000125")
    expect(formatFloatF(123.456)).toBe("123.456")
  })
})
