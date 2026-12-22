// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Duration, Effect } from "effect"
import { join } from "node:path"
import {
  type Answer,
  AnswerTooLargeError,
  type Client,
  dial,
  encodeQuery,
  MAX_ANSWER
} from "../../src/instance/instance.ts"
import { env, failure, newRoot, nonLoopbackIPv4, ok, ownedRootAt, recordingProxy } from "../service/helpers.ts"

interface Seen {
  readonly path: string
  readonly query: URLSearchParams
  readonly token: string
  readonly contentType: string
  readonly body: string
}

/**
 * A root owned by a fake gateway with this test's live PID. proven says whether it answers the
 * identity check with that owner's id and root hash; every other request is recorded and answered
 * by handler.
 */
const ownedRoot = async (proven: boolean, handler: (req: Request) => Response | Promise<Response>) => {
  const seen: Array<Seen> = []
  const { root } = await ownedRootAt("127.0.0.1", async (req) => {
    const u = new URL(req.url)
    if (u.pathname === "/_localbase/instance" && req.method === "GET") {
      const yes = proven && req.headers.get("x-localbase-instance-token") === "the-token"
      return Response.json(
        yes
          ? { instanceId: "the-instance", rootHash: "the-root-hash" }
          : { instanceId: "someone-else", rootHash: "not-this-root" }
      )
    }
    seen.push({
      path: u.pathname,
      query: u.searchParams,
      token: req.headers.get("x-localbase-instance-token") ?? "",
      contentType: req.headers.get("content-type") ?? "",
      body: await req.text()
    })
    return handler(req)
  })
  return { root, seen }
}

const client = async (root: Parameters<typeof dial>[0]): Promise<Client> => {
  const d = await ok(dial(root))
  if (d.client === undefined) throw new Error(`no client: ${d.state} ${d.detail}`)
  return d.client
}

const decoded = (a: Answer) => a.decode()
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

// A gateway that proves it is the root's gets a client, and every call carries the instance token.
test("dial a proven gateway", async () => {
  const { root, seen } = await ownedRoot(true, () => Response.json({ ok: true }))
  const d = await ok(dial(root))
  expect(d.state).toBe("active")
  expect(d.client?.owner.instanceId).toBe("the-instance")
  const a = await ok(d.client!.get("/_localbase/placement-state"))
  expect(a.status).toBe(200)
  expect(decoded(a)).toEqual({ ok: true })
  expect(seen.map((s) => s.token)).toEqual(["the-token"])
})

// A gateway that doesn't prove it is the root's gets no client and no call: only the identity
// check reaches it.
test("dial refuses an unproven gateway", async () => {
  const { root, seen } = await ownedRoot(false, () => new Response())
  const d = await ok(dial(root))
  expect(d.client).toBeUndefined()
  expect(d.state).not.toBe("active")
  expect(d.detail).not.toBe("")
  expect(seen).toEqual([])
})

// With no owner record, there is no gateway to dial.
test("dial with no gateway", async () => {
  const d = await ok(dial(await newRoot()))
  expect([d.client, d.state]).toEqual([undefined, "missing"])
})

// A query value is encoded, so one with &, a space or a control byte can't change the URL.
test("a query value cannot change the URL", async () => {
  const { root, seen } = await ownedRoot(true, () => Response.json({}))
  const c = await client(root)
  const id = "a b&model=other\x01"
  expect(await failure(c.get("/_localbase/placement-state", { model: [id] }))).toBeUndefined()
  expect(seen.length).toBe(1)
  expect(seen[0]?.query.getAll("model")).toEqual([id])
  expect(encodeQuery({ z: ["1"], a: ["x y", "&="] })).toBe("a=x+y&a=%26%3D&z=1")
})

