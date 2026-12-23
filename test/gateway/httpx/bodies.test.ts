// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which request bodies are read, how much of one, and when a connection survives one that wasn't. */
import { beforeAll, describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import type { Owner } from "../../../src/root/lock.ts"
import { instanceTokenMatches } from "../../../src/gateway/httpx/instance.ts"
import { bodyReader, MAX_REQUEST_BYTES } from "../../../src/gateway/httpx/json.ts"
import {
  BodyGone,
  BodyGuard,
  DeadlineExceeded,
  DEFAULT_LIMITS,
  discardUnread,
  drainRefused,
  type Limits,
  MAX_POST_HANDLER_READ_BYTES,
  withDefaults
} from "../../../src/gateway/httpx/limits.ts"
import { onlyFields } from "../../../src/gateway/httpx/management.ts"
import { maybe } from "../../../src/shared/schema.ts"
import { cases, type Gateway, newGateway } from "../gatewaytest.ts"
import { dial } from "../socket.ts"

const nested = (depth: number) => `{"a":${"[".repeat(depth)}${"]".repeat(depth)}}`
const TOO_DEEP = nested(10_000)
const BOM = "\ufeff"

let g: Gateway
let admin: string
beforeAll(async () => {
  g = await newGateway({ noModel: true, limits: { refusedDrain: 100 } })
  admin = await g.key("inference:chat", "keys:manage")
})

describe("a body that isn't what a route reads", () => {
  const notAnObject = (got: string) => `Validation failed: : Invalid input: expected object, received ${got}`
  const NOT_JSON = "Invalid JSON payload."
  cases<[body: string, message: string]>(
    [
      ["", NOT_JSON],
      ["{", NOT_JSON],
      [`{"a":1} x`, NOT_JSON],
      [`{"a":1}{}`, NOT_JSON],
      [BOM + "{}", NOT_JSON],
      [TOO_DEEP, NOT_JSON],
      ["[1]", notAnObject("array")],
      ["null", notAnObject("null")],
      [`"[[["`, notAnObject("string")],
      ["1.5", notAnObject("number")],
      ["true", notAnObject("boolean")]
    ].map(([body, message]) => [body!, message!]),
    async (body, message) => {
      const { status, error } = await g.post("/v1/chat/completions", body, admin)
      expect([status, error.message]).toEqual([400, message])
      const management = await g.post("/_localbase/api-keys", body, admin)
      expect([management.status, management.error.code]).toEqual([400, "validation_failed"])
      expect(management.headers.get("cache-control")).toBe("no-store")
    }
  )

  test("is refused by its size, declared or sent", async () => {
    for (const [path, max] of [
      ["/v1/chat/completions", MAX_REQUEST_BYTES],
      ["/_localbase/api-keys", 64 << 10]
    ] as const) {
      const c = await dial(g)
      c.head(`POST ${path}`, `Authorization: Bearer ${admin}`, `Content-Length: ${max + 1}`)
      const { status, head } = await c.answer()
      expect([path, status, head.includes("connection: close")]).toEqual([path, 413, true])
      const undeclared = await dial(g)
      undeclared.head(`POST ${path}`, `Authorization: Bearer ${admin}`, "Transfer-Encoding: chunked")
      undeclared.write(`${(max + 2).toString(16)}\r\n"${"x".repeat(max)}"\r\n0\r\n\r\n`)
      expect((await undeclared.answer()).status).toBe(413)
    }
  })

  const fields = Schema.Struct({ action: maybe(Schema.String), a: Schema.optionalKey(Schema.Unknown) })
  test("for its fields is refused by a strict reader", () => {
    const read = bodyReader(fields)
    for (const body of [`{"action":"x","other":1}`, `{"action":1}`, `{"action":"x"} x`, "null", "[]", "{", TOO_DEEP])
      expect(read(body)).toBeUndefined()
    expect(read(`{"action":null}`)).toEqual({ action: undefined })
    expect(read(nested(9999))).toBeDefined()
    expect(bodyReader(fields, "ignore")(`{"action":"x","other":1}`)).toEqual({ action: "x" })
  })

  test("may hold only the fields an action takes", () => {
    const takes = (body: string) => onlyFields(body, "a")
    for (const body of [`{"action":"x","a":1}`, `{"action":null,"a":1}`, nested(9999)]) expect(takes(body)).toBe(true)
    for (const body of [`{"a":null}`, `{"b":1}`, "null", "[]", "{", TOO_DEEP]) expect(takes(body)).toBe(false)
  })
})

/** A guarded body that arrives as the test pushes it. */
const arriving = (limits: Partial<Limits> = {}) => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const guard = new BodyGuard(new ReadableStream({ start: (c) => void (controller = c) }), withDefaults(limits))
  const push = (text: string) => {
    if (!guard.expired) controller.enqueue(new TextEncoder().encode(text))
  }
  return { guard, push, end: () => controller.close() }
}

