// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Asking a search service that isn't SearXNG: how it is asked, what is taken from its answer, and where its key goes. */
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Effect, Result } from "effect"
import { type Chosen, type Given, meant } from "../../src/websearch/chosen.ts"
import { KNOWN, PLAIN } from "../../src/websearch/known.ts"
import { ask, keyMayGo, otherAddress, readShape, type Shape, workedOut, wrongIn } from "../../src/websearch/other.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
afterEach(undo.run)

const KEY = "planted-key-Z9+/="
const PAGE = "https://ferry.example/times"
const HIT = { url: PAGE, title: "Ferry times", snippet: "Every hour" }
const READ = { results_at: "results", url_field: "url", title_field: "title", text_field: "snippet" }

interface Asked {
  readonly url: URL
  readonly method: string
  readonly headers: Headers
  readonly body: string
}

const serve = (answer: (r: Request) => Response | Promise<Response> = () => Response.json({ results: [HIT] })) => {
  const asked: Array<Asked> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (r) => {
      asked.push({ url: new URL(r.url), method: r.method, headers: r.headers, body: await r.clone().text() })
      return answer(r)
    }
  })
  undo.add(() => server.stop(true))
  return { address: `http://127.0.0.1:${server.port}/api`, asked }
}

const searching = (address: string, shape: Partial<Shape> = {}, key = KEY, learn = false, timeoutMs?: number) =>
  ask({ address, key, shape: { ...PLAIN, ...READ, ...shape } }, "tides & ferries", 8, learn, undefined, timeoutMs)
const found = async (...given: Parameters<typeof searching>) => (await Effect.runPromise(searching(...given))).found
const failure = (...given: Parameters<typeof searching>) => Effect.runPromise(Effect.flip(searching(...given)))

describe("a request", () => {
  test.each([
    ["a bearer token", {}, `Bearer ${KEY}`, "authorization"],
    ["a header of its own", { key_name: "X-Key" }, KEY, "x-key"]
  ])("carries the key in %s, and the words in the address", async (_, shape, value, header) => {
    const { address, asked } = serve()
    expect(await found(`${address}?count=20`, shape)).toEqual([HIT])
    const [r] = asked
    expect([r!.method, r!.url.search]).toEqual(["GET", "?count=20&q=tides+%26+ferries"])
    expect(r!.headers.get(header)).toBe(value)
    expect(r!.headers.get("user-agent")).toBe("web-page-reader")
  })

  test.each(["get", "json", "form"] as const)("carries the key in a field, sent as %s", async (method) => {
    const { address, asked } = serve()
    await found(address, { method, key_in: "field", key_name: "api_key", query_field: "query" })
    const [r] = asked
    const sent =
      method === "json"
        ? JSON.parse(r!.body)
        : Object.fromEntries(method === "get" ? r!.url.searchParams : new URLSearchParams(r!.body))
    expect(sent).toEqual({ query: "tides & ferries", api_key: KEY })
    expect(r!.headers.get("authorization")).toBeNull()
  })

  test("follows no redirect, so the key goes nowhere else", async () => {
    const elsewhere = serve()
    const { address, asked } = serve(() => Response.redirect(elsewhere.address, 307))
    expect(await failure(address)).toMatchObject({ code: "web_search_failed" })
    expect([asked.length, elsewhere.asked.length]).toEqual([1, 0])
  })

  test("isn't made while its key is missing", async () => {
    const { address, asked } = serve()
    expect(await failure(address, {}, "")).toMatchObject({ code: "web_search_key" })
    expect(asked).toEqual([])
  })
})

