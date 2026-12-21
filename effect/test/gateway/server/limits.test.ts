// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * limits_test.go: what a slow, silent or refused client can hold, through the whole gateway on a
 * real socket: body deadlines before and after authentication, the drain of a refused body, and an
 * answer that outlives them all.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { connect, type Socket } from "node:net"
import { type BrowserAccess, registration } from "../../../src/auth/access.ts"
import { Browser, SESSION_COOKIE } from "../../../src/auth/browser.ts"
import { createSession } from "../../../src/auth/users.ts"
import type { AuthRequest } from "../../../src/auth/web.ts"
import { DEFAULT_LIMITS, type Limits } from "../../../src/gateway/httpx/limits.ts"
import { CurrentExchange, type Config as GatewayConfig, type Server } from "../../../src/gateway/server.ts"
import { CHAT_MODEL, type Gateway, newGateway, type Options, raw, waitFor } from "../gatewaytest.ts"

interface LimitsGateway {
  readonly g: Gateway
  /** inference:chat */
  readonly key: string
  /** every permission */
  readonly all: string
  readonly noScopes: string
  bodyRead: number
}

const newLimitsGateway = async (
  limits: Partial<Limits>,
  more: Omit<Options, "fake" | "limits" | "onBodyRead"> = {}
): Promise<LimitsGateway> => {
  const out = { bodyRead: 0 } as { bodyRead: number }
  const g = await newGateway({ ...more, fake: true, limits, onBodyRead: (n) => (out.bodyRead += n) })
  const key = await g.key("inference:chat")
  const all = await g.key(
    "inference:chat",
    "inference:embeddings",
    "inference:decision",
    "inference:transcription",
    "models:read"
  )
  const noScopes = await g.key()
  return Object.assign(out, { g, key, all, noScopes })
}

interface Conn {
  readonly sock: Socket
  /** Everything received so far. */
  text(): string
  /** Whether the server has closed (or the socket ended). */
  closed(): boolean
}

const dial = (g: Gateway): Promise<Conn> =>
  new Promise((resolve, reject) => {
    let text = ""
    let closed = false
    const sock = connect({ host: "127.0.0.1", port: g.listening.port }, () =>
      resolve({ sock, text: () => text, closed: () => closed })
    )
    sock.on("data", (c: Buffer) => (text += c.toString("latin1")))
    sock.on("end", () => (closed = true))
    sock.on("close", () => (closed = true))
    sock.on("error", (e) => (closed ? undefined : reject(e)))
  })

const statusOf = (text: string): number => {
  const line = text.slice(0, text.indexOf("\r\n"))
  return line === "" ? 0 : Number(line.split(" ")[1] ?? 0)
}

/** served: how a connection ended up within ms: the status it was answered with (0 for none) and whether it was closed. */
const served = async (c: Conn, ms: number) => {
  await waitFor(ms, () => c.closed())
  return { status: statusOf(c.text()), closed: c.closed() }
}

/** The first response's status line, once it arrives within ms. */
const firstStatus = async (c: Conn, ms: number) => {
  await waitFor(ms, () => c.text().includes("\r\n") || c.closed())
  return statusOf(c.text())
}

