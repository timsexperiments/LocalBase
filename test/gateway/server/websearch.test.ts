// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Setting up web search, searching, and reading only what was found, without a trace of the words. */
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_KEY_SCOPES, PERMISSIONS } from "../../../src/auth/auth.ts"
import { cleanupStack } from "../../fixture.ts"
import { ACCESS, access, applyPolicy, bindEmail, cloudflare, HOST, outcome, post, role } from "../admin/admin.ts"
import { type Gateway, newGateway } from "../gatewaytest.ts"

const SETUP = "/_localbase/web-search"
const QUERY = SETUP + "/query"
const PAGE = SETUP + "/page"
const WORDS = "planted-words-k3"
const FOUND = "http://planted-site.invalid/planted-page"

const undo = cleanupStack()
afterEach(undo.run)

/** A SearXNG that finds FOUND, and what it was asked for. */
const searxng = (
  answer = () => Response.json({ results: [{ url: FOUND, title: "Found", content: "Some words" }] })
) => {
  const asked: Array<string> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (r) => {
      asked.push(new URLSearchParams(await r.text()).get("q") ?? "")
      return answer()
    }
  })
  undo.add(() => server.stop(true))
  return { address: `http://127.0.0.1:${server.port}`, asked }
}

const setUp = async (g: Gateway, address = searxng().address) =>
  expect(outcome(await g.as(HOST, "POST", SETUP, JSON.stringify({ action: "save", address })))).toBe("200")

test("searching takes web:search, which a key doesn't get by default, and setting up takes system:manage", async () => {
  const g = await newGateway()
  await setUp(g)
  const searcher = await g.key("web:search")
  const byDefault = await g.key(...DEFAULT_KEY_SCOPES)
  const manager = await g.key("system:manage")
  const refused = "403 insufficient_permissions"
  const ask = async (path: string, body: object, token: string) => outcome(await g.post(path, body, token))
  expect(await ask(QUERY, { query: WORDS }, searcher)).toBe("200")
  expect(await ask(QUERY, { query: WORDS }, byDefault)).toBe(refused)
  expect(await ask(QUERY, { query: WORDS }, manager)).toBe(refused)
  expect(await ask(PAGE, { ref: "x" }, byDefault)).toBe(refused)
  expect(await ask(SETUP, { action: "clear" }, searcher)).toBe(refused)
  expect(outcome(await g.send("GET", SETUP, { token: searcher }))).toBe(refused)
  expect(await ask(SETUP, { action: "clear" }, manager)).toBe("200")
})

test("off until a service that answers is saved", async () => {
  const g = await newGateway()
  const token = await g.key("web:search", "system:manage", "access:manage")
  const send = (path: string, body: object) => g.post(path, body, token)
  const address = async () => (await g.send("GET", SETUP, { token })).json.address
  expect(await address()).toBeNull()
  expect(outcome(await send(QUERY, { query: WORDS }))).toBe("409 web_search_not_configured")
  expect(outcome(await send(PAGE, { ref: "x" }))).toBe("409 web_search_not_configured")

  const noJson = searxng(() => new Response("", { status: 403 }))
  expect(outcome(await send(SETUP, { action: "save", address: noJson.address }))).toBe("502 web_search_no_json")
  expect(outcome(await send(SETUP, { action: "save", address: "ftp://x" }))).toBe("400 validation_failed")
  expect(outcome(await send(SETUP, { action: "test" }))).toBe("400 validation_failed")
  expect(outcome(await send(SETUP, { action: "drop" }))).toBe("400 validation_failed")
  expect(await address()).toBeNull()

  const service = searxng()
  expect((await send(SETUP, { action: "test", address: service.address })).json).toEqual({
    address: service.address,
    results: 1
  })
  expect(await address()).toBeNull()
  expect((await send(SETUP, { action: "save", address: service.address + "/" })).json).toEqual({
    address: service.address
  })
  expect(service.asked).toEqual(["wikipedia", "wikipedia"])
  expect(outcome(await send(QUERY, { query: WORDS }))).toBe("200")
  expect((await send(SETUP, { action: "clear" })).json).toEqual({ address: null })
  expect(outcome(await send(QUERY, { query: WORDS }))).toBe("409 web_search_not_configured")
})

