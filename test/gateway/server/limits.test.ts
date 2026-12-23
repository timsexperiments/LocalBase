// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a slow, silent or refused client can hold, through the whole gateway. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { AuthRequest } from "../../../src/auth/web.ts"
import { DEFAULT_LIMITS, type Limits } from "../../../src/gateway/httpx/limits.ts"
import { CurrentExchange, type Server } from "../../../src/gateway/server.ts"
import { chatBody, type Gateway, newGateway, type Options, raw, SIGN_IN_HOST, waitFor } from "../gatewaytest.ts"
import { dial } from "../socket.ts"

const CHAT = "POST /v1/chat/completions"
const LARGE = "Content-Length: 100000"

const limited = async (limits: Partial<Limits>, more: Options = {}) => {
  let read = 0
  const g = await newGateway({ fake: true, limits, onBodyRead: (n) => void (read += n), ...more })
  const bearer = async (...scopes: Array<string>) => "Authorization: Bearer " + (await g.key(...scopes))
  return { g, bearer, bodyRead: () => read }
}

describe("a client that sends part of a request holds nothing for long", () => {
  test.each([
    ["a guarded route", CHAT, ["Content-Length: 1000000"], "", [401]],
    ["a chunked body", CHAT, ["Transfer-Encoding: chunked"], "", [401]],
    ["a public route", "POST /health", ["Content-Length: 100"], "", [405]],
    ["the browser's layer", "POST /app/logout", ["Content-Length: 100"], "", [401]],
    ["an administration route", "POST /_localbase/api-keys", ["Content-Length: 100"], "", [401, 408]],
    ["idle after a request", "GET /health", [], "", [200]]
  ] as const)("%s", async (_name, line, headers, body, statuses) => {
    const { g } = await limited({ preAuthBody: 300, refusedDrain: 100, readHeader: 300, idle: 300 })
    const c = await dial(g)
    c.head(line, ...headers)
    c.write(body)
    expect(statuses as ReadonlyArray<number>).toContain((await c.answer()).status)
    expect(await waitFor(5000, c.closed)).toBe(true)
  })

  test("half a head", async () => {
    const { g } = await limited({ readHeader: 300 })
    const c = await dial(g)
    c.write("GET /health HTTP/1.1\r\nHost: x\r\n")
    expect(await waitFor(5000, c.closed)).toBe(true)
    expect(c.text()).toBe("")
  })
})

describe("a refusal", () => {
  test.each([CHAT, "POST /app/logout"])("of %s doesn't wait for the body or ask for it", async (line) => {
    const { g } = await limited({ preAuthBody: 10_000, refusedDrain: 100 })
    const c = await dial(g)
    c.head(line, LARGE, "Expect: 100-continue")
    expect((await c.answer(0, 2000)).status).toBe(401)
  })

  test.each([
    ["no credential", false, 401],
    ["no permission", true, 403]
  ] as const)("for %s reads a large upload only up to its own cap", async (_name, withKey, status) => {
    const { g, bearer, bodyRead } = await limited({ refusedDrainBytes: 64 << 10, refusedDrain: 500 })
    const c = await dial(g)
    c.head(CHAT, ...(withKey ? [await bearer()] : []), `Content-Length: ${64 << 20}`)
    c.pump(64 << 20)
    const r = await c.answer()
    expect([r.status, r.head.includes("connection: close")]).toEqual([status, true])
    expect(bodyRead()).toBeLessThanOrEqual(2 << 20)
  })

  test("reads a small body whole, so the connection stays", async () => {
    const { g } = await limited({})
    const c = await dial(g)
    for (const n of [0, 1]) {
      c.head(CHAT, "Content-Length: 5")
      c.write("hello")
      const r = await c.answer(n)
      expect([r.status, r.head.includes("connection: close"), c.closed()]).toEqual([401, false, false])
    }
  })

  test("drains for its own time, however slowly the body keeps coming", async () => {
    const { g, bearer } = await limited({ refusedDrain: 200, uploadStall: 5000 })
    const c = await dial(g)
    c.head(CHAT, await bearer(), LARGE)
    c.trickle(" ", 20)
    expect((await c.answer(0, 1000)).status).toBe(403)
  })
})