/** The first response, head and body, once its headers arrive within ms. */
const firstResponse = async (c: Conn, ms: number) => {
  await waitFor(ms, () => c.text().includes("\r\n\r\n") || c.closed())
  const text = c.text()
  const split = text.indexOf("\r\n\r\n")
  const head = text.slice(0, split).toLowerCase()
  return { status: statusOf(text), close: head.includes("connection: close"), head, rest: text.slice(split + 4) }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** paddedChat: a valid request padded with whitespace to size bytes. */
const paddedChat = (content: string, size: number): string => {
  const b = JSON.stringify({ model: CHAT_MODEL, messages: [{ role: "user", content }] })
  return b.length < size ? b + " ".repeat(size - b.length) : b
}

/** throttled: a body sent in pieces, a gap apart, like a phone on a slow link. */
const throttled = (body: string, pieces: number, gapMs: number): ReadableStream<Uint8Array> => {
  const bytes = new TextEncoder().encode(body)
  const size = Math.floor(bytes.length / pieces) + 1
  let at = 0
  return new ReadableStream({
    pull: async (c) => {
      if (at >= bytes.length) return c.close()
      if (at > 0) await sleep(gapMs)
      c.enqueue(bytes.subarray(at, at + size))
      at += size
    }
  })
}

// A client that declares a body and never sends it holds nothing for long, and is answered without
// waiting for its deadline.
describe("an unsent body cannot hold a connection", async () => {
  const cases: ReadonlyArray<readonly [string, string, number, number]> = [
    [
      "guarded route, large body",
      "POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000\r\n\r\n",
      401,
      0
    ],
    [
      "guarded route, small body",
      "POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n",
      401,
      0
    ],
    ["public route", "POST /health HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n", 405, 0],
    ["browser layer", "POST /app/logout HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n", 401, 0],
    ["admin route", "POST /_localbase/api-keys HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n", 401, 408],
    ["chunked body", "POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n", 401, 0],
    ["partial headers", "GET /health HTTP/1.1\r\nHost: x\r\n", 0, 0],
    ["idle after a request", "GET /health HTTP/1.1\r\nHost: x\r\n\r\n", 200, 0]
  ]
  test.each(cases)("%s", async (_name, request, status, also) => {
    const l = await newLimitsGateway({ preAuthBody: 300, refusedDrain: 100, readHeader: 300, idle: 300 })
    const c = await dial(l.g)
    c.sock.write(request)
    const got = await served(c, 5000)
    expect(got.closed).toBe(true)
    expect(got.status === status || (also !== 0 && got.status === also)).toBe(true)
  })
})

// A refusal does not wait out the body deadline: it answers at once when it has not read the body,
// or within the drain's own short window.
test("refusals answer promptly", async () => {
  const l = await newLimitsGateway({ preAuthBody: 10_000, refusedDrain: 100 })
  for (const request of [
    "POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n",
    "POST /app/logout HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n"
  ]) {
    const c = await dial(l.g)
    c.sock.write(request)
    expect([request, await firstStatus(c, 2000)]).toEqual([request, 401])
    c.sock.destroy()
  }
})

// A refused upload is read only up to its own small cap, however much is coming.
describe("a refused upload is not read whole", () => {
  test.each([
    ["no credential", false, 401],
    ["no permission", true, 403]
  ] as const)("%s", async (_name, withKey, status) => {
    const l = await newLimitsGateway({ refusedDrainBytes: 64 << 10, refusedDrain: 500 })
    const c = await dial(l.g)
    const size = 64 << 20
    const header = withKey ? `Authorization: Bearer ${l.noScopes}\r\n` : ""
    c.sock.write(`POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\n${header}Content-Length: ${size}\r\n\r\n`)
    // Keep sending, as a client uploading a file does.
    const chunk = Buffer.alloc(1 << 16)
    let sent = 0
    const pump = () => {
      while (sent < size && !c.closed()) {
        sent += chunk.length
        if (!c.sock.write(chunk)) return void c.sock.once("drain", pump)
      }
    }
    c.sock.on("error", () => {})
    pump()
    const r = await firstResponse(c, 5000)
    expect([r.status, r.close]).toEqual([status, true])
    // What the server's own buffers took is small; the point is it is not 64 MiB.
    expect(l.bodyRead).toBeLessThanOrEqual(2 << 20)
    c.sock.destroy()
  })
})

// A small refused body is read whole, so the client keeps its connection.
test("a small refused body keeps the connection", async () => {
  const l = await newLimitsGateway({})
  const c = await dial(l.g)
  for (let i = 0; i < 2; i++) {
    const before = c.text().length
    c.sock.write("POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhello")
    await waitFor(5000, () => /\r\n\r\n[\s\S]*\}/.test(c.text().slice(before)) || c.closed())
    const text = c.text().slice(before)
    expect([i, statusOf(text), text.toLowerCase().includes("connection: close"), c.closed()]).toEqual([
      i,
      401,
      false,
      false
    ])
  }
  c.sock.destroy()
})

