// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Setting up web search, searching, and reading only what was found, without a trace of the words. */
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_KEY_SCOPES, PERMISSIONS } from "../../../src/auth/auth.ts"
import {
  WEB_SEARCH_COUNT_KEY,
  WEB_SEARCH_KEY,
  WEB_SEARCH_OTHER_KEY,
  WEB_SEARCH_SECRET_KEY
} from "../../../src/store/settings.ts"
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
  const tried = {
    address: service.address,
    service: "searxng",
    results: 1,
    found: [{ url: FOUND, title: "Found", snippet: "Some words" }]
  }
  expect((await send(SETUP, { action: "test", address: service.address })).json).toEqual(tried)
  expect(await address()).toBeNull()
  expect((await send(SETUP, { action: "save", address: service.address + "/" })).json).toEqual(tried)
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

/** Every site but this computer's own, as a proxy gives it. */
const sites = (pages: Readonly<Record<string, string>>) => {
  const visited: Array<string> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (r) => {
      const body = pages[r.url]
      if (body !== undefined) visited.push(r.url)
      return new Response(body ?? "", {
        status: body === undefined ? 404 : 200,
        headers: { "content-type": "text/html" }
      })
    }
  })
  undo.add(() => server.stop(true))
  for (const name of ["HTTP_PROXY", "http_proxy"]) {
    const was = process.env[name]
    process.env[name] = `http://127.0.0.1:${server.port}`
    undo.add(() => void (was === undefined ? delete process.env[name] : (process.env[name] = was)))
  }
  return visited
}

test("a page comes with its related links, which whoever read it can read too, and so on", async () => {
  const g = await newGateway()
  await setUp(g)
  const [one, other] = [await g.key("web:search"), await g.key("web:search")]
  const text = `<p>${"The ferry left late that year. ".repeat(20)}</p>`
  const next = "http://planted-site.invalid/planted-crew"
  const last = "http://elsewhere.invalid/planted-captain"
  const visited = sites({
    [FOUND]: `${text}<a href="/planted-crew">The crew</a> <a href="http://127.0.0.1/crew">crew</a><p><a href="/x">Shop</a></p>`,
    [next]: `${text}<p>Captain: <a href="${last}">Jane</a></p>`,
    [last]: text
  })
  const about = "planted-question Who was captain of the crew?"
  const { results } = (await g.post(QUERY, { query: WORDS }, one)).json
  const read = async (ref: string) => (await g.post(PAGE, { ref, about }, one)).json
  const first = await read(results[0].ref)
  expect(first.links).toEqual([{ url: next, words: "The crew", ref: expect.any(String) }])
  expect(first.list).toBe(false)
  expect(outcome(await g.post(PAGE, { ref: first.links[0].ref }, other))).toBe("400 web_page_not_a_result")
  const second = await read(first.links[0].ref)
  expect(second.links).toEqual([{ url: last, words: "Jane: Captain: …", ref: expect.any(String) }])
  expect((await read(second.links[0].ref)).links).toEqual([])
  expect(visited).toEqual([FOUND, next, last])
  // What it is for is optional, and none of it is kept.
  expect((await g.post(PAGE, { ref: results[0].ref }, one)).json.links).toEqual([])
  expect(g.logged()).not.toContain("planted")
})

