// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * usage_test.go: what the gateway counts, under whom, and what it never stores, through the real
 * routes over the Go fake backend.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Logger, Option, Result, Scope } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_KEY_SCOPES, PERMISSIONS, type Principal } from "../../../src/auth/auth.ts"
import { DEFAULT_BROWSER_PERMISSIONS } from "../../../src/auth/access.ts"
import { LOCAL_OWNER_ID } from "../../../src/auth/local.ts"
import { issueLocalLink, LOCAL_COOKIE, LOCAL_ONCE_PATH } from "../../../src/auth/local.ts"
import { responseCookies } from "../../../src/auth/web.ts"
import { CurrentExchange, newExchange } from "../../../src/gateway/server.ts"
import { bufferConn } from "../../../src/gateway/conn.ts"
import { allowedUIRoute } from "../../../src/gateway/table.ts"
import { Handler, LevelInfo } from "../../../src/obs/handler.ts"
import { resolveOtel } from "../../../src/obs/otelresolve.ts"
import { Sink } from "../../../src/obs/sink.ts"
import { eventLogger } from "../../../src/obs/Telemetry.ts"
import { startWith } from "../../../src/otlp/runtime.ts"
import { lockScoped } from "../../../src/root/lock.ts"
import { createAPIKey } from "../../../src/store/keys.ts"
import type { Report, Stats } from "../../../src/usage/usage.ts"
import { HttpServerRequest } from "effect/http"
import { CHAT_MODEL, chatBody, EMBEDDING_MODEL, type Gateway, newGateway, raw, waitFor } from "../gatewaytest.ts"
import { mediaGateway, pcm16WAV, TRANSCRIPTION_MODEL } from "./media.ts"

const HOUR = 3_600_000

const usageOf = (g: Gateway, principal: string): Promise<Report> => {
  const now = Date.now()
  return Effect.runPromise(
    g.usage!.report({
      from: new Date(now - HOUR),
      to: new Date(now + 2 * HOUR),
      ...(principal !== "" ? { principal } : {}),
      group: ["principal", "model", "route"]
    })
  )
}

const totals = async (g: Gateway, principal: string): Promise<Stats> => (await usageOf(g, principal)).totals

/** waitUsage: a request's count lands as the handler returns, a moment after the client saw the end. */
const waitUsage = async (g: Gateway, principal: string, want: number): Promise<Report> => {
  let rep: Report | undefined
  const ok = await waitFor(5000, async () => {
    rep = await usageOf(g, principal)
    return rep.totals.requests >= want
  })
  if (!ok) throw new Error(`waiting for ${want} requests under ${principal}: ${JSON.stringify(rep?.totals)}`)
  return rep!
}

const key = async (g: Gateway, name: string, ...scopes: ReadonlyArray<string>) => {
  const k = await Effect.runPromise(createAPIKey(g.store.sql, name, [...scopes]))
  return { id: k.key.id, raw: k.raw }
}

const send = async (g: Gateway, token: string, method: string, path: string, body?: string) => {
  const res = await g.fetch(path, {
    method,
    ...(token !== "" ? { token } : {}),
    ...(body !== undefined ? { body, headers: { "Content-Type": "application/json" } } : {})
  })
  return { status: res.status, body: await res.text() }
}

const call = (g: Gateway, p: Principal, method: string, path: string, body?: string) =>
  Effect.runPromise(
    g.server.call(
      p,
      method,
      path,
      body === undefined ? "" : "application/json",
      body === undefined ? undefined : new TextEncoder().encode(body)
    )
  )

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const usageGateway = () => newGateway({ fake: true, countUsage: true })

/** minimalWAV: 0.1 s of silence, 24 kHz, mono, 16-bit. */
const minimalWAV = () => pcm16WAV(24000, new Uint8Array(4800))

/** The usage gateway with openAPIGateway's speech-to-text service over the fake whisper-server. */
const usageGatewayWithSTT = async () => {
  const { g, svc } = await mediaGateway("stt", TRANSCRIPTION_MODEL, { noAuth: false, fake: true, countUsage: true })
  return { g, stt: svc }
}