describe("an answer", () => {
  const long = () => new Response(`{"results":["${"x".repeat(3 << 20)}"]}`)
  test.each([
    ["refuses the key", () => new Response(KEY, { status: 401 }), "web_search_key", "refused the key (401)"],
    ["is asked too often", () => new Response(KEY, { status: 429 }), "web_search_busy", "too many searches"],
    ["wants to be paid", () => new Response(KEY, { status: 402 }), "web_search_failed", "paid first"],
    ["doesn't understand", () => new Response(KEY, { status: 422 }), "web_search_failed", "didn’t understand"],
    ["breaks", () => new Response(KEY, { status: 500 }), "web_search_failed", "(500)"],
    ["sends a page", () => new Response(`<p>${KEY}`), "web_search_failed", "didn’t answer in JSON"],
    ["sends a word", () => Response.json(KEY), "web_search_failed", "didn’t answer in JSON"],
    ["sends no list", () => Response.json({ results: KEY }), "web_search_failed", "isn’t in the form"],
    ["sends other items", () => Response.json({ results: [{ link: KEY }] }), "web_search_failed", "isn’t in the form"],
    ["nests without end", () => new Response("[".repeat(100_000)), "web_search_failed", "didn’t answer in JSON"],
    ["never stops", long, "web_search_failed", "too long to read"]
  ])("says so when the service %s, and never the key or the words", async (_, answer, code, words) => {
    const e = await failure(serve(answer).address)
    expect(e).toMatchObject({ code, message: expect.stringContaining(words) })
    expect(JSON.stringify(e)).not.toContain(KEY)
    expect(JSON.stringify(e)).not.toContain("ferries")
  })

  test("that takes too long is given up", async () => {
    const e = await failure(serve(() => new Promise(() => {})).address, {}, KEY, false, 100)
    expect(e).toMatchObject({ code: "web_search_unreachable", message: expect.stringContaining("too long") })
  })

  test("without the list found nothing, which is an error only while it is set up", async () => {
    const { address } = serve(() => Response.json({ query: "x" }))
    expect(await found(address)).toEqual([])
    expect(await failure(address, {}, KEY, true)).toMatchObject({ code: "web_search_failed" })
  })

  test("gives public pages only, as plain text, each once, and at most as many as asked", async () => {
    const results = [
      { url: PAGE, title: "Ferry\u202e <b>times</b>", snippet: "Every\n hour" },
      { ...HIT, url: PAGE + "#again" },
      ...["http://127.0.0.1/admin", "http://router.lan/", "javascript:alert(1)", "https://me:pw@a.example/"].map(
        (url) => ({ url, title: "x" })
      ),
      null,
      ...Array.from({ length: 20 }, (_, i) => ({ url: `https://a.example/${i}` }))
    ]
    const got = await found(serve(() => Response.json({ results })).address)
    expect(got[0]).toEqual({ url: PAGE, title: "Ferry <b>times</b>", snippet: "Every hour" })
    expect(got.map((f) => f.url)).toEqual([PAGE, ...Array.from({ length: 7 }, (_, i) => `https://a.example/${i}`)])
  })

  test("that repeats the key doesn't pass it on, nor leads to an address that holds it", async () => {
    const results = [
      { url: PAGE, title: `Your key is ${KEY}`, snippet: KEY },
      { url: `https://a.example/?k=${encodeURIComponent(KEY)}`, title: "x" },
      { url: `https://b.example/${KEY}`, title: "x" }
    ]
    const got = await found(serve(() => Response.json({ results })).address)
    expect(got).toEqual([{ url: PAGE, title: "Your key is [the secret]", snippet: "[the secret]" }])
  })

  test("that repeats the key with something unseen in it doesn't pass it on either", async () => {
    const split = KEY.slice(0, 5) + "\u200b" + KEY.slice(5)
    const results = [{ url: PAGE, title: split, snippet: `It is ${split}` }]
    const got = await found(serve(() => Response.json({ results })).address)
    expect(got).toEqual([{ url: PAGE, title: "[the secret]", snippet: "It is [the secret]" }])
  })

  test("keeps what only looks like the key: one that everybody is given, or a very short one", async () => {
    const hit = { url: "https://a.example/republic/abc", title: "The Republic, in public", snippet: "abc" }
    const from = async (address: string, service: string, key: string) => {
      const shape = { ...PLAIN, ...READ, service }
      const answer = () => Promise.resolve(Response.json({ results: [hit] }))
      return (await Effect.runPromise(ask({ address, key, shape }, "tides", 8, false, answer))).found
    }
    const marginalia = KNOWN.find((k) => k.id === "marginalia")!.address
    expect(await from(marginalia, "marginalia", "public")).toEqual([hit])
    expect(await from("https://search.example/", "other", "abc")).toEqual([hit])
    // It is a secret of any other service, and at any other address.
    for (const [address, service, key] of [
      [marginalia, "other", "public"],
      [marginalia.replace("https:", "http:"), "marginalia", "public"],
      [marginalia.replace(".com/", ".com:8443/"), "marginalia", "public"],
      ["https://search.example/", "marginalia", "public"],
      [marginalia, "marginalia", "republic"]
    ] as const)
      expect([address, service, await from(address, service, key)]).toEqual([address, service, []])
  })

  test("has the forms of the key worked out once, however many results it has", async () => {
    const results = Array.from({ length: 200 }, () => ({ url: `https://a.example/${KEY}`, title: "x" }))
    const { address } = serve(() => Response.json({ results }))
    const encode = spyOn(globalThis, "encodeURIComponent")
    try {
      expect(await found(address)).toEqual([])
      expect(encode.mock.calls.filter(([text]) => text === KEY)).toHaveLength(1)
    } finally {
      encode.mockRestore()
    }
  })

  test("is read by what it holds itself", async () => {
    const { address } = serve(() => Response.json({ results: [HIT] }))
    expect(await found(address, { results_at: "constructor" })).toEqual([])
    expect(await failure(address, { url_field: "constructor.name" })).toMatchObject({ code: "web_search_failed" })
  })
})