describe("a body's deadline", () => {
  test("comes soon until its caller is known", async () => {
    const { guard, push } = arriving({ preAuthBody: 50 })
    push("a")
    expect(await guard.read()).toBeDefined()
    for (const _ of [1, 2]) await expect(guard.read()).rejects.toBeInstanceOf(DeadlineExceeded)
    expect(guard.expired).toBe(true)
  })

  test("then only asks that it keeps moving", async () => {
    const { guard, push, end } = arriving({ preAuthBody: 60, uploadStall: 150 })
    guard.authenticated()
    for (let i = 0; i < 4; i++) {
      setTimeout(() => push("x"), 40)
      expect(await guard.read()).toBeDefined()
    }
    setTimeout(end, 40)
    expect([await guard.read(), guard.done, guard.expired]).toEqual([undefined, true, false])
  })

  test("comes in the end however well it moves", async () => {
    const { guard, push } = arriving({ preAuthBody: 1000, uploadStall: 1000, uploadTotal: 100 })
    guard.authenticated()
    const readOn = async () => {
      for (;;) {
        setTimeout(() => push("x"), 20)
        await guard.read()
      }
    }
    await expect(readOn()).rejects.toBeInstanceOf(DeadlineExceeded)
  })

  test("is the default where a limit isn't above zero", () => {
    expect(withDefaults({ preAuthBody: 5, idle: 0, uploadStall: -1 })).toEqual({ ...DEFAULT_LIMITS, preAuthBody: 5 })
  })
})

test("a body whose connection went fails every read at once, unless it had all come", async () => {
  const { guard, push } = arriving()
  push("a")
  expect(await guard.read()).toBeDefined()
  const waiting = guard.read()
  guard.connectionGone()
  await expect(waiting).rejects.toBeInstanceOf(BodyGone)
  await expect(guard.read()).rejects.toBeInstanceOf(BodyGone)
  expect(guard.done).toBe(false)

  const whole = arriving()
  whole.end()
  await whole.guard.read()
  whole.guard.connectionGone()
  expect(await whole.guard.read()).toBeUndefined()
})

const KIB = 1024
/** A body of KiB pieces, failing at failAt, and how much of it was taken. */
const counted = (size: number, limits: Partial<Limits> = {}, failAt = Infinity) => {
  let sent = 0
  const pull = (c: ReadableStreamDefaultController<Uint8Array>) => {
    if (sent >= failAt) return c.error(new Error("connection reset"))
    if (sent >= size) return c.close()
    const n = Math.min(KIB, size - sent)
    sent += n
    c.enqueue(new Uint8Array(n))
  }
  const guard = new BodyGuard(new ReadableStream({ pull }, { highWaterMark: 0 }), withDefaults(limits))
  return { guard, sent: () => sent }
}

