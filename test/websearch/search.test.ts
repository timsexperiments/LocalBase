// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Asking SearXNG, reading a page and the references that join them. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as netguard from "../../src/netguard/netguard.ts"
import { MAX_TEXT, readLinkedPage, readPage } from "../../src/websearch/page.ts"
import { REF_LIFE_MS, Refs } from "../../src/websearch/refs.ts"
import type { Fetch } from "../../src/websearch/request.ts"
import { allows } from "../../src/websearch/robots.ts"
import { search, searchAddress } from "../../src/websearch/searxng.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
afterEach(undo.run)
beforeEach(() => {
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    const was = process.env[name]
    if (was === undefined) continue
    delete process.env[name]
    undo.add(() => void (process.env[name] = was))
  }
})

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)
const failure = <A, E>(e: Effect.Effect<A, E>) => run(Effect.flip(e))

const serve = (answer: (r: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer })
  undo.add(() => server.stop(true))
  return `http://127.0.0.1:${server.port}`
}

describe("the search service's address", () => {
  test.each([
    ["https://search.example/", "https://search.example"],
    [" http://192.168.1.20:8080 ", "http://192.168.1.20:8080"],
    ["https://home.example/searxng/", "https://home.example/searxng"],
    ["https://home.example/searxng/search?q=x#y", "https://home.example/searxng"],
    ["https://me:secret@search.example", undefined],
    ["file:///etc/passwd", undefined],
    ["search.example", undefined],
    ["", undefined]
  ])("%p is kept as %p", (given, kept) => {
    expect(searchAddress(given)).toBe(kept!)
  })
})

describe("a search", () => {
  test("sends the words in a form, and nothing about who asks", async () => {
    let got: { url: string; method: string; body: string; headers: Record<string, string> } | undefined
    const address = serve(async (r) => {
      got = { url: new URL(r.url).pathname, method: r.method, body: await r.text(), headers: r.headers.toJSON() }
      return Response.json({ results: [] })
    })
    expect(await run(search(address, "tides & ferries"))).toEqual([])
    expect(got).toMatchObject({ url: "/search", method: "POST", body: "q=tides+%26+ferries&format=json" })
    const { "user-agent": agent, ...headers } = got!.headers
    expect(agent).toBe("web-page-reader")
    expect(Object.keys(headers).sort()).toEqual([
      ...["accept", "accept-encoding", "connection", "content-length", "content-type", "host"]
    ])
  })

  test("keeps public web pages only, as plain text, each once", async () => {
    const results = [
      { url: "https://dmi.example/tides#low", title: "Tides\u202e <b>today</b>", content: "Low\n at noon" },
      { url: "https://dmi.example/tides", title: "Again" },
      { url: "https://untitled.example/" },
      ...["http://127.0.0.1/admin", "http://169.254.169.254/latest", "http://router.lan/", "http://2130706433/"].map(
        (url) => ({ url, title: "private" })
      ),
      { url: "javascript:alert(1)", title: "script" },
      { url: "https://me:pw@a.example/", title: "credentials" },
      { url: `https://long.example/${"a".repeat(3000)}`, title: "long" },
      { url: 7 },
      null
    ]
    const address = serve(() => Response.json({ query: "x", results }))
    expect(await run(search(address, "x"))).toEqual([
      { url: "https://dmi.example/tides", title: "Tides <b>today</b>", snippet: "Low at noon" },
      { url: "https://untitled.example/", title: "untitled.example", snippet: "" }
    ])
  })

  test("gives at most eight results", async () => {
    const results = Array.from({ length: 30 }, (_, i) => ({ url: `https://a.example/${i}`, title: `${i}` }))
    expect(
      await run(
        search(
          serve(() => Response.json({ results })),
          "x"
        )
      )
    ).toHaveLength(8)
  })

  test.each([
    ["JSON is off", () => new Response("", { status: 403 }), "web_search_no_json", "add json under search, formats"],
    ["it is asked too often", () => new Response("", { status: 429 }), "web_search_busy", "too many searches"],
    ["it breaks", () => new Response("", { status: 500 }), "web_search_failed", "(500)"],
    ["it isn't SearXNG", () => new Response("<html>"), "web_search_failed", "isn’t SearXNG"],
    ["its engines are silent", () => Response.json({ results: [], unresponsive_engines: [["a", "timeout"]] }), "web_search_failed", "no answer from its search engines"], // prettier-ignore
    ["it answers without end", () => new Response("[".repeat(3 << 20)), "web_search_failed", "isn’t SearXNG"]
  ])("says so when %s", async (_, answer, code, words) => {
    const e = await failure(search(serve(answer), "my secret words"))
    expect(e).toMatchObject({ code, message: expect.stringContaining(words) })
    expect(JSON.stringify(e)).not.toContain("secret")
  })

  test("follows no redirect, not even to itself", async () => {
    let asked = 0
    const address = serve(() => {
      asked++
      return new Response(null, { status: 302, headers: { location: "/elsewhere" } })
    })
    expect(await failure(search(address, "x"))).toMatchObject({ code: "web_search_failed" })
    expect(asked).toBe(1)
  })

  test("says when nobody is there, or takes too long, and reaches no metadata service", async () => {
    const gone = await failure(search("http://127.0.0.1:1", "x"))
    const slow = await failure(
      search(
        serve(() => new Promise(() => {})),
        "x",
        undefined,
        100
      )
    )
    const metadata = await failure(search("http://169.254.169.254", "x"))
    expect([gone, slow, metadata].map((e) => e.code)).toEqual(Array(3).fill("web_search_unreachable"))
    expect(slow.message).toContain("too long")
  })

  test("ends its request when it is stopped", async () => {
    const left = Promise.withResolvers<void>()
    const asked = Promise.withResolvers<void>()
    const address = serve((r) => {
      r.signal.addEventListener("abort", () => left.resolve())
      asked.resolve()
      return new Promise(() => {})
    })
    const controller = new AbortController()
    const searching = Effect.runPromise(search(address, "x"), { signal: controller.signal }).catch(() => "stopped")
    await asked.promise
    controller.abort()
    expect(await searching).toBe("stopped")
    await left.promise
  })
})