// Planted values, where a client or a backend could put them. None may reach the table.
test("usage stores no content", async () => {
  const { g, stt } = await usageGatewayWithSTT()
  const k = await key(g, "keyname-is-a-label", ...PERMISSIONS)
  const prompt = "PLANTEDPROMPT"
  const reply = "PLANTEDREPLY"
  const user = "PLANTEDUSER"
  const unknown = "PLANTEDMODEL"
  const file = "PLANTEDFILENAME"
  const chat = await send(
    g,
    k.raw,
    "POST",
    "/v1/chat/completions",
    JSON.stringify({ model: CHAT_MODEL, user, messages: [{ role: "user", content: `fake:reply ${reply} ${prompt}` }] })
  )
  expect(chat.status).toBe(200)
  expect(chat.body).toContain(reply)
  const missing = await send(
    g,
    k.raw,
    "POST",
    "/v1/chat/completions",
    JSON.stringify({ model: unknown, messages: [{ role: "user", content: "hi" }] })
  )
  expect(missing.status).toBe(404)
  const form = new FormData()
  form.append("file", new Blob([minimalWAV()], { type: "audio/wav" }), file + ".wav")
  form.append("model", TRANSCRIPTION_MODEL)
  const heard = await g.fetch("/v1/audio/transcriptions", { method: "POST", token: k.raw, body: form })
  await heard.text()
  await waitUsage(g, "", 3)
  await Effect.runPromise(g.usage!.flush())
  await Effect.runPromise(stt.close())

  // The unknown model counted, with no model: a string a client typed never lands here.
  const models = (await Effect.runPromise(g.store.sql<{ model_id: string }>`SELECT model_id FROM usage_hourly`)).map(
    (r) => r.model_id
  )
  expect(models).toContain(CHAT_MODEL)
  expect(models).toContain("")

  // Every byte of the database, its WAL and shared memory.
  for (const suffix of ["", "-wal", "-shm"]) {
    let b: Buffer
    try {
      b = fs.readFileSync(g.root.db + suffix)
    } catch (e) {
      if (suffix === "") throw e
      continue
    }
    for (const planted of [prompt, reply, user, unknown, file, k.raw]) {
      if (b.includes(planted)) throw new Error(`local-base.db${suffix} holds ${planted}`)
    }
  }
})

// A browser identity is its owner hash, and nothing else, anywhere (DESIGN §32.1).
test("usage keeps no identity", async () => {
  const g = await usageGateway()
  const email = "planted.person@example.test"
  const name = "Planted Person"
  const owner = "browser:0123456789abcdef"
  const person: Principal = {
    kind: "browser-session",
    id: owner,
    name: email,
    permissions: PERMISSIONS,
    identity: { issuer: "https://issuer.example", subject: name, verifiedEmail: email }
  }
  const res = await call(g, person, "POST", "/v1/chat/completions", chatBody("hi"))
  expect(res.status).toBe(200)
  await waitUsage(g, owner, 1)
  await Effect.runPromise(g.usage!.flush())
  const rows = await Effect.runPromise(
    g.store.sql<{ principal_kind: string; principal_id: string }>`SELECT principal_kind, principal_id FROM usage_hourly`
  )
  expect(rows.map((r) => [r.principal_kind, r.principal_id])).toEqual([["browser", owner]])
  for (const suffix of ["", "-wal"]) {
    const b = fs.existsSync(g.root.db + suffix) ? fs.readFileSync(g.root.db + suffix) : Buffer.alloc(0)
    for (const planted of [email, name]) expect(b.includes(planted)).toBe(false)
  }
  for (const q of [
    "",
    "?scope=all",
    "?scope=all&group=principal",
    "?scope=all&group=principal&group=model&group=route",
    "?group=principal"
  ]) {
    const r = await call(g, person, "GET", "/_localbase/usage" + q)
    expect(r.status).toBe(200)
    const text = new TextDecoder().decode(r.body)
    expect(text).not.toContain(email)
    expect(text).not.toContain(name)
  }
  // Even a browser id that is not already a hash is stored as one.
  const raw = g.server.usagePrincipal({
    kind: "browser-session",
    id: "not-a-hash@example.test",
    name: "",
    permissions: PERMISSIONS
  })
  expect(raw.ok).toBe(true)
  expect(raw.kind).toBe("browser")
  expect(raw.id).not.toContain("@")
  expect(raw.id.startsWith("browser:")).toBe(true)
})