// A client waiting for permission to send is refused without being asked to send.
test("a refusal does not ask for the body", async () => {
  const l = await newLimitsGateway({})
  const c = await dial(l.g)
  c.sock.write(
    "POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 1000000\r\n\r\n"
  )
  expect(await firstStatus(c, 5000)).toBe(401)
  c.sock.destroy()
})

// An authenticated upload may take far longer than the pre-authentication deadline, as long as it
// keeps moving: a real one is 25 MiB at 0.5 Mbit/s, scaled here.
test("a slow authenticated upload survives", async () => {
  const l = await newLimitsGateway({ preAuthBody: 150, uploadStall: 500 })
  const start = Date.now()
  const res = await l.g.fetch("/v1/chat/completions", {
    method: "POST",
    token: l.key,
    headers: { "Content-Type": "application/json" },
    body: throttled(paddedChat("fake:reply received", 4 << 20), 20, 60),
    duplex: "half"
  })
  const out = await res.text()
  expect([res.status, out.includes("received")]).toEqual([200, true])
  expect(Date.now() - start).toBeGreaterThanOrEqual(5 * 150)
})

// An upload that stops moving is cut, and one that never ends is cut at the total.
test("a stalled upload is cut", async () => {
  const l = await newLimitsGateway({ preAuthBody: 150, uploadStall: 300, refusedDrain: 50 })
  const c = await dial(l.g)
  c.sock.write(
    `POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${l.key}\r\nContent-Length: 100000\r\n\r\n{`
  )
  const start = Date.now()
  const got = await served(c, 5000)
  expect(got).toEqual({ status: 408, closed: true })
  expect(Date.now() - start).toBeGreaterThanOrEqual(250)
})