const html = (body: string, headers = {}) =>
  new Response(body, { headers: { "content-type": "text/html", ...headers } })
const missing = () => new Response("", { status: 404 })
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

/** The web: public sites answer from here, and everything else is dialled under the real guard. */
const web = (sites: Record<string, (r: { headers: Headers }) => Response | Promise<Response>>) => {
  const asked: Array<string> = []
  const guarded = netguard.makeFetch({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] })
  const fetch: Fetch = async (url, init) => {
    asked.push(url.href)
    const site = sites[url.href]
    if (site !== undefined) return site({ headers: new Headers(init.headers) })
    if (url.pathname === "/robots.txt" && url.hostname.endsWith(".example")) return missing()
    return guarded(url, init)
  }
  return { asked, fetch }
}

test("a search for research takes more results, and asks one more kind of engine", async () => {
  let sent = ""
  let general = 30
  const address = serve(async (r) => {
    sent = await r.text()
    const of = (category: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ url: `https://${category}.example/${i}`, title: "T", category }))
    return Response.json({ results: [...of("news", 30), ...of("general", general)] })
  })
  const kinds = async () => {
    const found = await run(search(address, "x", undefined, undefined, { most: 20, also: "news" }))
    return [found.length, found.filter((f) => f.url.includes("news")).length]
  }
  // The other kind takes at most half, unless there is too little else.
  expect(await kinds()).toEqual([20, 10])
  general = 3
  expect(await kinds()).toEqual([20, 17])
  expect(sent).toBe("q=x&format=json&categories=general%2Cnews")
  expect(await run(search(address, "x"))).toHaveLength(8)
})

