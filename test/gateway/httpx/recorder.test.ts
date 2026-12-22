// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a request is recorded as when its answer only partly leaves. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { BodyGuard, WRITE_PIECE, withDefaults } from "../../../src/gateway/httpx/limits.ts"
import { type Conn, errorKindOf, Recorder } from "../../../src/gateway/httpx/recorder.ts"
import { cases } from "../gatewaytest.ts"

/** A connection that records its pieces and how many had left at each deadline; piece failOn is cut after 7 bytes. */
const connection = ({ failOn = 0, flushStalls = false } = {}) => {
  const pieces: Array<number> = []
  const deadlines: Array<{ readonly after: number; readonly inMs: number }> = []
  const conn: Conn = {
    headers: new Headers(),
    writeHeader: () => {},
    write: (b) => {
      pieces.push(b.length)
      return Effect.succeed(pieces.length === failOn ? { n: 7, error: new Error("gone") } : { n: b.length })
    },
    flush: () => Effect.succeed(flushStalls ? { error: new Error("i/o timeout") } : {}),
    setWriteDeadline: (at) => void deadlines.push({ after: pieces.length, inMs: at - Date.now() })
  }
  const recorder = new Recorder(conn)
  const write = (body: number | string) =>
    Effect.runPromise(recorder.write(typeof body === "number" ? new Uint8Array(body) : new TextEncoder().encode(body)))
  return { recorder, pieces, deadlines, write, flush: () => Effect.runPromise(recorder.flush()) }
}

test("each piece of an answer, and each flush, has its own deadline", async () => {
  const { recorder, pieces, deadlines, write, flush } = connection()
  recorder.sendsWithin(60_000)
  expect(await write(WRITE_PIECE * 3 + 10)).toEqual({ n: WRITE_PIECE * 3 + 10 })
  await flush()
  expect(pieces).toEqual([WRITE_PIECE, WRITE_PIECE, WRITE_PIECE, 10])
  expect(deadlines.map((d) => d.after)).toEqual([0, 1, 2, 3, 4])
  for (const { inMs } of deadlines) expect(Math.abs(inMs - 60_000)).toBeLessThan(1000)
  expect(recorder.finalStatus()).toBe(200)

  const inside = connection()
  await inside.write(WRITE_PIECE * 2)
  await inside.flush()
  expect([inside.pieces, inside.deadlines]).toEqual([[WRITE_PIECE * 2], []])
})

test("a piece or a flush that doesn't leave ends the answer, and it was no success", async () => {
  const cut = connection({ failOn: 2 })
  cut.recorder.sendsWithin(60_000)
  expect(await cut.write(WRITE_PIECE * 4)).toEqual({ n: WRITE_PIECE + 7, error: expect.any(Error) })
  expect([cut.pieces.length, cut.recorder.finalStatus()]).toEqual([2, 499])

  const stalled = connection({ flushStalls: true })
  stalled.recorder.sendsWithin(50)
  await stalled.write("data: {}\n\n")
  await stalled.flush()
  expect(stalled.recorder.finalStatus()).toBe(499)
})

cases<[what: string, status: number, cut: boolean, final: number]>(
  [
    ["an answer without a status is a 200", 0, false, 200],
    ["a status is kept", 204, false, 204],
    ["a success cut short is a 499", 200, true, 499],
    ["a redirect cut short is a 499", 302, true, 499],
    ["an error cut short stays that error", 404, true, 404]
  ],
  (_what, status, cut, final) => {
    const { recorder } = connection()
    Object.assign(recorder, { status, sendFailed: cut })
    expect(recorder.finalStatus()).toBe(final)
  }
)

test("once a body's deadline has passed, only the 408 is written", async () => {
  const { recorder } = connection()
  recorder.body = new BodyGuard(new ReadableStream(), withDefaults({ preAuthBody: 20 }))
  await recorder.body.read().catch(() => {})
  recorder.writeHeader(400)
  expect([recorder.discarding(), recorder.status]).toEqual([true, 0])
  recorder.timeoutAnswer = true
  recorder.writeHeader(408)
  expect(recorder.finalStatus()).toBe(408)
})

cases<[body: string, type: string, code: string]>(
  [
    [
      `{"error":{"message":"m","type":"invalid_request_error","code":"model_not_found"}}`,
      "invalid_request_error",
      "model_not_found"
    ],
    [`{ "error" : { "type" : "a" , "code" : 3 } , "z" : [ 1 , { } ] } `, "a", "3"],
    [`{"error":{"type":1,"code":true}}`, "", ""],
    [`{"error":null}`, "", ""],
    [`[1]`, "", ""],
    [`{"error":{"type":"t"`, "", ""]
  ],
  (body, type, code) => expect(errorKindOf(body)).toEqual({ type, code })
)

test("only an error's body is looked at, and only its start", async () => {
  const kind = async (status: number, ...pieces: Array<string>) => {
    const { recorder, write } = connection()
    recorder.writeHeader(status)
    for (const piece of pieces) await write(piece)
    return recorder.errorKind()
  }
  expect(await kind(404, `{"error":{"type":"a",`, `"code":"b"}}`)).toEqual({ type: "a", code: "b" })
  expect(await kind(200, `{"error":{"type":"a","code":"b"}}`)).toEqual({ type: "", code: "" })
  expect(await kind(500, `{"error":{"type":"a","pad":"${"x".repeat(9000)}"}}`)).toEqual({ type: "", code: "" })
})