// DESIGN §32.2, row by row, through the real routes.
test("usage outcomes", async () => {
  const g = await usageGateway()
  const k = await key(g, "k", ...DEFAULT_KEY_SCOPES)
  const check = async (
    what: string,
    run: () => Promise<unknown>,
    want: readonly [requests: number, refused: number, failed: number, cancelled: number]
  ) => {
    const before = await totals(g, k.id)
    await run()
    const counted = await waitFor(5000, async () => (await totals(g, k.id)).requests - before.requests >= want[0])
    expect([what, counted]).toEqual([what, true])
    await sleep(50) // anything counted twice would land by now
    const now = await totals(g, k.id)
    const got = [
      now.requests - before.requests,
      now.refused - before.refused,
      now.failed - before.failed,
      now.cancelled - before.cancelled
    ]
    expect([what, got]).toEqual([what, [...want]])
  }
  const chat = (body: string) => send(g, k.raw, "POST", "/v1/chat/completions", body)
  await check("a 200", () => chat(chatBody("hi")), [1, 0, 0, 0])
  await check("a bad body", () => chat(`{"model":""}`), [1, 1, 0, 0])
  await check(
    "an unknown model",
    () => chat(`{"model":"nope","messages":[{"role":"user","content":"hi"}]}`),
    [1, 1, 0, 0]
  )
  await check(
    "a model that cannot be chatted with",
    () => chat(JSON.stringify({ model: EMBEDDING_MODEL, messages: [{ role: "user", content: "hi" }] })),
    [1, 1, 0, 0]
  )
  await check(
    "a stream that fails after it started",
    () =>
      chat(
        JSON.stringify({ model: CHAT_MODEL, stream: true, messages: [{ role: "user", content: "fake:truncated" }] })
      ),
    [1, 0, 1, 0]
  )
  await check(
    "a client that goes away",
    async () => {
      const ac = new AbortController()
      const res = await g.fetch("/v1/chat/completions", {
        method: "POST",
        token: k.raw,
        signal: ac.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: CHAT_MODEL,
          stream: true,
          messages: [{ role: "user", content: "fake:slow 200" }]
        })
      })
      const reader = res.body!.getReader()
      await reader.read()
      ac.abort()
      await reader.cancel().catch(() => {})
    },
    [1, 0, 0, 1]
  )
  // A detached run counts once, as its inner request. The outer POST is not a /v1 route.
  await check(
    "a detached run",
    async () => {
      const r = await send(g, k.raw, "POST", "/_localbase/runs/v1/chat/completions", chatBody("hi"))
      expect(r.status).toBe(202)
    },
    [1, 0, 0, 0]
  )
  await check(
    "a detached run refused before the queue",
    () => send(g, k.raw, "POST", "/_localbase/runs/v1/chat/completions", `{"model":""}`),
    [1, 1, 0, 0]
  )
  // A UI call counts as the person, once.
  const person: Principal = { kind: "browser-session", id: "browser:abc", name: "", permissions: PERMISSIONS }
  expect((await call(g, person, "POST", "/v1/chat/completions", chatBody("hi"))).status).toBe(200)
  expect((await waitUsage(g, "browser:abc", 1)).totals.requests).toBe(1)

  // Not counted: no valid key, and what is not an inference route.
  const before = (await totals(g, "")).requests
  await send(g, "", "POST", "/v1/chat/completions", chatBody("hi"))
  await send(g, "lb_wrong", "POST", "/v1/chat/completions", chatBody("hi"))
  await send(g, k.raw, "GET", "/v1/models")
  await send(g, k.raw, "GET", "/_localbase/usage")
  await send(g, "", "GET", "/health")
  await sleep(50)
  expect((await totals(g, "")).requests).toBe(before)
  // A key without the scope is identified, and refused: that counts, under it.
  const reader = await key(g, "reader", "models:read")
  await send(g, reader.raw, "POST", "/v1/chat/completions", chatBody("hi"))
  expect(await waitFor(5000, async () => (await totals(g, "")).requests === before + 1)).toBe(true)
})