describe("a page of the results", () => {
  test("is asked for without cookies or a referrer, by a name that isn't ours, after its robots.txt", async () => {
    let headers = new Headers()
    const { asked, fetch } = web({
      "https://a.example/x": (r) => {
        headers = r.headers
        return html("<title>T</title><p>Words</p>", { "set-cookie": "a=b" })
      }
    })
    expect(await run(readPage("https://a.example/x", fetch))).toEqual({
      url: "https://a.example/x",
      title: "T",
      text: "Words",
      cut: false,
      links: [],
      list: false,
      date: ""
    })
    expect(asked).toEqual(["https://a.example/robots.txt", "https://a.example/x"])
    expect(headers.toJSON()).toEqual({
      accept: "*/*",
      "accept-encoding": "identity",
      "user-agent": "web-page-reader"
    })
  })

  test.each([
    ["this computer", "http://127.0.0.1:22/"],
    ["this network", "http://192.168.1.1/admin"],
    ["a metadata service", "http://169.254.169.254/latest/meta-data"],
    ["an address in disguise", "http://0x7f000001/"],
    ["a local name", "http://printer.local/"],
    ["a public name that resolves here", "http://rebound.test/"],
    ["a file", "file:///etc/passwd"]
  ])("that redirects to %s is not followed there", async (_, location) => {
    const { fetch } = web({ "https://a.example/x": () => redirect(location) })
    expect(await failure(readPage("https://a.example/x", fetch))).toMatchObject({ code: "web_page_blocked" })
  })

  test("may redirect, a few times, with no credentials picked up on the way", async () => {
    const { asked, fetch } = web({
      "https://a.example/x": () => redirect("https://me:pw@b.example/y#part"),
      "https://b.example/y": () => html("<p>Moved here</p>"),
      "https://a.example/loop": () => redirect("/loop")
    })
    expect(await run(readPage("https://a.example/x", fetch))).toMatchObject({
      url: "https://b.example/y",
      text: "Moved here"
    })
    expect(asked).toContain("https://b.example/robots.txt")
    expect((await failure(readPage("https://a.example/loop", fetch))).message).toContain("too many times")
    expect(asked.filter((url) => url.endsWith("/loop"))).toHaveLength(6)
  })

  test("isn't read when the site's robots.txt says no, there or where it leads", async () => {
    const robots = () => new Response("User-agent: *\nDisallow: /private")
    const { asked, fetch } = web({
      "https://a.example/x": () => redirect("https://b.example/private/y"),
      "https://b.example/robots.txt": robots,
      "https://c.example/robots.txt": () => new Response("", { status: 503 })
    })
    expect((await failure(readPage("https://a.example/x", fetch))).message).toContain("robots.txt")
    expect((await failure(readPage("https://c.example/x", fetch))).message).toContain("isn’t working")
    expect(asked.filter((url) => /private|c.example\/x/.test(url))).toEqual([])
  })

  test("read for research says where it leads: public pages, each once and not itself", async () => {
    const address = "https://a.example/x"
    const hrefs = ["/x#top", "/y", "/y#part", "https://b.example/", "http://127.0.0.1/", "file:///etc/passwd"]
    const more = ["http://me:pw@c.example/", "javascript:alert(1)", "http://["]
    const { asked, fetch } = web({
      [address]: () => html([...hrefs, ...more].map((h) => `<a href="${h}">to ${h}</a>`).join(" "))
    })
    const { links, text } = await run(readLinkedPage(address, 10, fetch))
    expect(links.map((l) => l.url)).toEqual(["https://a.example/y", "https://b.example/"])
    expect(text).toHaveLength(10)
    expect(asked).toEqual(["https://a.example/robots.txt", address])
  })

  test("that is huge is read from its start, and says it was cut", async () => {
    let sent = 0
    const endless = () =>
      html(
        new ReadableStream({
          pull: (c) => {
            sent += 65_536
            c.enqueue(new TextEncoder().encode("Tides. ".repeat(9363).slice(0, 65_536)))
          }
        }) as unknown as string
      )
    const { fetch } = web({ "https://a.example/x": endless })
    const page = await run(readPage("https://a.example/x", fetch))
    expect([page.text.length, page.cut]).toEqual([MAX_TEXT, true])
    expect(sent).toBeLessThan(4 << 20)
  })

  test("sent as gzip is unpacked as far as a page is read, and no further", async () => {
    const words = "Tides. ".repeat(30 << 20)
    const { fetch } = web({
      "https://a.example/long": () => html(Bun.gzipSync(words) as unknown as string, { "content-encoding": "gzip" }),
      "https://a.example/packed": () => html(Bun.gzipSync("<p>Fine</p>") as unknown as string),
      "https://a.example/broken": () => html(Bun.gzipSync("<p>Fine</p>").fill(255, 10) as unknown as string)
    })
    const long = await run(readPage("https://a.example/long", fetch))
    expect([long.text.length, long.cut]).toEqual([MAX_TEXT, true])
    expect(await run(readPage("https://a.example/packed", fetch))).toMatchObject({ text: "Fine", cut: false })
    expect((await failure(readPage("https://a.example/broken", fetch))).message).toContain("unpacked")
  })

  test.each(["br", "deflate", "zstd", "gzip, br", "BR"])(
    "sent as %s is refused, not read as noise",
    async (encoding) => {
      const packed = () => html("\u0001noise", { "content-encoding": encoding })
      const { fetch } = web({
        "https://a.example/x": packed,
        "https://b.example/robots.txt": packed,
        "https://b.example/x": () => html("<p>Words</p>")
      })
      expect((await failure(readPage("https://a.example/x", fetch))).message).toContain("unpacked")
      // What a robots.txt says can't be known either.
      expect(await failure(readPage("https://b.example/x", fetch))).toMatchObject({ code: "web_page_failed" })
    }
  )

  test("isn't read when a robots.txt sent as gzip says no", async () => {
    const { fetch } = web({
      "https://a.example/robots.txt": () =>
        new Response(Bun.gzipSync("User-agent: *\nDisallow: /"), { headers: { "content-encoding": "gzip" } }),
      "https://a.example/x": () => html("<p>Words</p>")
    })
    expect((await failure(readPage("https://a.example/x", fetch))).message).toContain("robots.txt")
  })

  test("that is slow is given up on", async () => {
    const drip = () => html(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(9)) }) as unknown as string)
    const { fetch } = web({ "https://a.example/x": drip })
    expect((await failure(readPage("https://a.example/x", fetch, 100))).message).toContain("too long")
  })

  test("is read in its own character set", async () => {
    const latin = new Uint8Array([...Buffer.from("<p>Sm", "latin1"), 0xf8, ...Buffer.from("rrebr</p>"), 0xf8])
    const declared = Buffer.concat([Buffer.from("<meta charset=windows-1252>"), latin])
    const { fetch } = web({
      "https://a.example/header": () =>
        new Response(latin, { headers: { "content-type": "text/html; charset=ISO-8859-1" } }),
      "https://a.example/meta": () => html(declared as unknown as string),
      "https://a.example/nonsense": () =>
        new Response("<p>ok</p>", { headers: { "content-type": "text/html; charset=nonsense" } })
    })
    expect((await run(readPage("https://a.example/header", fetch))).text).toStartWith("Smørrebr")
    expect((await run(readPage("https://a.example/meta", fetch))).text).toStartWith("Smørrebr")
    expect((await run(readPage("https://a.example/nonsense", fetch))).text).toBe("ok")
  })

  test.each([
    ["a PDF", () => new Response("%PDF", { headers: { "content-type": "application/pdf" } }), "web_page_not_text"],
    ["a page a script draws", () => html("<div id=app></div><script>draw()</script>"), "web_page_not_text"],
    ["one it may not have", () => new Response("", { status: 403 }), "web_page_failed"],
    ["one that is gone", missing, "web_page_failed"]
  ])("%s says why it can't be read, without its address", async (_, answer, code) => {
    const { fetch } = web({ "https://secret.example/x": answer })
    const e = await failure(readPage("https://secret.example/x", fetch))
    expect(e.code as string).toBe(code)
    expect(e.message).not.toContain("secret")
  })
})

