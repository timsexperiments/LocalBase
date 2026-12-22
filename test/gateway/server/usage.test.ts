// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the gateway counts, under whom, who may see and clear it, and what it never stores. */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Logger, Option, Result, Scope } from "effect"
import { HttpServerRequest } from "effect/http"
import * as fs from "node:fs"
import { join } from "node:path"
import { DEFAULT_BROWSER_PERMISSIONS } from "../../../src/auth/access.ts"
import { DEFAULT_KEY_SCOPES, PERMISSIONS } from "../../../src/auth/auth.ts"
import { bufferConn } from "../../../src/gateway/conn.ts"
import { CurrentExchange, newExchange } from "../../../src/gateway/server.ts"
import { Handler, LevelInfo } from "../../../src/obs/handler.ts"
import { resolveOtel } from "../../../src/obs/otelresolve.ts"
import { Sink } from "../../../src/obs/sink.ts"
import { eventLogger } from "../../../src/obs/Telemetry.ts"
import { startWith } from "../../../src/otlp/runtime.ts"
import { removeDir, tempDir } from "../../fixture.ts"
import {
  CHAT_MODEL,
  chatBody,
  EMBEDDING_MODEL,
  type Gateway,
  newGateway,
  person,
  raw,
  waitFor
} from "../gatewaytest.ts"
import { mediaGateway, pcm16WAV, TRANSCRIPTION_MODEL } from "./media.ts"
import { counted, totals } from "./usagetest.ts"

const USAGE = "/_localbase/usage"
const CHAT = "/v1/chat/completions"
const CLEAR = `{"action":"clear"}`
const counting = () => newGateway({ fake: true, countUsage: true })

/** Everything the database holds, with its log and shared memory. */
const stored = async (g: Gateway) => {
  await Effect.runPromise(g.usage!.flush())
  const files = ["", "-wal", "-shm"].map((suffix) => g.root.db + suffix).filter((f) => fs.existsSync(f))
  return Buffer.concat(files.map((f) => fs.readFileSync(f)))
}

describe("what is stored", () => {
  test("holds nothing a client or a backend wrote", async () => {
    const { g } = await mediaGateway("stt", TRANSCRIPTION_MODEL, { noAuth: false, fake: true, countUsage: true })
    const token = await g.key(...PERMISSIONS)
    const planted = ["PLANTEDPROMPT", "PLANTEDREPLY", "PLANTEDUSER", "PLANTEDMODEL", "PLANTEDFILENAME"] as const
    const [prompt, reply, user, model, file] = planted
    expect((await g.chat(`fake:reply ${reply} ${prompt}`, { user }, { token })).body).toContain(reply)
    expect((await g.chat("hi", { model }, { token })).status).toBe(404)
    const form = new FormData()
    form.append("file", new Blob([pcm16WAV(24000, new Uint8Array(4800))]), file + ".wav")
    form.append("model", TRANSCRIPTION_MODEL)
    await g.post("/v1/audio/transcriptions", form, token)
    expect(await waitFor(5000, async () => (await totals(g)).requests === 3)).toBe(true)
    const bytes = await stored(g)
    expect([...planted, token].filter((s) => bytes.includes(s))).toEqual([])
    const rows = await Effect.runPromise(g.store.sql<{ model_id: string }>`SELECT model_id FROM usage_hourly`)
    expect(rows.map((r) => r.model_id).sort()).toEqual(["", CHAT_MODEL, TRANSCRIPTION_MODEL])
  })

  test("knows a person only by their owner hash", async () => {
    const g = await counting()
    const email = "planted.person@example.test"
    const who = person("browser:0123456789abcdef", PERMISSIONS, email)
    expect(await counted(g, who.id, () => g.as(who, "POST", CHAT, chatBody("hi")))).toEqual([1, 0, 0, 0])
    expect((await stored(g)).includes(email)).toBe(false)
    for (const query of ["", "?scope=all&group=principal&group=model&group=route"])
      expect((await g.as(who, "GET", USAGE + query)).body).not.toContain(email)
    const unhashed = g.server.usagePrincipal(person("not-a-hash@example.test"))
    expect([unhashed.kind, unhashed.id]).toEqual(["browser", expect.stringMatching(/^browser:[^@]+$/)])
  })

  test("never leaves through the collector", async () => {
    const exported: Array<string> = []
    const collector = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        exported.push(Buffer.from(await req.arrayBuffer()).toString("latin1"))
        return new Response(null)
      }
    })
    const dir = tempDir("lb-usage-otlp-")
    const scope = await Effect.runPromise(Scope.make())
    try {
      const handler = new Handler(Sink.openSync(join(dir, "logs")), LevelInfo)
      const cfg = Result.getOrThrow(resolveOtel(`http://127.0.0.1:${collector.port}`, "", 100))
      const { tracer, flush } = (await Effect.runPromise(startWith(cfg, handler).pipe(Scope.provide(scope))))!
      const logger = eventLogger(handler, { correlate: true })
      const g = await newGateway({ fake: true, countUsage: true, noAuth: true, tracer, logger })
      await counted(g, "", () => g.chat("hi"))
      const settings = Effect.all([g.usage!.flush(), g.usage!.setRetention(7), g.usage!.clear()])
      await Effect.runPromise(settings.pipe(Effect.provide(Logger.layer([logger])), Effect.withTracer(tracer)))
      await Effect.runPromise(flush)
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      collector.stop(true)
      removeDir(dir)
    }
    expect(exported.length).toBeGreaterThan(0)
    expect(exported.join()).not.toMatch(
      /usage_hourly|with_tokens|requestsWithTokens|usage\.retention-days|localbase\.usage/
    )
  })
})