// The 408 is the same on every route that reads a body, whatever the handler made of the failed
// read, and it says what happened.
test("a stalled body is a timeout everywhere", async () => {
  const l = await newLimitsGateway({ preAuthBody: 300, uploadStall: 200, refusedDrain: 50 })
  for (const path of ["/v1/chat/completions", "/v1/embeddings"]) {
    const key = path === "/v1/chat/completions" ? l.key : l.all
    const c = await dial(l.g)
    c.sock.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\nContent-Length: 100000\r\n\r\n{`)
    await waitFor(5000, () => c.closed())
    const r = await firstResponse(c, 0)
    expect([path, r.status, r.close, r.rest]).toEqual([path, 408, true, expect.stringContaining(`"request_timeout"`)])
  }
  expect(
    await waitFor(2000, () => l.g.logs.events("http.request").some((e) => e.ann["error_code"] === "request_timeout"))
  ).toBe(true)
})

// Only a deadline is a timeout: a client that goes away mid-upload stays a 499.
test("a client that leaves is not a timeout", async () => {
  const l = await newLimitsGateway({})
  const c = await dial(l.g)
  c.sock.write(
    `POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${l.key}\r\nContent-Length: 100000\r\n\r\n{`
  )
  await sleep(100)
  c.sock.destroy()
  const requests = () => l.g.logs.events("http.request")
  expect(await waitFor(5000, () => requests().some((e) => e.ann["http.status"] === 499))).toBe(true)
  expect(requests().some((e) => e.ann["error_code"] === "request_timeout")).toBe(false)
}, 15_000)

test("the upload total is bounded", async () => {
  const l = await newLimitsGateway({ uploadStall: 300, uploadTotal: 500, refusedDrain: 50 })
  const c = await dial(l.g)
  c.sock.write(
    `POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${l.key}\r\nContent-Length: 100000\r\n\r\n`
  )
  c.sock.on("error", () => {})
  const trickle = setInterval(() => {
    if (!c.closed()) c.sock.write(" ") // keeps moving for far longer than the total
  }, 50)
  const status = await firstStatus(c, 3000)
  clearInterval(trickle)
  expect(status).toBe(408)
  c.sock.destroy()
})

// A long response outlives every body deadline: the deadline ends with the body.
test("a long stream survives the deadlines", async () => {
  const l = await newLimitsGateway({ preAuthBody: 100, uploadStall: 150 })
  const start = Date.now()
  const res = await l.g.fetch("/v1/chat/completions", {
    method: "POST",
    token: l.key,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: CHAT_MODEL, stream: true, messages: [{ role: "user", content: "fake:slow 24" }] })
  })
  const out = await res.text()
  expect([res.status, out.includes("[DONE]")]).toEqual([200, true])
  expect(Date.now() - start).toBeGreaterThanOrEqual(4 * 150)
})

// Authenticating once the body has arrived starts no deadline that could cancel the request.
test("authenticating after the body sets no deadline", async () => {
  const ref: { server?: Server } = {}
  const l = await newLimitsGateway(
    { preAuthBody: 100, uploadStall: 100 },
    pageGateway("models:read", (r) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => readAll(r))
        yield* ref.server!.access.principal(r)
        const signal = (yield* CurrentExchange)?.signal
        const cancelled = yield* Effect.promise(
          () =>
            new Promise<boolean>((resolve) => {
              const t = setTimeout(() => resolve(false), 500)
              signal?.addEventListener("abort", () => {
                clearTimeout(t)
                resolve(true)
              })
            })
        )
        return new Response(null, { status: cancelled ? 500 : 200 })
      })
    )
  )
  ref.server = l.g.server
  const r = await upload(l, "/app/upload", { Cookie: await uploadSession(l) }, "short", 1, 0)
  expect(r.status).toBe(200)
})

// Draining a refused body is bounded by its own window, even for a known caller whose body keeps
// arriving a little at a time.
test("a drain is not extended by trickling", async () => {
  const l = await newLimitsGateway({ refusedDrain: 200, uploadStall: 5000 })
  const c = await dial(l.g)
  c.sock.on("error", () => {})
  c.sock.write(
    `POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${l.noScopes}\r\nContent-Length: 100000\r\n\r\n`
  )
  let n = 0
  const trickle = setInterval(() => {
    if (n++ >= 100 || c.closed()) return clearInterval(trickle)
    c.sock.write(" ")
  }, 20)
  const start = Date.now()
  const status = await firstStatus(c, 3000)
  const elapsed = Date.now() - start
  clearInterval(trickle)
  c.sock.destroy()
  expect(status).toBe(403)
  expect(elapsed).toBeLessThanOrEqual(1000)
})

/** uploadSession: a browser session's cookie for the "owner" account. */
const uploadSession = async (l: LimitsGateway): Promise<string> => {
  const token = await Effect.runPromise(
    createSession(l.g.store, "owner", { issuer: "https://idp.example", subject: "s", verifiedEmail: "" })
  )
  return `${SESSION_COOKIE}=${token}`
}

/** limitsAccess: browser sign-in at https://lb.example, through one OIDC provider, granting perms. */
const limitsAccess = (...perms: Array<string>): BrowserAccess => ({
  origin: "https://lb.example",
  permissions: perms,
  provider: {
    kind: "direct",
    teamDomain: "",
    audience: "",
    registrations: [
      registration({
        kind: "oidc",
        id: "idp",
        name: "IdP",
        issuer: "https://idp.example",
        clientId: "c",
        clientAuthentication: { kind: "none", clientSecret: "" }
      })
    ]
  }
})

/** The gateway with browser sign-in granting perms, and a UI that is page. */
const pageGateway = (
  perms: string,
  page?: (r: AuthRequest) => Effect.Effect<Response>
): Omit<Options, "fake" | "limits" | "onBodyRead"> => ({
  configure: async ({ root, store }) => {
    const out: Partial<GatewayConfig> = { browser: new Browser(store, root.dir, limitsAccess(perms)) }
    return page === undefined ? out : { ...out, ui: (r: AuthRequest) => page(r) }
  }
})

/** Reads a request's whole body, and how much of it there was. */
const readAll = async (r: AuthRequest): Promise<number> => {
  const body = r.body
  if (body === undefined || body === null) return 0
  if (!(body instanceof ReadableStream)) return typeof body === "string" ? Buffer.byteLength(body) : body.length
  let n = 0
  const reader = body.getReader()
  for (;;) {
    const c = await reader.read()
    if (c.done) return n
    n += c.value.length
  }
}

/**
 * Sends a POST to lb.example's path over a socket, its body in pieces gapMs apart (throttled), and
 * reads the answer to the end.
 */
const upload = async (
  l: LimitsGateway,
  path: string,
  headers: Record<string, string>,
  body: string,
  pieces: number,
  gapMs: number
) => {
  const c = await dial(l.g)
  c.sock.on("error", () => {})
  let head = `POST ${path} HTTP/1.1\r\nHost: lb.example\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`
  for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`
  c.sock.write(head + "\r\n")
  const bytes = Buffer.from(body)
  const size = Math.floor(bytes.length / pieces) + 1
  for (let at = 0; at < bytes.length && !c.closed(); at += size) {
    if (at > 0) await sleep(gapMs)
    c.sock.write(bytes.subarray(at, at + size))
  }
  await waitFor(20_000, () => c.closed())
  const text = c.text()
  return { status: statusOf(text), body: text.slice(text.indexOf("\r\n\r\n") + 4) }
}

// A browser session gets the same budget through /app/api, as a key does.
test("a slow upload from a browser session", async () => {
  const l = await newLimitsGateway({ preAuthBody: 150, uploadStall: 500 }, pageGateway("inference:chat"))
  const r = await upload(
    l,
    "/app/api/v1/chat/completions",
    {
      Cookie: await uploadSession(l),
      "Content-Type": "application/json",
      Origin: "https://lb.example",
      "Sec-Fetch-Site": "same-origin",
      "X-Localbase-Ui": "1"
    },
    paddedChat("fake:reply received", 1 << 20),
    12,
    60
  )
  expect([r.status, r.body.includes("received")]).toEqual([200, true])
})

// And through a UI page, whose handler asks who the caller is before reading.
test("a slow upload to a page", async () => {
  const ref: { server?: Server; read: number } = { read: -1 }
  const l = await newLimitsGateway(
    { preAuthBody: 150, uploadStall: 500 },
    pageGateway("models:read", (r) =>
      Effect.gen(function* () {
        const p = yield* ref.server!.access.principal(r)
        if (p === undefined) return new Response(null, { status: 401 })
        const n = yield* Effect.promise(() => readAll(r).catch(() => -1))
        ref.read = n
        return new Response(null, { status: n < 0 ? 400 : 200 })
      })
    )
  )
  ref.server = l.g.server
  const body = "x".repeat(1 << 20)
  const r = await upload(l, "/app/upload", { Cookie: await uploadSession(l) }, body, 12, 60)
  expect([r.status, ref.read]).toEqual([200, body.length])
})

// --no-auth has no credential to wait for: the budget applies from the start.
test("a slow upload without authentication", async () => {
  const l = await newLimitsGateway({ preAuthBody: 150, uploadStall: 500 }, { noAuth: true })
  const start = Date.now()
  const res = await l.g.fetch("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: throttled(paddedChat("fake:reply received", 1 << 20), 12, 60),
    duplex: "half"
  })
  const out = await res.text()
  expect([res.status, out.includes("received")]).toEqual([200, true])
  expect(Date.now() - start).toBeGreaterThanOrEqual(150)
})

// A gateway that sets no limits serves with the defaults: the header deadlines, the idle time and the
// header size reach the listener.
test("the default limits reach the server", async () => {
  const g = await newGateway({})
  expect(g.server.limits).toEqual(DEFAULT_LIMITS)
  expect(DEFAULT_LIMITS.readHeader).toBeGreaterThan(0)
  expect(DEFAULT_LIMITS.idle).toBeGreaterThan(0)
  expect(DEFAULT_LIMITS.refusedDrainBytes).toBeLessThanOrEqual(1 << 20)
  // The header size is the listener's: a little under it is served, well over it is refused.
  const under = await raw(g.listening.port, "GET", "/health", {
    "X-Pad": "a".repeat(DEFAULT_LIMITS.maxHeaderBytes - 1024)
  })
  expect(under.status).toBe(200)
  const over = await raw(g.listening.port, "GET", "/health", {
    "X-Pad": "a".repeat(DEFAULT_LIMITS.maxHeaderBytes + 8192)
  })
  expect(over.status).toBe(431)
})