test("usage scopes", async () => {
  const g = await usageGateway()
  const a = await key(g, "a", ...DEFAULT_KEY_SCOPES)
  const b = await key(g, "b", ...DEFAULT_KEY_SCOPES)
  const manager = await key(g, "manager", "models:manage")
  const sysread = await key(g, "sysread", "system:read")
  const accessOnly = await key(g, "access", "access:manage")
  await send(g, a.raw, "POST", "/v1/chat/completions", chatBody("hi"))
  await send(g, b.raw, "POST", "/v1/chat/completions", chatBody("hi"))
  await send(g, b.raw, "POST", "/v1/chat/completions", chatBody("hi"))
  await waitUsage(g, "", 3)

  interface Read {
    readonly scope: string
    readonly totals: { readonly requests: number }
    readonly groups?: ReadonlyArray<{ readonly principal: { readonly id: string; readonly name?: string } }>
  }
  const read = async (token: string, query: string): Promise<readonly [number, Read]> => {
    const r = await send(g, token, "GET", "/_localbase/usage" + query)
    let body: Read = { scope: "", totals: { requests: -1 } }
    try {
      body = JSON.parse(r.body) as Read
    } catch {
      // the status is what is checked
    }
    return [r.status, body]
  }
  // A key sees only its own, however it asks.
  let [status, rep] = await read(a.raw, "")
  expect([status, rep.totals.requests, rep.scope]).toEqual([200, 1, "self"])
  ;[status, rep] = await read(a.raw, "?group=principal")
  expect(status).toBe(200)
  expect(rep.groups?.map((x) => x.principal.id)).toEqual([a.id])
  expect((await read(a.raw, "?principal=" + a.id))[0]).toBe(200)
  for (const q of ["?scope=all", "?principal=" + b.id, "?scope=all&principal=" + b.id, "?scope=all&group=principal"]) {
    expect([q, (await read(a.raw, q))[0]]).toEqual([q, 403])
  }
  // models:manage and system:read see everything. access:manage alone sees its own.
  for (const k of [manager, sysread]) {
    ;[status, rep] = await read(k.raw, "?scope=all&group=principal")
    expect([status, rep.totals.requests, rep.groups?.length, rep.scope]).toEqual([200, 3, 2, "all"])
    ;[status, rep] = await read(k.raw, "?scope=all&principal=" + b.id)
    expect([status, rep.totals.requests]).toEqual([200, 2])
    // Its own view is still its own.
    ;[status, rep] = await read(k.raw, "")
    expect([status, rep.totals.requests]).toEqual([200, 0])
  }
  expect((await read(accessOnly.raw, "?scope=all"))[0]).toBe(403)
  expect((await read("", ""))[0]).toBe(401)
  // A key's name is read when usage is read, for those allowed to see it.
  ;[, rep] = await read(manager.raw, "?scope=all&group=principal")
  expect(rep.groups?.[0]?.principal.name).toBe("b")
})

// DESIGN §32.5, row by row.
test("the owner can clear usage", async () => {
  const clear = `{"action":"clear"}`
  const g = await usageGateway()
  const post = async (token: string) => (await send(g, token, "POST", "/_localbase/usage", clear)).status
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, number]> = [
    ["the first-run key", DEFAULT_KEY_SCOPES, 403],
    ["inference and models:read", ["inference:chat", "inference:embeddings", "models:read"], 403],
    ["a Connect key", ["inference:chat", "models:read"], 403],
    ["models:manage alone", ["models:manage"], 403],
    ["system:read alone", ["system:read"], 403],
    ["keys:manage alone", ["keys:manage"], 403],
    ["a key given system:manage", ["system:manage"], 200],
    ["a key given access:manage", ["access:manage"], 200]
  ]
  for (const [name, scopes, want] of cases) {
    const k = await key(g, name.replaceAll(" ", "-"), ...scopes)
    expect([name, await post(k.raw)]).toEqual([name, want])
  }
  expect(await post("")).toBe(401)
  const browser = (...perms: ReadonlyArray<string>): Principal => ({
    kind: "browser-session",
    id: "browser:owner",
    name: "owner@example.test",
    permissions: perms,
    identity: { issuer: "i", subject: "s", verifiedEmail: "owner@example.test" }
  })
  const sessions: ReadonlyArray<readonly [string, Principal, number]> = [
    ["a provider session with access:manage only", browser("access:manage"), 200],
    ["a provider session with system:manage", browser("system:manage"), 200],
    // As the owner's role is on the live gateway: no system:* at all.
    [
      "the owner's role",
      browser(
        "access:manage",
        "access:read",
        "keys:manage",
        "keys:read",
        "models:manage",
        "models:read",
        "inference:chat"
      ),
      200
    ],
    ["a default provider session", browser(...DEFAULT_BROWSER_PERMISSIONS), 403],
    [
      "a local session, from the first-run link",
      { kind: "browser-session", id: LOCAL_OWNER_ID, name: "", permissions: PERMISSIONS },
      200
    ]
  ]
  for (const [name, p, want] of sessions) {
    const r = await call(g, p, "POST", "/_localbase/usage", clear)
    expect([name, r.status]).toEqual([name, want])
  }
})