test("each request counts once, by how it ended and under who asked", async () => {
  const g = await counting()
  const { id, raw: token } = await g.apiKey()
  const chat = (content: string, extra = {}) => g.chat(content, extra, { token })
  const run = (body: string) => g.post("/_localbase/runs" + CHAT, body, token)
  const leave = async () => {
    const abort = new AbortController()
    const res = await g.fetch(CHAT, {
      method: "POST",
      token,
      signal: abort.signal,
      headers: { "Content-Type": "application/json" },
      body: chatBody("fake:slow 200", { stream: true })
    })
    await res.body!.getReader().read()
    abort.abort()
  }
  for (const [what, send, requests, refused = 0, failed = 0, cancelled = 0] of [
    ["an answer", () => chat("hi"), 1],
    ["a bad body", () => g.post(CHAT, `{"model":""}`, token), 1, 1],
    ["an unknown model", () => chat("hi", { model: "nope" }), 1, 1],
    ["a model of another kind", () => chat("hi", { model: EMBEDDING_MODEL }), 1, 1],
    ["a stream that breaks", () => chat("fake:truncated", { stream: true }), 1, 0, 1],
    ["a client that leaves", leave, 1, 0, 0, 1],
    ["a detached run", () => run(chatBody("hi")), 1],
    ["a refused run", () => run(`{"model":""}`), 1, 1],
    ["a list of models", () => g.send("GET", "/v1/models", { token }), 0],
    ["the usage itself", () => g.send("GET", USAGE, { token }), 0]
  ] as ReadonlyArray<readonly [string, () => Promise<unknown>, number, number?, number?, number?]>) {
    expect([what, await counted(g, id, send)]).toEqual([what, [requests, refused, failed, cancelled]])
  }
  const reader = await g.key("models:read")
  for (const [what, credential, requests] of [
    ["no key", "", 0],
    ["a wrong key", "lb_wrong", 0],
    ["a key without the permission", reader, 1]
  ] as const) {
    const got = await counted(g, "", () => g.chat("hi", {}, { token: credential }))
    expect([what, got]).toEqual([what, [requests, requests, 0, 0]])
  }
})

test("a page's call through /app/api counts once, as the person", async () => {
  const g = await newGateway({ fake: true, countUsage: true, whole: true })
  const headers = await g.localSession()
  const send = async () =>
    expect((await g.send("POST", "/app/api" + CHAT, { body: chatBody("hi"), headers })).status).toBe(200)
  expect(await counted(g, "", send)).toEqual([1, 0, 0, 0])
})

test("a key sees its own usage, and those who may see everyone's do when they ask", async () => {
  const g = await counting()
  const a = await g.apiKey(DEFAULT_KEY_SCOPES, "a")
  const b = await g.apiKey(DEFAULT_KEY_SCOPES, "b")
  for (const { raw: token } of [a, b, b]) await g.chat("hi", {}, { token })
  expect(await waitFor(5000, async () => (await totals(g)).requests === 3)).toBe(true)
  const read = async (token: string, query: string) => {
    const { status, json } = await g.send("GET", USAGE + query, { token })
    return status === 200 ? [json.scope, json.totals.requests] : status
  }
  expect(await read(a.raw, "")).toEqual(["self", 1])
  expect(await read(a.raw, "?principal=" + a.id)).toEqual(["self", 1])
  for (const query of [
    "?scope=all",
    "?principal=" + b.id,
    "?scope=all&principal=" + b.id,
    "?scope=all&group=principal"
  ])
    expect([query, await read(a.raw, query)]).toEqual([query, 403])
  for (const permission of ["models:manage", "system:read"]) {
    const token = await g.key(permission)
    expect(await read(token, "")).toEqual(["self", 0])
    expect(await read(token, "?scope=all")).toEqual(["all", 3])
    expect(await read(token, "?scope=all&principal=" + b.id)).toEqual(["all", 2])
    expect(await read(token, "?principal=" + b.id)).toBe(400)
    const { json } = await g.send("GET", USAGE + "?scope=all&group=principal", { token })
    const groups: Array<{ principal: { id: string; name: string } }> = json.groups
    expect(groups.map((x) => x.principal.name).sort()).toEqual(["a", "b"])
  }
  expect(await read(await g.key("access:manage"), "?scope=all")).toBe(403)
  expect(await read("", "")).toBe(401)
  for (const query of [
    "?scope=nope",
    "?group=nope",
    "?route=/nope",
    "?range=1y",
    "?range=7d&from=2026-01-01T00:00:00Z"
  ])
    expect([query, await read(a.raw, query)]).toEqual([query, 400])
})