test("only what was found can be read, by whoever searched", async () => {
  const g = await newGateway()
  await setUp(g)
  const [one, other] = [await g.key("web:search"), await g.key("web:search")]
  const { results } = (await g.post(QUERY, { query: WORDS }, one)).json
  expect(results).toEqual([{ url: FOUND, title: "Found", snippet: "Some words", ref: expect.any(String) }])
  const read = async (ref: string, token: string) => outcome(await g.post(PAGE, { ref }, token))
  // Nothing answers at .invalid: that it was tried is what counts.
  expect(await read(results[0].ref, one)).toBe("422 web_page_failed")
  for (const [ref, token] of [
    [results[0].ref, other],
    [FOUND, one],
    ["http://127.0.0.1/", one]
  ] as const)
    expect(await read(ref, token)).toBe("400 web_page_not_a_result")
})

test("a search is 1 to 200 characters, on one line", async () => {
  const g = await newGateway()
  const service = searxng()
  await setUp(g, service.address)
  const token = await g.key("web:search")
  const ask = async (query: unknown) => outcome(await g.post(QUERY, { query }, token))
  for (const wrong of ["", " \n ", "x".repeat(201), 7]) expect(await ask(wrong)).toStartWith("400")
  expect(await ask("two\n lines")).toBe("200")
  expect(service.asked.slice(1)).toEqual(["two lines"])
})

test("neither the words, what they found nor the address is logged, audited, traced or counted", async () => {
  const spans: Array<string> = []
  const g = await newGateway({
    countUsage: true,
    tracer: {
      span: (o) => {
        const attributes = new Map<string, unknown>()
        const note = (v: unknown) => void spans.push(JSON.stringify(v) ?? "")
        note(o.name)
        return {
          _tag: "Span",
          name: o.name,
          spanId: "s",
          traceId: "t",
          sampled: true,
          parent: o.parent,
          annotations: o.annotations,
          links: o.links,
          kind: o.kind,
          status: { _tag: "Started", startTime: 0n },
          attributes,
          // Only what failed is exported.
          end: (_t, exit) => (exit._tag === "Failure" ? note(exit) : undefined),
          attribute: (k, v) => note([k, v]),
          event: (name, _t, a) => note([name, a]),
          addLinks: () => {}
        }
      }
    }
  })
  const service = searxng()
  const token = await g.key("web:search", "system:manage")
  await g.post(SETUP, { action: "save", address: service.address }, token)
  const { results } = (await g.post(QUERY, { query: WORDS }, token)).json
  await g.post(PAGE, { ref: results[0].ref }, token)
  await g.post(PAGE, { ref: WORDS }, token)
  await g.post(QUERY, { query: WORDS.padEnd(300, "x") }, token)
  const usage = JSON.stringify(await Effect.runPromise(g.store.sql`SELECT * FROM usage_hourly`))
  expect(spans.length).toBeGreaterThan(0)
  for (const kept of [g.logged(), spans.join("\n"), usage])
    for (const secret of ["planted", service.address, new URL(service.address).host]) expect(kept).not.toContain(secret)
  expect(g.audits().map((a) => [a.ann["event"], a.ann["action"]])).toEqual([["audit.web-search-changed", "save"]])
})

test("the first address lets the roles that may do everything else search, once", async () => {
  const g = await newGateway()
  const others = PERMISSIONS.filter((p) => p !== "web:search")
  const roles = [role("full", ...others), role("chat", "inference:chat")]
  await post(g, ACCESS, [HOST, cloudflare("inference:chat"), "200"])
  await post(g, ACCESS, [HOST, applyPolicy(roles, [bindEmail("full", "owner@example.test")]), "200"])
  const may = async () => {
    const { roles } = (await access(g)).policy as {
      roles: Array<{ name: string; permissions: Array<string> }>
    }
    return roles.filter((r) => r.permissions.includes("web:search")).map((r) => r.name)
  }
  expect(await may()).toEqual([])
  // Made while web search was there to give, it was left without on purpose.
  const forget = () => Effect.runPromise(g.store.sql`DELETE FROM settings WHERE key = 'access.roles-known'`)
  const offered = async () => ((await access(g)).roles as Array<any>).map((r) => r.newerPermissions)
  expect(await offered()).toEqual([undefined, undefined])
  // As a version from before web search left it.
  await forget()
  expect(await offered()).toEqual([undefined, ["web:search"]])
  // Someone who may not change who may do what changes nothing of it.
  const manager = await g.key("system:manage")
  const save = { action: "save", address: searxng().address }
  expect((await g.post(SETUP, save, manager)).json).toEqual({
    address: save.address,
    waiting: true,
    nobody: "roles"
  })
  expect(await may()).toEqual([])
  const from = g.audits().length
  const saved = await g.as(HOST, "POST", SETUP, JSON.stringify(save))
  expect(saved.json).toEqual({ address: save.address, roles: ["full"] })
  expect(await may()).toEqual(["full"])
  const lines = g.audits().slice(from)
  expect(lines.map((a) => [a.ann["event"], a.ann["action"], a.ann["target_kind"]])).toEqual([
    ["audit.access-changed", "allow-web-search", "role"],
    ["audit.web-search-changed", "save", "web-search"]
  ])
  expect(lines[0]!.ann["target_id"]).not.toBe("")
  await post(g, ACCESS, [HOST, applyPolicy(roles, [bindEmail("full", "owner@example.test")]), "200"])
  await setUp(g)
  expect(await may()).toEqual([])
})