describe("a body its handler left unread", () => {
  const MAX = MAX_POST_HANDLER_READ_BYTES
  const FAILS_AT_2K = 2 * KIB
  cases<
    [
      what: string,
      size: number,
      read: number,
      o: { chunked?: true; expects?: true; failAt?: number },
      close: boolean,
      taken: number
    ]
  >(
    [
      ["with too much left closes at once", MAX + 64 * KIB, 32 * KIB, {}, true, 32 * KIB],
      ["with little left is read through and kept", MAX + 64 * KIB, 128 * KIB, {}, false, MAX + 64 * KIB],
      ["of unknown size that ends in time is kept", MAX, 0, { chunked: true }, false, MAX],
      ["of unknown size that doesn't end closes", MAX * 2, 0, { chunked: true }, true, MAX + KIB],
      ["that fails closes", 4 * KIB, 0, { failAt: FAILS_AT_2K }, true, FAILS_AT_2K],
      ["never asked for closes without reading", 4 * KIB, 0, { expects: true }, true, 0],
      ["asked for and not all read closes without reading", 4 * KIB, KIB, { expects: true }, true, KIB],
      ["asked for and read is kept", 4 * KIB, 4 * KIB, { expects: true }, false, 4 * KIB]
    ],
    async (_what, size, read, { chunked, expects = false, failAt }, close, taken) => {
      const { guard, sent } = counted(size, {}, failAt)
      for (let got = 0; got < read;) got += (await guard.read())!.length
      const contentLength = chunked === true ? undefined : size
      expect(await Effect.runPromise(discardUnread(guard, contentLength, expects))).toEqual({ close })
      expect(sent()).toBe(taken)
    }
  )

  cases<[what: string, headers: ReadonlyArray<string>, body: string, kept: boolean]>(
    [
      ["small, over a socket", ["Content-Length: 5"], "hello", true],
      ["small and chunked, over a socket", ["Transfer-Encoding: chunked"], "5\r\nhello\r\n0\r\n\r\n", true],
      ["large, over a socket", [`Content-Length: ${MAX + KIB}`], "x".repeat(MAX + KIB), false],
      ["never asked for, over a socket", ["Content-Length: 5", "Expect: 100-continue"], "", false]
    ],
    async (_what, headers, body, kept) => {
      const c = await dial(g)
      c.head("GET /health", ...headers)
      c.write(body)
      const first = await c.answer()
      expect([first.status, first.head.includes("connection: close")]).toEqual([200, !kept])
      if (kept) c.head("GET /health")
      expect((await c.answer(1)).status).toBe(kept ? 200 : 0)
    }
  )
})

test("what is left of a refused body is read within bounds, and a slow one isn't a timeout", async () => {
  const drain = (guard: BodyGuard | undefined, headers = {}, body?: ReadableStream<Uint8Array>) =>
    Effect.runPromise(drainRefused(new Headers(headers), guard, body))
  expect(await drain(counted(100).guard)).toEqual({ close: false })
  expect(await drain(counted(100, { refusedDrainBytes: 10 }).guard)).toEqual({ close: true })
  const slow = arriving({ refusedDrain: 30 }).guard
  expect([await drain(slow), slow.expired]).toEqual([{ close: true }, false])
  expect(await drain(arriving().guard, { Expect: "100-Continue" })).toEqual({ close: true })
  const read = counted(0).guard
  await read.read()
  expect(await drain(read)).toEqual({ close: false })
  expect(await drain(undefined, {}, new Blob(["abc"]).stream())).toEqual({ close: false })
})

cases<[what: string, held: string | undefined, sent: string, matches: boolean]>(
  [
    ["the instance token", "the-token", "the-token", true],
    ["another of its length", "the-token", "the-tokex", false],
    ["a prefix of it", "the-token", "the-toke", false],
    ["nothing", "the-token", "", false],
    ["a token when nobody serves", undefined, "the-token", false],
    ["nothing when nobody serves", undefined, "", false],
    ["nothing when the owner has none", "", "", false]
  ],
  (_what, held, sent, matches) => {
    const owner = held === undefined ? undefined : ({ instanceToken: held } as Owner)
    const headers = new Headers(sent === "" ? {} : { "X-Localbase-Instance-Token": sent })
    expect(instanceTokenMatches(owner, headers)).toBe(matches)
  }
)