test("only who manages the system or access may clear it", async () => {
  const g = await counting()
  for (const [scopes, status] of [
    [DEFAULT_KEY_SCOPES, 403],
    [["models:manage"], 403],
    [["system:read"], 403],
    [["keys:manage"], 403],
    [["system:manage"], 200],
    [["access:manage"], 200]
  ] as const) {
    expect([scopes, (await g.post(USAGE, CLEAR, await g.key(...scopes))).status]).toEqual([scopes, status])
    const asPerson = await g.as(person("browser:owner", scopes), "POST", USAGE, CLEAR)
    expect([scopes, asPerson.status]).toEqual([scopes, status])
  }
  expect((await g.as(person("browser:x", DEFAULT_BROWSER_PERMISSIONS), "POST", USAGE, CLEAR)).status).toBe(403)
  expect((await g.post(USAGE, CLEAR)).status).toBe(401)
})

test("retention, recording and clearing change what they say, on record by the key's id", async () => {
  const g = await counting()
  const { id, raw: token } = await g.apiKey(["system:manage", "system:read"], "secretlabel")
  const post = (body: string | object) => g.post(USAGE, body, token)
  const recorded = async () => (await counted(g, "", () => g.chat("hi", {}, { token })))[0]
  for (const bad of [
    {},
    { action: "nope" },
    { action: "clear", days: 3 },
    { action: "clear", before: "yesterday" },
    { action: "clear", extra: 1 },
    { action: "set-retention" },
    { action: "set-retention", days: 0 },
    { action: "set-retention", days: 366 },
    { action: "set-retention", days: 1.5 },
    { action: "set-recording" },
    { action: "set-recording", enabled: "yes" },
    "not json"
  ])
    expect([bad, (await post(bad)).status]).toEqual([bad, 400])
  expect((await post({ action: "clear", before: "x".repeat(5000) })).status).toBe(413)
  expect((await post({ action: "set-retention", days: 7 })).json).toMatchObject({ retentionDays: 7, recording: true })
  expect(await recorded()).toBe(1)
  expect((await post({ action: "set-recording", enabled: false })).json.recording).toBe(false)
  expect(await recorded()).toBe(0)
  await post({ action: "set-recording", enabled: true })
  expect(await recorded()).toBe(1)
  expect((await post(CLEAR)).json.cleared).toBe(true)
  expect((await totals(g)).requests).toBe(0)
  expect(g.audits().at(-1)?.ann).toMatchObject({ event: "audit.usage-changed", action: "clear", actor_id: id })
  expect(JSON.stringify(g.audits())).not.toContain("secretlabel")
  expect(g.logged()).not.toContain(token)
})

test("the instance token changes it, from this computer only, and reads nothing", async () => {
  const g = await counting()
  const token = await g.instanceToken()
  const port = g.listening.port
  const self = `127.0.0.1:${port}`
  const status = async (method: string, headers: Record<string, string>, host = self) =>
    (await raw(port, method, USAGE, { "Content-Type": "application/json", ...headers }, CLEAR, host)).status
  expect(await status("POST", token)).toBe(200)
  expect(await status("GET", token)).toBe(401)
  expect(await status("POST", { "X-Localbase-Instance-Token": "wrong" })).toBe(401)
  expect(await status("POST", token, "gateway.example")).toBe(401)
  for (const forwarded of [
    { "X-Forwarded-For": "1.2.3.4" },
    { "Cf-Ray": "x" },
    { Forwarded: "for=1.2.3.4" },
    { Origin: "https://evil.example" },
    { "Sec-Fetch-Site": "cross-site" }
  ])
    expect([forwarded, await status("POST", { ...token, ...forwarded } as Record<string, string>)]).toEqual([
      forwarded,
      401
    ])

  const headers = { host: self, "content-type": "application/json", ...token }
  const fromAnotherComputer = HttpServerRequest.fromWeb(
    new Request(g.url + USAGE, { method: "POST", headers, body: CLEAR })
  ).modify({ url: USAGE, remoteAddress: Option.some("192.168.1.9") })
  const exchange = newExchange({ peer: "192.168.1.9:5000", local: { address: "127.0.0.1", port } })
  const answered = bufferConn(1 << 20)
  await Effect.runPromise(
    g.server
      .serve(answered.conn, fromAnotherComputer, exchange)
      .pipe(Effect.provideService(CurrentExchange, exchange), Effect.provide(g.logs.layer))
  )
  expect(answered.status()).toBe(401)
})