test("usage changes", async () => {
  const g = await usageGateway()
  const admin = await key(g, "admin", "system:manage", "system:read")
  const post = (body: string) => send(g, admin.raw, "POST", "/_localbase/usage", body)
  await send(g, admin.raw, "POST", "/v1/chat/completions", chatBody("hi")) // refused for its scope, and counted
  await waitUsage(g, "", 1)
  for (const bad of [
    `{}`,
    `{"action":"nope"}`,
    `{"action":"clear","days":3}`,
    `{"action":"clear","before":"yesterday"}`,
    `{"action":"set-retention"}`,
    `{"action":"set-retention","days":0}`,
    `{"action":"set-retention","days":366}`,
    `{"action":"set-retention","days":1.5}`,
    `{"action":"set-recording"}`,
    `{"action":"set-recording","enabled":"yes"}`,
    `{"action":"clear","extra":1}`,
    `not json`
  ]) {
    expect([bad, (await post(bad)).status]).toEqual([bad, 400])
  }
  expect((await post(`{"action":"clear","before":"${"x".repeat(5000)}"}`)).status).toBe(413)
  let r = await post(`{"action":"set-retention","days":7}`)
  expect(r.status).toBe(200)
  expect(r.body).toContain(`"retentionDays":7`)
  r = await post(`{"action":"set-recording","enabled":false}`)
  expect(r.status).toBe(200)
  expect(r.body).toContain(`"recording":false`)
  const before = (await totals(g, "")).requests
  await send(g, admin.raw, "POST", "/v1/chat/completions", chatBody("hi"))
  await sleep(50)
  expect((await totals(g, "")).requests).toBe(before)
  expect((await post(`{"action":"set-recording","enabled":true}`)).status).toBe(200)
  // Clearing takes what is in memory too.
  await send(g, admin.raw, "POST", "/v1/chat/completions", chatBody("hi"))
  await waitFor(5000, async () => (await totals(g, "")).requests > before)
  r = await post(`{"action":"clear"}`)
  expect(r.status).toBe(200)
  expect(r.body).toContain(`"cleared":true`)
  await Effect.runPromise(g.usage!.flush())
  expect((await totals(g, "")).requests).toBe(0)
})

// Audit events carry ids only.
test("usage audit", async () => {
  const g = await usageGateway()
  const k = await key(g, "secretlabel", "system:manage")
  const r = await send(g, k.raw, "POST", "/_localbase/usage", `{"action":"clear"}`)
  expect(r.status).toBe(200)
  const line = g.logs.events("audit.usage-changed").at(-1)
  expect(line).toBeDefined()
  const text = JSON.stringify(line)
  expect(text).toContain(`"action":"clear"`)
  expect(text).toContain(k.id)
  expect(text).not.toContain(k.raw)
  expect(text).not.toContain("secretlabel")
  // The whole log never holds the key itself, as for every other route.
  expect(JSON.stringify(g.logs.records)).not.toContain(k.raw)
})

describe("usage browser route", () => {
  test.each([
    ["GET", true],
    ["POST", true],
    ["DELETE", false],
    ["PUT", false]
  ] as const)("%s", (method, ok) => {
    expect(allowedUIRoute(method, "/_localbase/usage")).toBe(ok)
  })
})