describe("the form of an answer is worked out", () => {
  const open = { results_at: "", url_field: "", title_field: "", text_field: "" }
  const any = () => true
  const many = (item: object) => [item, item, item]
  type Case = [name: string, answer: unknown, list: string, url: string, title: string, text: string]
  const cases: ReadonlyArray<Case> = [
    ["a list at the top", many({ link: PAGE, name: "x" }), ".", "link", "name", ""],
    [
      "the longest of several lists, some steps in",
      { ads: [{ url: PAGE }], web: { results: many({ url: PAGE, title: "x", description: "y", icon: PAGE }) } },
      "web.results",
      "url",
      "title",
      "description"
    ],
    [
      "fields one step in",
      { hits: many({ id: "1", document: { href: PAGE, title: "x", content: "y" } }) },
      "hits",
      "document.href",
      "document.title",
      "document.content"
    ],
    ["an address of an unusual name", { found: many({ where: PAGE }) }, "found", "where", "", ""],
    [
      "an item's own fields, not its site's or its author's",
      { found: many({ favicon: { url: PAGE }, author: { name: "x", description: "y" }, where: PAGE }) },
      "found",
      "where",
      "",
      ""
    ],
    [
      "the part that its address is in",
      { found: many({ name: "id", author: { title: "Dr" }, document: { url: PAGE, name: "x", text: "y" } }) },
      "found",
      "document.url",
      "document.name",
      "document.text"
    ],
    [
      "names without a dot in them",
      { "a.b": many({ url: PAGE }), c: [{ "page.url": PAGE, link: PAGE, "the.title": "x", name: "y" }] },
      "c",
      "link",
      "name",
      ""
    ]
  ]
  test.each(cases)("from %s", (_, answer, results_at, url_field, title_field, text_field) => {
    expect(workedOut(answer, open, any)).toEqual({ results_at, url_field, title_field, text_field })
  })

  test("only where it was left open", () => {
    const answer = { a: many({ url: PAGE, link: PAGE, title: "x", name: "y" }), b: [{ url: PAGE }] }
    expect(workedOut(answer, { ...open, results_at: "b" }, any)?.results_at).toBe("b")
    expect(workedOut(answer, { ...open, url_field: "link", title_field: "name" }, any)).toMatchObject({
      url_field: "link",
      title_field: "name"
    })
  })

  test("or not at all", () => {
    for (const nothing of [{}, [], { results: [] }, { results: ["x"] }, { results: [{ url: "ftp://x" }] }])
      expect(workedOut(nothing, open, any)).toBeUndefined()
    expect(workedOut({ a: [HIT] }, { ...open, results_at: "b" }, any)).toBeUndefined()
  })

  test("without ever taking the key for a name", async () => {
    const { address } = serve(() => Response.json({ [KEY]: [HIT], results: [{ ...HIT, [KEY]: PAGE }] }))
    const { shape } = await Effect.runPromise(searching(address, open, KEY, true))
    expect(shape).toMatchObject(READ)
  })
})

