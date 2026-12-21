// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/localhttp has no Go tests; these check what its comment promises.
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import * as net from "node:net"
import { client, makeFetch, MAX_ANSWER } from "../../src/localhttp/localhttp.ts"
import { makeAgents, nodeRequest } from "../../src/localhttp/nodeFetch.ts"

let proxied = 0
const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (proxied++, new Response("proxy")) })
const gateway = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    const path = new URL(req.url).pathname
    if (path === "/redirect") return Response.redirect("http://example.com/elsewhere", 302)
    if (path === "/slow") {
      await Bun.sleep(2000)
      return new Response("late")
    }
    if (path === "/echo") return new Response(`${req.method} ${req.headers.get("x-token")} ${await req.text()}`)
    return new Response("gateway")
  }
})
const base = `http://127.0.0.1:${gateway.port}`
afterAll(() => {
  proxy.stop(true)
  gateway.stop(true)
})

test("no proxy, even when one is configured", async () => {
  const saved = process.env.HTTP_PROXY
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.port}`
  try {
    const res = await makeFetch(0)(`${base}/health`)
    expect(await res.text()).toBe("gateway")
    expect(proxied).toBe(0)
  } finally {
    if (saved === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = saved
  }
})

test("no redirect: the 3xx comes back as it came", async () => {
  const res = await makeFetch(0)(`${base}/redirect`)
  expect(res.status).toBe(302)
  expect(res.headers.get("location")).toBe("http://example.com/elsewhere")
})

test("method, headers and body are sent", async () => {
  const res = await makeFetch(0)(`${base}/echo`, { method: "POST", headers: { "x-token": "t" }, body: "hi" })
  expect(await res.text()).toBe("POST t hi")
})

test("the timeout covers the whole call", async () => {
  const began = Date.now()
  const err = await makeFetch(100)(`${base}/slow`).then(
    () => undefined,
    (e: unknown) => e
  )
  expect(err).toBeDefined()
  expect(Date.now() - began).toBeLessThan(1500)
})

test("as an HttpClient", async () => {
  const text = await Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* client(750)
      const res = yield* http.get(`${base}/health`)
      return yield* res.text
    })
  )
  expect(text).toBe("gateway")
  const status = await Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* client(750)
      return (yield* http.get(`${base}/redirect`)).status
    })
  )
  expect(status).toBe(302)
  expect(MAX_ANSWER).toBe(1 << 20)
})

/** A TCP server that answers every connection with raw, or with nothing at all. */
const rawServer = async (raw: string | undefined) => {
  const sockets: Array<net.Socket> = []
  const srv = net.createServer((sock) => {
    sockets.push(sock)
    if (raw !== undefined) sock.end(raw)
  })
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve))
  const port = (srv.address() as net.AddressInfo).port
  return {
    port,
    close: () => {
      for (const s of sockets) s.destroy()
      srv.close()
    }
  }
}

// net/http takes any three-digit status; so does this client.
test("a status outside 200-599 comes back as sent", async () => {
  const srv = await rawServer("HTTP/1.1 600 Odd\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi")
  try {
    const res = await makeFetch(5000)(`http://127.0.0.1:${srv.port}/`)
    expect(res.status).toBe(600)
    expect(res.ok).toBe(false)
    expect(await res.text()).toBe("hi")
  } finally {
    srv.close()
  }
})

// Go's transport gives a TLS handshake 10 seconds (here shortened) after the dial.
test("a TLS handshake that never finishes times out", async () => {
  const srv = await rawServer(undefined)
  try {
    const err = await nodeRequest({
      url: new URL(`https://127.0.0.1:${srv.port}/`),
      method: "GET",
      headers: new Headers(),
      body: undefined,
      agents: makeAgents(),
      tlsTimeoutMs: 200
    }).then(
      () => undefined,
      (e: unknown) => e
    )
    expect(String(err)).toContain("net/http: TLS handshake timeout")
  } finally {
    srv.close()
  }
})