test("a role that held everything before web search gets it, whatever permissions came after", async () => {
  const g = await newGateway()
  await post(g, ACCESS, [HOST, cloudflare("inference:chat"), "200"])
  const roles = [
    role("full", ...PERMISSIONS.filter((p) => p !== "web:search")),
    role("limited", ...PERMISSIONS.filter((p) => p !== "web:search" && p !== "system:manage"))
  ]
  await post(g, ACCESS, [HOST, applyPolicy(roles, [bindEmail("full", "owner@example.test")]), "200"])
  await Effect.runPromise(g.store.sql`DELETE FROM settings WHERE key = 'access.roles-known'`)
  const all = PERMISSIONS as unknown as Array<string>
  all.push("later:made-up")
  try {
    const save = { action: "save", address: searxng().address }
    expect((await g.as(HOST, "POST", SETUP, JSON.stringify(save))).json.roles).toEqual(["full"])
  } finally {
    all.pop()
  }
})

test("web search can be turned off when the sign-in settings can't be read", async () => {
  const g = await newGateway()
  await setUp(g)
  const token = await g.key("system:manage")
  writeFileSync(join(g.root.dir, "ui-access.json"), "{")
  expect((await g.post(SETUP, { action: "clear" }, token)).json).toEqual({ address: null })
})

test("saving says when nobody who signs in may search, and names the command to who may change roles", async () => {
  const g = await newGateway()
  const save = JSON.stringify({ action: "save", address: searxng().address })
  const saved = async (as = HOST) => {
    const { address: _, ...rest } = (await g.as(as, "POST", SETUP, save)).json
    return rest
  }
  expect(await saved()).toEqual({})
  await post(g, ACCESS, [HOST, cloudflare("inference:chat"), "200"])
  expect(await saved()).toEqual({ nobody: "sign-in" })
  const roles = [
    role("deputy", "access:manage"),
    role("admin", "access:read", "access:manage"),
    role("chat", "inference:chat", "models:read", "inference:image")
  ]
  await post(g, ACCESS, [HOST, applyPolicy(roles, [bindEmail("admin", "owner@example.test")]), "200"])
  expect(await saved()).toEqual({
    nobody: "roles",
    command: "local-base access policy grant admin --permissions web:search"
  })
  expect(await saved({ ...HOST, permissions: ["system:manage"] })).toEqual({ nobody: "roles" })
  const able = [...roles.slice(0, 2), role("chat", "inference:chat", "web:search")]
  await post(g, ACCESS, [HOST, applyPolicy(able, [bindEmail("admin", "owner@example.test")]), "200"])
  expect(await saved()).toEqual({})
})

test("a person who manages access can't give a role what they don't hold, however old it is", async () => {
  const g = await newGateway()
  await post(g, ACCESS, [HOST, cloudflare("inference:chat"), "200"])
  const bindings = [bindEmail("full", "owner@example.test")]
  const without = PERMISSIONS.filter((p) => p !== "web:search")
  await post(g, ACCESS, [HOST, applyPolicy([role("full", ...without)], bindings), "200"])
  await Effect.runPromise(g.store.sql`DELETE FROM settings WHERE key = 'access.roles-known'`)
  const owner = { ...HOST, permissions: without }
  await post(g, ACCESS, [
    owner,
    applyPolicy([role("full", ...PERMISSIONS)], bindings),
    "403 exceeds_caller_permissions",
    "web:search"
  ])
})