describe("an upload", () => {
  const PRE_AUTH = 150
  const slowly = (body: string, pieces = 12, gapMs = 50): ReadableStream<Uint8Array> => {
    const bytes = new TextEncoder().encode(body)
    const size = Math.ceil(bytes.length / pieces)
    let at = 0
    return new ReadableStream({
      pull: async (c) => {
        if (at >= bytes.length) return c.close()
        if (at > 0) await Bun.sleep(gapMs)
        c.enqueue(bytes.subarray(at, (at += size)))
      }
    })
  }
  const readWhole = async (r: AuthRequest) =>
    r.body instanceof ReadableStream ? (await new Response(r.body).arrayBuffer()).byteLength : 0
  /** A page that asks who the caller is, and reads the body before or after. */
  const uploadPage = (authenticateFirst: boolean) => {
    const page: { server?: Server } = {}
    const ui = (r: AuthRequest) =>
      Effect.gen(function* () {
        const who = page.server!.access.principal(r)
        if (authenticateFirst) yield* who
        const size = yield* Effect.promise(() => readWhole(r))
        if (!authenticateFirst) yield* who
        const signal = (yield* CurrentExchange)?.signal
        if (!authenticateFirst) yield* Effect.sleep("400 millis")
        return new Response(signal?.aborted === true ? "cancelled" : `read ${size}`)
      })
    return { page, ui }
  }
  const padded = chatBody("fake:reply received").padEnd(1 << 20)

  test.each(["key", "no-auth", "session", "page"])("that is slow but moving is taken (%s)", async (as) => {
    const { page, ui } = uploadPage(true)
    const { g } = await limited(
      { preAuthBody: PRE_AUTH, uploadStall: 500 },
      as === "no-auth" ? { noAuth: true } : { signIn: ["inference:chat"], ...(as === "page" ? { ui } : {}) }
    )
    page.server = g.server
    const signedIn = async () => ({ ...(await g.session()), Host: SIGN_IN_HOST })
    const token = as === "key" ? { Authorization: "Bearer " + (await g.key("inference:chat")) } : {}
    const headers: Record<string, string> = as === "session" || as === "page" ? await signedIn() : token
    const paths: Record<string, string> = { session: "/app/api/v1/chat/completions", page: "/app/upload" }
    const start = Date.now()
    const res = await g.fetch(paths[as] ?? "/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: slowly(padded),
      duplex: "half"
    })
    expect([res.status, await res.text()]).toEqual([
      200,
      expect.stringContaining(as === "page" ? `read ${padded.length}` : "received")
    ])
    expect(Date.now() - start).toBeGreaterThanOrEqual(3 * PRE_AUTH)
  })

  test("that has arrived starts no deadline when its caller is looked up", async () => {
    const { page, ui } = uploadPage(false)
    const { g } = await limited({ preAuthBody: 100, uploadStall: 100 }, { signIn: ["models:read"], ui })
    page.server = g.server
    const r = await g.send("POST", "/app/upload", {
      headers: { ...(await g.session()), Host: SIGN_IN_HOST },
      body: "short"
    })
    expect([r.status, r.body]).toEqual([200, "read 5"])
  })

  test.each([
    ["chat/completions", "inference:chat"],
    ["embeddings", "inference:embeddings"]
  ])("that stops moving is a timeout on /v1/%s", async (route, scope) => {
    const { g, bearer } = await limited({ preAuthBody: 300, uploadStall: 200, refusedDrain: 50 })
    const c = await dial(g)
    const start = Date.now()
    c.head(`POST /v1/${route}`, await bearer(scope), LARGE)
    c.write("{")
    const r = await c.answer()
    expect([r.status, r.head.includes("connection: close"), r.body]).toEqual([
      408,
      true,
      expect.stringContaining(`"request_timeout"`)
    ])
    expect(Date.now() - start).toBeGreaterThanOrEqual(150)
    const logged = () => g.logs.events("http.request").some((e) => e.ann["error_code"] === "request_timeout")
    expect(await waitFor(2000, logged)).toBe(true)
  })

  test("that never ends is cut at the total", async () => {
    const { g, bearer } = await limited({ uploadStall: 300, uploadTotal: 500, refusedDrain: 50 })
    const c = await dial(g)
    c.head(CHAT, await bearer("inference:chat"), LARGE)
    c.trickle(" ", 50)
    expect((await c.answer(0, 3000)).status).toBe(408)
  })

  test("whose client leaves is a 499, not a timeout", async () => {
    const { g, bearer } = await limited({})
    const c = await dial(g)
    c.head(CHAT, await bearer("inference:chat"), LARGE)
    c.write("{")
    await Bun.sleep(100)
    c.close()
    const requests = () => g.logs.events("http.request").map((e) => [e.ann["http.status"], e.ann["error_code"]])
    expect(await waitFor(5000, () => requests().length > 0)).toBe(true)
    expect(requests()[0]?.[0]).toBe(499)
    expect(requests()[0]?.[1]).not.toBe("request_timeout")
  })
})

test("a long answer outlives every body deadline", async () => {
  const { g } = await limited({ preAuthBody: 100, uploadStall: 150 }, { noAuth: true })
  const start = Date.now()
  expect((await g.chat("fake:slow 24", { stream: true })).body).toContain("[DONE]")
  expect(Date.now() - start).toBeGreaterThanOrEqual(4 * 150)
})

test("a gateway that sets no limits has them, and the header size reaches the listener", async () => {
  const g: Gateway = await newGateway()
  expect(g.server.limits).toEqual(DEFAULT_LIMITS)
  for (const ms of [DEFAULT_LIMITS.readHeader, DEFAULT_LIMITS.idle]) expect(ms).toBeGreaterThan(0)
  const padding = (n: number) => ({ "X-Pad": "a".repeat(DEFAULT_LIMITS.maxHeaderBytes + n) })
  expect((await raw(g.listening.port, "GET", "/health", padding(-1024))).status).toBe(200)
  expect((await raw(g.listening.port, "GET", "/health", padding(8192))).status).toBe(431)
})