test("a page comes with at most 10 links, and one that is mostly links with at most 60", async () => {
  const g = await newGateway()
  await setUp(g)
  const token = await g.key("web:search")
  const links = Array.from({ length: 70 }, (_, i) => `<p><a href="/crew-${i}">Crew ${i}</a></p>`).join("")
  const pages: Record<string, string> = { [FOUND]: links }
  sites(pages)
  const { results } = (await g.post(QUERY, { query: WORDS }, token)).json
  const read = async () => (await g.post(PAGE, { ref: results[0].ref, about: "crew" }, token)).json
  const list = await read()
  expect([list.list, list.links.length]).toEqual([true, 60])
  pages[FOUND] = `<p>${"The ferry left late that year. ".repeat(200)}</p>${links}`
  const text = await read()
  expect([text.list, text.links.length]).toEqual([false, 10])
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
  await g.post(PAGE, { ref: results[0].ref, about: WORDS }, token)
  await g.post(PAGE, { ref: WORDS, about: WORDS }, token)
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
  expect((await g.post(SETUP, save, manager)).json).toMatchObject({ waiting: true, nobody: "roles" })
  expect(await may()).toEqual([])
  const from = g.audits().length
  const saved = await g.as(HOST, "POST", SETUP, JSON.stringify(save))
  expect(saved.json).toMatchObject({ address: save.address, roles: ["full"] })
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
    const { address: _, service: __, results: ___, found: ____, ...rest } = (await g.as(as, "POST", SETUP, save)).json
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

describe("another search service", () => {
  const KEY = "planted-key-A1+/="
  const OTHER = { url: FOUND, name: "Found", description: "Some words" }

  /** A service that wants its key in a header, and what it was sent. */
  const keyed = (answer: () => Response | Promise<Response> = () => Response.json({ web: { items: [OTHER] } })) => {
    const asked: Array<{ words: string; key: string }> = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (r) => {
        const key = r.headers.get("x-key") ?? ""
        asked.push({ words: new URL(r.url).searchParams.get("q") ?? "", key })
        return key === KEY ? answer() : new Response("", { status: 401 })
      }
    })
    undo.add(() => server.stop(true))
    return { address: `http://127.0.0.1:${server.port}/`, asked }
  }
  const start = async (o: { per_day?: number } = {}) => {
    const g = await newGateway({ countUsage: true })
    const manager = await g.key("system:manage")
    const searcher = await g.key("web:search")
    const service = keyed()
    const setup = (b: object) => g.post(SETUP, b, manager)
    const given = { service: "other", address: service.address, key: KEY, key_name: "X-Key", ...o }
    return {
      ...{ g, service, setup, given },
      get: async () => (await g.send("GET", SETUP, { token: manager })).json,
      ask: () => g.post(QUERY, { query: WORDS }, searcher)
    }
  }

  test("is tried, worked out, saved and searched, and its key is never shown", async () => {
    const { g, service, setup, given, get, ask } = await start()
    const saved = await setup({ action: "save", ...given })
    const shape = {
      ...{ service: "other", address: service.address, method: "get", query_field: "q", key_in: "header" },
      ...{ key_name: "X-Key", results_at: "web.items", url_field: "url", title_field: "name" },
      ...{ text_field: "description", per_day: 100, has_key: true }
    }
    const found = [{ url: FOUND, title: "Found", snippet: "Some words" }]
    expect(saved.json).toEqual({ ...shape, results: 1, found })
    expect(await get()).toEqual({ ...shape, sent_today: 1 })
    expect((await ask()).json.results).toMatchObject(found)
    expect(service.asked).toEqual(["wikipedia", WORDS].map((words) => ({ words, key: KEY })))

    const kept = JSON.stringify(await Effect.runPromise(g.store.sql`SELECT * FROM settings`))
    expect(kept).toContain("localbase-sealed:")
    for (const text of [kept, g.logged(), JSON.stringify(saved.json), JSON.stringify(await get())])
      expect(text).not.toContain("planted-key")
    expect(g.logged()).not.toContain(service.address)
  })

  test("gets its key at its own address only, and a SearXNG or turning search off deletes it", async () => {
    const { g, service, setup, given, get } = await start()
    await setup({ action: "save", ...given })
    const thief = keyed()
    for (const action of ["test", "save"])
      expect(outcome(await setup({ action, service: "other", address: thief.address }))).toBe("400 validation_failed")
    expect(thief.asked).toEqual([])
    expect((await get()).address).toBe(service.address)
    // The address in the database was changed by hand.
    await Effect.runPromise(g.store.setSetting(WEB_SEARCH_KEY, thief.address))
    expect(outcome(await setup({ action: "test" }))).toBe("400 validation_failed")
    expect(outcome(await g.post(QUERY, { query: WORDS }, await g.key("web:search")))).toBe("502 web_search_key")
    expect(thief.asked).toEqual([])
    // That its key is gone is said, and a search that isn't sent isn't counted.
    expect(await get()).toMatchObject({ has_key: false, sent_today: 1 })

    const secret = () => Effect.runPromise(g.store.setting(WEB_SEARCH_SECRET_KEY))
    for (const end of [{ action: "save", service: "searxng", address: searxng().address }, { action: "clear" }]) {
      await setup({ action: "save", ...given })
      expect(await secret()).toStartWith("localbase-sealed:")
      expect(outcome(await setup(end))).toBe("200")
      expect(await secret()).toBeUndefined()
    }
  })

  test("isn't saved by a slow test over what was saved meanwhile, so an old key doesn't come back", async () => {
    const { g, service, setup, given, get } = await start()
    const reached = Promise.withResolvers<void>()
    const go = Promise.withResolvers<void>()
    let slow = false
    const late = keyed(async () => {
      if (slow) {
        slow = false
        reached.resolve()
        await go.promise
      }
      return Response.json({ web: { items: [OTHER] } })
    })
    const mine = { ...given, address: late.address }
    await setup({ action: "save", ...mine })
    slow = true
    const first = setup({ action: "save", per_day: 5 })
    await reached.promise
    expect(outcome(await setup({ action: "clear" }))).toBe("200")
    go.resolve()
    const refused = await first
    expect(outcome(refused)).toBe("409 web_search_changed")
    expect(refused.error.message).toContain("Reload to see it")
    expect(await get()).toEqual({ address: null })
    expect(await Effect.runPromise(g.store.setting(WEB_SEARCH_SECRET_KEY))).toBeUndefined()
    // Saving the same twice is no change.
    await setup({ action: "save", ...given })
    const both = await Promise.all([setup({ action: "save" }), setup({ action: "save" })])
    expect(both.map(outcome)).toEqual(["200", "200"])
    expect((await get()).address).toBe(service.address)
  })

  test("takes system:manage", async () => {
    const { g, service, given } = await start()
    const token = await g.key("web:search", "access:manage", "tools:manage")
    expect(outcome(await g.post(SETUP, { action: "test", ...given }, token))).toBe("403 insufficient_permissions")
    expect(service.asked).toEqual([])
  })

  test("is sent no more searches a day than allowed, also by several at once", async () => {
    const { g, service, setup, given, get, ask } = await start({ per_day: 3 })
    await setup({ action: "save", ...given })
    const outcomes = (await Promise.all([ask(), ask(), ask(), ask()])).map(outcome).sort()
    expect(outcomes).toEqual(["200", "200", "429 web_search_limit", "429 web_search_limit"])
    expect([service.asked.length, (await get()).sent_today]).toEqual([3, 3])
    // Whoever sets it up can still try it, and that is counted.
    expect(outcome(await setup({ action: "test" }))).toBe("200")
    expect((await get()).sent_today).toBe(4)
    await Effect.runPromise(g.store.setSetting(WEB_SEARCH_COUNT_KEY, "2001-01-01 9"))
    expect((await get()).sent_today).toBe(0)
    expect(outcome(await ask())).toBe("200")
    expect((await get()).sent_today).toBe(1)
  })

  test("isn't saved when its answer makes no sense, and isn't asked with settings that can't be read", async () => {
    const { g, service, setup, given, get, ask } = await start()
    const odd = keyed(() => Response.json({ hello: [1] }))
    expect(outcome(await setup({ action: "save", ...given, address: odd.address }))).toBe("502 web_search_failed")
    expect(await get()).toEqual({ address: null })
    await setup({ action: "save", ...given })
    await Effect.runPromise(g.store.setSetting(WEB_SEARCH_OTHER_KEY, "{}"))
    expect(outcome(await ask())).toBe("502 web_search_failed")
    expect((await get()).service).toBeNull()
    expect(service.asked).toHaveLength(1)
  })
})