test.each([
  ["", "/a", true],
  ["User-agent: *\nDisallow: /", "/a", false],
  ["User-agent: *\nDisallow:", "/a", true],
  ["User-agent: *\nDisallow: /a\nAllow: /a/b", "/a/b/c", true],
  ["User-agent: *\nDisallow: /*.php$", "/x/y.php", false],
  ["User-agent: *\nDisallow: /*.php$", "/x/y.php?z", true],
  ["User-agent: *\nDisallow: /*?", "/a?q=1", false],
  ["User-agent: other\nDisallow: /", "/a", true],
  ["User-agent: other\nUser-agent: *\nDisallow: /", "/a", false],
  ["User-agent: *\nDisallow: /\n\nUser-agent: Web-Page-Reader\nDisallow: /b", "/a", true],
  ["user-agent : * # all\n disallow : /a # not this", "/a", false]
])("robots.txt %p lets %p be read: %p", (robots, path, allowed) => {
  expect(allows(robots, "web-page-reader", new URL(path, "https://a.example"))).toBe(allowed)
})

describe("a reference to a result", () => {
  let now = 0
  const refs = new Refs(() => now)
  const ref = refs.make("ann", "https://a.example/x")

  test("opens for whoever it was made for, for an hour", () => {
    expect(refs.open("ann", ref)).toBe("https://a.example/x")
    now = REF_LIFE_MS + 1
    expect(refs.open("ann", ref)).toBeUndefined()
    now = 0
  })

  test.each([
    ["another person's", "ben", ref],
    ["an address itself", "ann", "https://a.example/x"],
    ["one with another address in it", "ann", `${btoa('[9e15,"https://evil.example"]')}.${ref.split(".")[1]}`],
    ["another gateway's", "ann", new Refs(() => 0).make("ann", "https://a.example/x")],
    ["nothing", "ann", ""]
  ])("%s opens nothing", (_, owner, given) => {
    expect(refs.open(owner, given)).toBeUndefined()
  })
})