// post sends its value as a JSON body.
test("post sends JSON", async () => {
  const { root, seen } = await ownedRoot(true, () => Response.json({}, { status: 202 }))
  const c = await client(root)
  const a = await ok(c.post("/_localbase/model-management", { action: "cancel", modelId: "m" }))
  expect(a.status).toBe(202)
  expect(seen.length).toBe(1)
  expect(seen[0]?.contentType).toBe("application/json")
  expect(seen[0]?.body.trim()).toBe(`{"action":"cancel","modelId":"m"}`)
})

// An answer larger than MAX_ANSWER is refused rather than read whole.
test("an answer past the limit is refused", async () => {
  const { root } = await ownedRoot(true, () => new Response("x".repeat(MAX_ANSWER + 1)))
  expect(await failure((await client(root)).get("/big"))).toBeInstanceOf(AnswerTooLargeError)
  const { root: r2 } = await ownedRoot(true, () => new Response("x".repeat(MAX_ANSWER)))
  expect((await ok((await client(r2)).get("/big"))).body.length).toBe(MAX_ANSWER)
})

// A call keeps to its limit: its own, or one the caller puts around it.
test("a call keeps to its deadline", async () => {
  const slow = (req: Request) =>
    new Promise<Response>((resolve) => {
      const t = setTimeout(() => resolve(new Response()), 5000)
      req.signal.addEventListener("abort", () => {
        clearTimeout(t)
        resolve(new Response())
      })
    })
  const { root } = await ownedRoot(true, slow)
  const c = await client(root)
  let start = Date.now()
  expect(await failure(c.get("/slow", undefined, { timeoutMs: 100 }))).toBeDefined()
  expect(Date.now() - start).toBeLessThan(2000)
  start = Date.now()
  expect(await failure(c.get("/slow").pipe(Effect.timeout(Duration.millis(100))))).toBeDefined()
  expect(Date.now() - start).toBeLessThan(2000)
})

// A deadline says whether it passed before the answer came or while it was read.
test("a passed deadline says where it was", async () => {
  const { root } = await ownedRoot(true, (req) => {
    if (new URL(req.url).pathname === "/head") {
      return new Response(new ReadableStream({ start: (ctl) => ctl.enqueue(new TextEncoder().encode("{")) }))
    }
    return new Promise<Response>((resolve) => {
      const t = setTimeout(() => resolve(new Response()), 5000)
      req.signal.addEventListener("abort", () => {
        clearTimeout(t)
        resolve(new Response())
      })
    })
  })
  const c = await client(root)
  expect(errorText(await failure(c.get("/slow", { a: ["b"] }, { timeoutMs: 100 })))).toBe(
    `GET "${c.base}/slow?a=b": timed out`
  )
  expect(errorText(await failure(c.post("/head", {}, { timeoutMs: 300 })))).toBe(
    "instance: reading the gateway's answer: timed out"
  )
})

// A redirect isn't followed: the caller gets the 3xx as it came, and where it points never sees the
// instance token.
test("a redirect is not followed", async () => {
  const elsewhere: Array<string> = []
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      elsewhere.push(new URL(req.url).pathname)
      return new Response()
    }
  })
  try {
    const { root } = await ownedRoot(true, () => Response.redirect(`http://127.0.0.1:${other.port}/caught`, 307))
    const a = await ok((await client(root)).get("/_localbase/placement-state"))
    expect(a.status).toBe(307)
    expect(elsewhere).toEqual([])
  } finally {
    void other.stop(true)
  }
})

// A call goes straight to the gateway even with HTTP_PROXY set: not the client's own calls, and not
// the identity check before them. They run in a process of their own (test/service/probe.ts) with
// HTTP_PROXY set from the start; the "proxy" forwards what it gets, and records it.
const host = nonLoopbackIPv4()
test.skipIf(host === "")("a call does not go through a proxy", async () => {
  const { root } = await ownedRootAt(host, (req) => {
    const u = new URL(req.url)
    if (u.pathname === "/_localbase/instance") {
      return Response.json({ instanceId: "the-instance", rootHash: "the-root-hash" })
    }
    return u.pathname.startsWith("/health")
      ? Response.json({ status: u.pathname === "/health" ? "ok" : "ready" })
      : Response.json({})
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
