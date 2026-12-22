// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Calls to this machine's own gateway go straight to it: no proxy, no redirect, and not forever. */
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import * as net from "node:net"
import { join } from "node:path"
import { client, makeFetch } from "../../src/localhttp/localhttp.ts"
import { makeAgents, nodeRequest } from "../../src/localhttp/nodeFetch.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
afterEach(undo.run)

const serve = (handler: (req: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler })
  undo.add(() => server.stop(true))
  return `http://127.0.0.1:${server.port}`
}

/** A TCP server that answers every connection with raw, or with nothing at all. */
const serveRaw = async (raw?: string) => {
  const sockets: Array<net.Socket> = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    if (raw !== undefined) socket.end(raw)
  })
  undo.add(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return (server.address() as net.AddressInfo).port
}

test("a configured proxy is passed by, in a process that has one from the start", async () => {
  const gateway = serve(() => new Response("gateway"))
  const proxy = serve(() => new Response("proxy"))
  const module = join(import.meta.dir, "../../src/localhttp/localhttp.ts")
  const answers = (request: string) => {
    const script = `import { makeFetch } from "${module}"; console.log(await (await ${request}("${gateway}")).text())`
    const env = { ...process.env, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" }
    return new Response(Bun.spawn(["bun", "-e", script], { env }).stdout).text()
  }
  expect([await answers("fetch"), await answers("makeFetch(0)")]).toEqual(["proxy\n", "gateway\n"])
})

test("a redirect comes back as it came, from a fetch and from an HTTP client", async () => {
  const gateway = serve(() => Response.redirect("http://example.com/elsewhere", 302))
  const res = await makeFetch(0)(gateway)
  expect([res.status, res.headers.get("location")]).toEqual([302, "http://example.com/elsewhere"])
  const { status } = await Effect.runPromise(Effect.flatMap(client(750), (http) => http.get(gateway)))
  expect(status).toBe(302)
})

test("the method, headers and body are sent", async () => {
  const gateway = serve(async (req) => new Response(`${req.method} ${req.headers.get("x-token")} ${await req.text()}`))
  const res = await makeFetch(0)(gateway, { method: "POST", headers: { "x-token": "t" }, body: "hi" })
  expect(await res.text()).toBe("POST t hi")
})

test("a status no Response can have comes back as sent", async () => {
  const port = await serveRaw("HTTP/1.1 600 Odd\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi")
  const res = await makeFetch(5000)(`http://127.0.0.1:${port}/`)
  expect([res.status, res.ok, await res.text()]).toEqual([600, false, "hi"])
})

test("a call takes no longer than its limit, nor does a TLS handshake", async () => {
  const began = Date.now()
  await expect(makeFetch(100)(`http://127.0.0.1:${await serveRaw()}/`)).rejects.toThrow()
  const handshake = nodeRequest({
    url: new URL(`https://127.0.0.1:${await serveRaw()}/`),
    method: "GET",
    headers: new Headers(),
    body: undefined,
    agents: makeAgents(),
    tlsTimeoutMs: 200
  })
  await expect(handshake).rejects.toThrow("net/http: TLS handshake timeout")
  expect(Date.now() - began).toBeLessThan(3000)
})
