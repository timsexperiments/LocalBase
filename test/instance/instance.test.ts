// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Talking to the gateway that owns a root: only once it proves that, and never through anyone else. */
import { expect, test } from "bun:test"
import { Duration, Effect } from "effect"
import { join } from "node:path"
import { AnswerTooLargeError, type Client, dial, encodeQuery, MAX_ANSWER } from "../../src/instance/instance.ts"
import { serveLocal, sleep } from "../effects.ts"
import { env, failure, newRoot, nonLoopbackIPv4, ok, ownedRootAt, recordingProxy } from "../service/helpers.ts"

const PROOF = { instanceId: "the-instance", rootHash: "the-root-hash" }
const IDENTITY = "/_localbase/instance"

/** A root whose gateway proves it is the owner, or fails to. Other requests are recorded and answered by `answer`. */
const owned = async (proves: boolean, answer: (request: Request) => Response | Promise<Response>) => {
  const seen: Array<{ url: URL; token: string | null; type: string | null; body: string }> = []
  const { root } = await ownedRootAt("127.0.0.1", async (request) => {
    const url = new URL(request.url)
    const token = request.headers.get("x-localbase-instance-token")
    if (url.pathname === IDENTITY && request.method === "GET") {
      return Response.json(proves && token === "the-token" ? PROOF : { instanceId: "another", rootHash: "another" })
    }
    seen.push({ url, token, type: request.headers.get("content-type"), body: await request.text() })
    return answer(request)
  })
  return { dialled: await ok(dial(root)), seen }
}

/** A client of a gateway that proves itself. */
const proven = async (answer: (request: Request) => Response | Promise<Response>) => {
  const { dialled, seen } = await owned(true, answer)
  return { client: dialled.client as Client, dialled, seen }
}

const never = async (request: Request) => {
  for (let i = 0; i < 500 && !request.signal.aborted; i++) await sleep(10)
  return new Response()
}

test("a gateway that proves it owns the root gets the instance token with each call", async () => {
  const { client, dialled, seen } = await proven(() => Response.json({ ok: true }, { status: 202 }))
  expect([dialled.state, client.owner.instanceId]).toEqual(["active", PROOF.instanceId])
  const hostile = "a b&model=other\x01"
  expect((await ok(client.get("/state", { model: [hostile] }))).decode()).toEqual({ ok: true })
  expect((await ok(client.post("/manage", { action: "cancel" }))).status).toBe(202)
  expect(seen.map((s) => [s.url.pathname, s.token])).toEqual([
    ["/state", "the-token"],
    ["/manage", "the-token"]
  ])
  expect(seen[0]!.url.searchParams.getAll("model")).toEqual([hostile])
  expect([seen[1]!.type, seen[1]!.body.trim()]).toEqual(["application/json", `{"action":"cancel"}`])
  expect(encodeQuery({ z: ["1"], a: ["x y", "&="] })).toBe("a=x+y&a=%26%3D&z=1")
})

test("a gateway that proves nothing gets no call, and a root without one has no client", async () => {
  const { dialled, seen } = await owned(false, () => new Response())
  expect([dialled.client, dialled.state === "active", dialled.detail === ""]).toEqual([undefined, false, false])
  expect(seen).toEqual([])
  expect(await ok(dial(await newRoot()))).toMatchObject({ client: undefined, state: "missing" })
})

test("an answer past the limit is refused, not read whole", async () => {
  const { client } = await proven((request) => {
    return new Response("x".repeat(MAX_ANSWER + (request.url.endsWith("/big") ? 1 : 0)))
  })
  expect(await failure(client.get("/big"))).toBeInstanceOf(AnswerTooLargeError)
  expect((await ok(client.get("/full"))).body.length).toBe(MAX_ANSWER)
})

test("a call keeps to its deadline, and says where that passed", async () => {
  const halfAnswer = () => new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) })
  const { client } = await proven((request) =>
    request.url.endsWith("/half") ? new Response(halfAnswer()) : never(request)
  )
  const began = Date.now()
  const told = async (call: ReturnType<Client["get"]>) => ((await failure(call)) as Error).message
  expect(await told(client.get("/slow", { a: ["b"] }, { timeoutMs: 100 }))).toBe(
    `GET "${client.base}/slow?a=b": timed out`
  )
  expect(await told(client.post("/half", {}, { timeoutMs: 300 }))).toBe(
    "instance: reading the gateway's answer: timed out"
  )
  expect(await failure(client.get("/slow").pipe(Effect.timeout(Duration.millis(100))))).toBeDefined()
  expect(Date.now() - began).toBeLessThan(4000)
})

test("a redirect is not followed, so the token stays here", async () => {
  let reached = 0
  const elsewhere = serveLocal(() => (reached++, new Response()))
  const { client } = await proven(() => Response.redirect(`${elsewhere.url}/caught`, 307))
  expect([(await ok(client.get("/state"))).status, reached]).toEqual([307, 0])
})

const host = nonLoopbackIPv4()
test.skipIf(host === "")("neither the proof nor a call goes through a proxy", async () => {
  const { root } = await ownedRootAt(host, (request) => {
    const { pathname } = new URL(request.url)
    if (pathname === IDENTITY) return Response.json(PROOF)
    return Response.json(pathname.startsWith("/health") ? { status: pathname === "/health" ? "ok" : "ready" } : {})
  })
  const proxy = recordingProxy()
  const child = Bun.spawn(["bun", join(import.meta.dir, "../service/probe.ts"), root.dir], {
    env: { ...process.env, ...env, HTTP_PROXY: proxy.url, http_proxy: proxy.url, NO_PROXY: "", no_proxy: "" },
    stdout: "pipe",
    stderr: "pipe"
  })
  const out = await new Response(child.stdout).text()
  expect([await child.exited, await new Response(child.stderr).text()]).toEqual([0, ""])
  expect(out).toContain('"called":200')
  expect(proxy.seen).toEqual([])
})