// The instance token is this machine's CLI: writes only, loopback only (DESIGN §32.4).
test("usage and the instance token", async () => {
  const g = await usageGateway()
  const scope = await Effect.runPromise(Scope.make())
  try {
    await Effect.runPromise(lockScoped(g.root, "127.0.0.1", 1).pipe(Scope.provide(scope)))
    const token = g.root.instance?.instanceToken ?? ""
    expect(token).not.toBe("")
    const port = g.listening.port
    const host = `127.0.0.1:${port}`
    const HDR = "X-Localbase-Instance-Token"
    const CLEAR = `{"action":"clear"}`
    const post = async (method: string, body: string, requestHost: string, headers: Record<string, string>) =>
      (
        await raw(
          port,
          method,
          "/_localbase/usage",
          { "Content-Type": "application/json", ...headers },
          body,
          requestHost
        )
      ).status
    expect(await post("POST", CLEAR, host, { [HDR]: token })).toBe(200)
    expect(await post("POST", CLEAR, host, { [HDR]: "wrong" })).toBe(401)
    // Good for changes only.
    expect(await post("GET", "", host, { [HDR]: token })).toBe(401)
    for (const [name, value] of [
      ["X-Forwarded-For", "1.2.3.4"],
      ["Cf-Ray", "x"],
      ["Forwarded", "for=1.2.3.4"],
      ["Origin", "https://evil.example"],
      ["Sec-Fetch-Site", "cross-site"]
    ] as const) {
      expect([name, await post("POST", CLEAR, host, { [HDR]: token, [name]: value })]).toEqual([name, 401])
    }
    expect(await post("POST", CLEAR, "gateway.example", { [HDR]: token })).toBe(401)
    // From another computer: the socket says so, whatever the Host claims.
    const req = HttpServerRequest.fromWeb(
      new Request("http://" + host + "/_localbase/usage", {
        method: "POST",
        headers: { host, "content-type": "application/json", [HDR.toLowerCase()]: token },
        body: CLEAR
      })
    ).modify({ url: "/_localbase/usage", remoteAddress: Option.some("192.168.1.9") })
    const ex = newExchange({ peer: "192.168.1.9:5000", local: { address: "127.0.0.1", port } })
    const b = bufferConn(1 << 20)
    await Effect.runPromise(
      g.server.serve(b.conn, req, ex).pipe(Effect.provideService(CurrentExchange, ex), Effect.provide(g.logs.layer))
    )
    expect(b.status()).toBe(401)
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
})

// With a collector attached, what is exported is what always was: this table adds nothing
// (DESIGN §32.1).
test("usage stays out of OTLP", async () => {
  const bodies: Array<Uint8Array> = []
  const collector = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      bodies.push(new Uint8Array(await req.arrayBuffer()))
      return new Response(null)
    }
  })
  const dir = fs.mkdtempSync(join(tmpdir(), "lb-usage-otlp-"))
  const scope = await Effect.runPromise(Scope.make())
  try {
    const cfg = resolveOtel(`http://127.0.0.1:${collector.port}`, "", 100, () => undefined)
    if (Result.isFailure(cfg)) throw new Error(cfg.failure.message)
    const handler = new Handler(Sink.openSync(join(dir, "logs")), LevelInfo)
    const rt = await Effect.runPromise(startWith(cfg.success, handler).pipe(Scope.provide(scope)))
    if (rt === undefined) throw new Error("export is off")
    const logger = eventLogger(handler, { correlate: true })
    const g = await newGateway({ fake: true, countUsage: true, tracer: rt.tracer, logger })
    const k = await key(g, "k", ...DEFAULT_KEY_SCOPES)
    const chat = await send(g, k.raw, "POST", "/v1/chat/completions", chatBody("hi"))
    expect(chat.status).toBe(200)
    await waitUsage(g, "", 1)
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* g.usage!.flush()
        yield* g.usage!.setRetention(7)
        yield* g.usage!.clear()
      }).pipe(Effect.provide(Logger.layer([logger])), Effect.withTracer(rt.tracer))
    )
    await Effect.runPromise(rt.flush)
    await Effect.runPromise(Scope.close(scope, Exit.void))
    // Nothing exported would prove nothing.
    expect(bodies.length).toBeGreaterThan(0)
    for (const b of bodies) {
      const text = Buffer.from(b).toString("latin1")
      for (const marker of [
        "usage_hourly",
        "with_tokens",
        "requestsWithTokens",
        "usage.retention-days",
        "localbase.usage"
      ]) {
        expect([marker, text.includes(marker)]).toEqual([marker, false])
      }
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    collector.stop(true)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// A browser's call through /app/api counts once, as the person (DESIGN §32), under the route it
// reached: the forwarded request, not /app/api/, is what the end of ServeHTTP must see.
test("usage counts a UI call through /app/api once", async () => {
  const g = await newGateway({ fake: true, countUsage: true, whole: true })
  const token = await Effect.runPromise(issueLocalLink(g.store.sql))
  const redeemed = await g.fetch(LOCAL_ONCE_PATH, {
    method: "POST",
    body: new URLSearchParams({ token }).toString(),
    headers: {
      Origin: g.url,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded"
    }
  })
  expect(redeemed.status).toBe(303)
  const c = responseCookies(redeemed).find((c) => c.name === LOCAL_COOKIE)
  if (c === undefined) throw new Error("no session cookie")
  const before = (await totals(g, "")).requests
  const res = await g.fetch("/app/api/v1/chat/completions", {
    method: "POST",
    body: chatBody("hi"),
    headers: {
      Cookie: `${c.name}=${c.value}`,
      "X-Localbase-Ui": "1",
      Origin: g.url,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json"
    }
  })
  const body = await res.text()
  expect([res.status, body]).toEqual([200, body])
  const once = await waitFor(5000, async () => (await totals(g, "")).requests === before + 1)
  await sleep(50)
  expect([once, (await totals(g, "")).requests - before]).toEqual([true, 1])
})