describe("what somebody gives", () => {
  const SAVED: Chosen = { address: "https://a.example/s", shape: { ...PLAIN, ...READ }, key: KEY }
  const take = (given: Given, kept?: Chosen) => Result.getOrThrow(meant(given, kept))
  const wrong = (given: Given, kept?: Chosen) => {
    const r = meant(given, kept)
    return r._tag === "Failure" ? r.failure.field : "nothing"
  }

  test("is of the kind that is saved unless another is named, and a SearXNG when none is", () => {
    const searxng = { address: "http://192.168.1.20:8080", shape: undefined, key: "" }
    expect(take({ address: "http://192.168.1.20:8080/" })).toEqual(searxng)
    expect(take({ address: "http://192.168.1.20:8080/" }, searxng)).toEqual(searxng)
    expect(take({}, searxng)).toEqual(searxng)
    expect(take({ service: "searxng", address: "http://192.168.1.20:8080/" }, SAVED)).toEqual(searxng)
    expect(take({ address: SAVED.address }, SAVED)).toEqual(SAVED)
    expect(wrong({ address: "http://192.168.1.20:8080/" }, SAVED)).toBe("key")
    expect(wrong({ address: SAVED.address }, { ...SAVED, shape: "unreadable" })).toBe("service")
  })

  test("leaves the rest as it was", () => {
    expect(take({}, SAVED)).toEqual(SAVED)
    expect(take({ per_day: 5, key: "another-key" }, SAVED)).toEqual({
      ...SAVED,
      shape: { ...PLAIN, ...READ, per_day: 5 },
      key: "another-key"
    })
  })

  test("keeps the key for its own address only", () => {
    for (const address of ["https://evil.example/s", "https://a.example/other", "https://a.example/s?x=1"]) {
      expect(wrong({ service: "other", address }, SAVED)).toBe("key")
      expect(take({ service: "other", address, key: "typed-again" }, SAVED).key).toBe("typed-again")
      expect(take({ service: "other", address, key_in: "none" }, SAVED).key).toBe("")
      // As another service, it is asked without one.
      expect(take({ service: "kagi", address }, SAVED).key).toBe("")
    }
    expect(wrong({}, { ...SAVED, key: "" })).toBe("key")
    expect(take({ key_in: "none" }, SAVED)).toMatchObject({ key: "", shape: { key_in: "none" } })
  })

  test.each([
    [{ service: "nobody" }, "service"],
    [{ service: "other" }, "address"],
    [{ service: "other", address: "https://me:pw@a.example" }, "address"],
    [{ service: "other", address: "https://a.example", method: "PUT" }, "method"],
    [{ service: "other", address: "https://a.example", query_field: "a b" }, "query_field"],
    [{ service: "other", address: "https://a.example", key: KEY, key_name: "Host" }, "key_name"],
    [{ service: "other", address: "https://a.example", key: KEY, key_in: "field", key_name: "q" }, "key_name"],
    [{ service: "other", address: "https://a.example", key: KEY, key_in: "none" }, "key_in"],
    [{ service: "other", address: "https://a.example", key: "a\nb" }, "key"],
    [{ service: "other", address: "http://a.example", key: KEY }, "address"],
    [{ service: "other", address: "https://a.example", results_at: "a..b" }, "results_at"],
    [{ service: "other", address: "https://a.example", url_field: "a b" }, "url_field"],
    [{ service: "other", address: "https://a.example", per_day: -1 }, "per_day"],
    [{ address: "https://a.example", key: KEY }, "key"]
  ] as ReadonlyArray<[Given, string]>)("%j is refused for its %s", (given, field) => {
    expect(wrong(given)).toBe(field)
  })

  test("a key goes over the internet only where nobody can read it", () => {
    for (const a of ["https://a.example", "http://127.0.0.1:1", "http://192.168.1.2", "http://box", "http://box.lan"])
      expect([a, keyMayGo(a)]).toEqual([a, true])
    for (const a of ["http://[::1]:1", "http://[fd00::1]/", "http://[::ffff:192.168.1.2]/"])
      expect([a, keyMayGo(a)]).toEqual([a, true])
    for (const a of ["http://[2606:4700:4700::1111]/", "http://[::ffff:8.8.8.8]/"])
      expect([a, keyMayGo(a)]).toEqual([a, false])
    for (const a of ["http://a.example", "http://8.8.8.8", "http://lan.example"])
      expect([a, keyMayGo(a)]).toEqual([a, false])
  })
})

test("the ready-filled services are whole, and go over https", () => {
  for (const { id, address, shape } of KNOWN) {
    expect([id, otherAddress(address), readShape(JSON.stringify(shape))]).toEqual([id, address, shape])
    expect([shape.service, address.startsWith("https://"), shape.per_day > 0]).toEqual([id, true, true])
  }
})

test("a kept form that this version can't use isn't used", () => {
  const whole = { ...PLAIN, ...READ }
  expect(wrongIn(whole)).toBeUndefined()
  expect(readShape(JSON.stringify(whole))).toEqual(whole)
  for (const broken of [
    "{",
    "{}",
    ...[{ method: "PUT" }, { results_at: "" }, { key_name: "a b" }].map((b) => JSON.stringify({ ...whole, ...b }))
  ])
    expect(readShape(broken)).toBeUndefined()
})
