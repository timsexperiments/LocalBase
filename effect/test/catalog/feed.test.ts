// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The catalog feed: parsing, annotations, settings, cache, refresh and status. */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { annotationJson, huggingFaceRepoOf, parseAnnotations } from "../../src/catalog/annotations.ts"
import { builtInEntries } from "../../src/catalog/builtin.ts"
import {
  DEFAULT_FEED_URL,
  FEED_URL_ENV,
  feedCacheDir,
  feedChecksum,
  feedSettings,
  feedSettingsPath,
  feedUrlProblem,
  loadRoot,
  MAX_FEED_BYTES,
  parseFeed,
  readRemoteLayer,
  refreshFeed,
  status,
  writeFeedSettings
} from "../../src/catalog/feed.ts"
import { renderFeeds } from "../../src/catalog/feedgen.ts"
import { MARKER_NAME } from "../../src/root/files.ts"
import { REPO } from "../fixture.ts"
import { layers, tempDir, value } from "./helpers.ts"

interface Golden {
  readonly annotations: {
    readonly items: ReadonlyArray<unknown>
    readonly result: { readonly annotations: ReadonlyArray<unknown>; readonly skipped: number }
  }
  readonly published: { readonly annotations: number; readonly skipped: number }
  readonly application: ReadonlyArray<{
    readonly modelId: string
    readonly summary: unknown
    readonly peaks: unknown
    readonly unsupported: unknown
  }>
  readonly urlProblems: ReadonlyArray<{ readonly url: string; readonly problem: string | null }>
}

const golden = JSON.parse(fs.readFileSync(join(import.meta.dir, "testdata/annotations.json"), "utf8")) as Golden
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null))

describe("annotations and URLs", () => {
  test("invalid annotation items are skipped and counted", () => {
    const { annotations, skipped } = parseAnnotations(golden.annotations.items)
    expect(skipped).toBe(golden.annotations.result.skipped)
    expect(plain(annotations.map(annotationJson))).toEqual(golden.annotations.result.annotations)
  })

  test.each(golden.urlProblems.map((c) => [c.url, c.problem ?? ""] as const))("feed URL %j", (u, p) => {
    expect(feedUrlProblem(u)).toBe(p)
  })

  test("published annotations apply to the built-in models", () => {
    const f = parseFeed(fs.readFileSync(join(REPO, "catalog/feed-v2.json")))
    if (!Result.isSuccess(f)) throw new Error("the published feed")
    const { annotations, skipped } = parseAnnotations(f.success.annotationItems)
    expect([annotations.length, skipped]).toEqual([golden.published.annotations, golden.published.skipped])
    const cat = layers("", { url: "feed", entries: [], annotations })
    for (const c of golden.application) {
      const s = cat.byId(c.modelId)
      expect(s).toBeDefined()
      if (s === undefined) continue
      expect(plain(cat.annotationSummaryFor(s))).toEqual(c.summary)
      expect(plain(cat.plannableFeedPeaks(s))).toEqual(c.peaks)
      expect(plain(cat.effectiveUnsupported(s))).toEqual(c.unsupported)
    }
  })
})

describe("feed documents", () => {
  test("a deeply nested feed is refused", () => {
    for (const doc of ["[".repeat(MAX_FEED_BYTES), '{"a":'.repeat(MAX_FEED_BYTES / 5)]) {
      expect(Result.isFailure(parseFeed(doc))).toBe(true)
    }
  })

  test("the published feeds are current", async () => {
    const measurements = fs.readFileSync(join(REPO, "internal/memory/measurements.json"), "utf8")
    const { v1, v2 } = await Effect.runPromise(renderFeeds(measurements, join(REPO, "internal/catalog/data")))
    expect(v1).toBe(fs.readFileSync(join(REPO, "catalog/feed.json"), "utf8"))
    expect(v2).toBe(fs.readFileSync(join(REPO, "catalog/feed-v2.json"), "utf8"))
  })

  const body = { models: [], annotations: [] }
  const doc = (extra: Record<string, unknown> = {}) => ({
    format: "localbase-catalog-feed",
    schemaVersion: 2,
    sha256: feedChecksum(body),
    ...body,
    ...extra
  })

  test.each([
    ["the published feed", fs.readFileSync(join(REPO, "catalog/feed-v2.json"), "utf8")],
    ["a reformatted document", JSON.stringify(doc(), null, 4)],
    ["a newer version that says it is readable", JSON.stringify(doc({ schemaVersion: 3, minReaderVersion: 2 }))]
  ])("%s is read", (_name, text) => {
    expect(Result.isSuccess(parseFeed(text))).toBe(true)
  })

  const notFeed = "not a LocalBase catalog feed"
  test.each([
    ["not JSON", "x", "The feed is not JSON."],
    ["an array", "[]", notFeed],
    ["another format", JSON.stringify(doc({ format: "other" })), notFeed],
    ["a string version", JSON.stringify(doc({ schemaVersion: "2" })), notFeed],
    ["a zero minimum reader", JSON.stringify(doc({ minReaderVersion: 0 })), notFeed],
    ["version 1", JSON.stringify(doc({ schemaVersion: 1 })), "uses schema version 1"],
    ["an unreadable version", JSON.stringify(doc({ schemaVersion: 3, minReaderVersion: 3 })), "schema version 3"],
    ["a newer version with no minimum", JSON.stringify(doc({ schemaVersion: 3 })), "schema version 3"],
    ["a bad sha256", JSON.stringify(doc({ sha256: "x" })), "malformed (sha256:"],
    ["models not an array", JSON.stringify(doc({ models: {} })), "malformed (models:"],
    ["annotations not an array", JSON.stringify(doc({ annotations: 1 })), "malformed (annotations:"],
    ["too many models", JSON.stringify(doc({ models: Array.from({ length: 5001 }, () => 0) })), "malformed (models:"],
    ["altered contents", JSON.stringify(doc({ extra: 1 })), "does not match its contents"]
  ])("%s is refused", (_name, text, why) => {
    const r = parseFeed(text)
    expect(Result.isFailure(r) && r.failure.message).toContain(why)
  })

  test("huggingFaceRepoOf", () => {
    expect(huggingFaceRepoOf("https://huggingface.co/org/name/tree/main")).toBe("org/name")
    expect(huggingFaceRepoOf("HTTP://HuggingFace.co/org/name")).toBe("org/name")
    expect(huggingFaceRepoOf("https://huggingface.co/org")).toBe("")
    expect(huggingFaceRepoOf("https://github.com/org/name")).toBe("")
    expect(huggingFaceRepoOf("huggingface.co/org/name")).toBe("")
  })
})

describe("settings", () => {
  test("environment, file, default", async () => {
    const root = tempDir()
    expect(feedSettings(root, undefined)).toEqual({ url: DEFAULT_FEED_URL, source: "default", problem: "" })
    expect(feedSettings(root, " off ")).toEqual({ url: "", source: "environment", problem: "" })
    expect(feedSettings(root, "http://example.com/f")).toEqual({
      url: "",
      source: "environment",
      problem: `${FEED_URL_ENV} must use https:// (plain http:// is allowed only for localhost); the feed is off.`
    })
    expect(feedSettings(root, "https://mirror.example/f.json").url).toBe("https://mirror.example/f.json")

    await value(writeFeedSettings(root, "https://mirror.example/a<b>.json"))
    expect(fs.readFileSync(feedSettingsPath(root), "utf8")).toBe(
      '{\n  "url": "https://mirror.example/a\\u003cb\\u003e.json"\n}\n'
    )
    expect(feedSettings(root, undefined)).toEqual({
      url: "https://mirror.example/a<b>.json",
      source: "settings",
      problem: ""
    })
    await value(writeFeedSettings(root, ""))
    expect(feedSettings(root, undefined)).toEqual({ url: "", source: "settings", problem: "" })
    await value(writeFeedSettings(root, "default"))
    await value(writeFeedSettings(root, "default"))
    expect(fs.existsSync(feedSettingsPath(root))).toBe(false)
    const refused = await Effect.runPromise(Effect.flip(writeFeedSettings(root, "http://example.com")))
    expect(refused.message).toBe("must use https:// (plain http:// is allowed only for localhost)")
  })

  test.each([
    ["{", "not JSON"],
    ["[]", "object"],
    [`{"url":"https://a.example","x":1}`, "x: unknown field"],
    ["{}", "url: is required"],
    [`{"url":""}`, "url is not a URL"],
    [`{"url":1}`, "url:"],
    [`{"url":"ftp://a"}`, "url must use https://"]
  ])("an invalid settings file %s", (text, why) => {
    const root = tempDir()
    fs.writeFileSync(feedSettingsPath(root), text)
    const settings = feedSettings(root, undefined)
    expect([settings.url, settings.source]).toEqual([DEFAULT_FEED_URL, "default"])
    expect(settings.problem).toContain(why)
  })
})

// ---- a feed server

const community = (id: string) => ({
  ...builtInEntries().find((e) => e["kind"] === "stt"),
  modelId: id,
  displayName: id,
  source: "https://huggingface.co/community/tiny",
  artifacts: [
    {
      sourcePath: `${id}.bin`,
      filename: `${id}.bin`,
      expectedSizeBytes: 4096,
      sha256: "c".repeat(64),
      role: "primary"
    }
  ]
})

const feedDoc = (models: ReadonlyArray<unknown>) => {
  const body = { models, annotations: [] }
  return JSON.stringify({
    format: "localbase-catalog-feed",
    schemaVersion: 2,
    minReaderVersion: 2,
    sha256: feedChecksum(body),
    ...body
  })
}

interface Route {
  status?: number
  body?: string
  headers?: Record<string, string>
}

const servers: Array<ReturnType<typeof Bun.serve>> = []
afterAll(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

const serve = (handler: (req: Request) => Route) => {
  const requests: Array<Request> = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      requests.push(req)
      const r = handler(req)
      return new Response(r.body ?? "", { status: r.status ?? 200, headers: r.headers ?? {} })
    }
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, requests }
}

const newRoot = () => {
  const root = tempDir()
  fs.writeFileSync(join(root, MARKER_NAME), "{}")
  return root
}

describe("refresh", () => {
  test("a redirect is judged by the network policy", async () => {
    let reached = 0
    const target = serve(() => {
      reached++
      return {}
    })
    const away = target.url.replace("127.0.0.1", "localhost")
    const feed = serve((req) => {
      if (new URL(req.url).pathname === "/moved") return { status: 302, headers: { location: `${away}/feed.json` } }
      reached++
      return {}
    })
    const refresh = (path: string) =>
      value(refreshFeed(tempDir(), { force: true }), { [FEED_URL_ENV]: feed.url + path })
    const res = await refresh("/moved")
    expect(res.outcome).toBe("failed")
    expect(res.error).toContain("refusing to connect")
    expect(reached).toBe(0)
    await refresh("/feed.json")
    expect(reached).toBe(1)
  })

  test("a redirect to a URL a feed may not have is refused", async () => {
    const feed = serve(() => ({ status: 301, headers: { location: "http://example.com/feed.json" } }))
    const res = await value(refreshFeed(tempDir(), { force: true }), { [FEED_URL_ENV]: feed.url })
    expect(res.error).toBe(
      "The feed redirected to a URL that must use https:// (plain http:// is allowed only for localhost)."
    )
  })

  // 127.1 is not 127.0.0.1 as written, even though both reach the same address.
  test("a redirect is judged by the host as written", async () => {
    let reached = 0
    const feed = serve((req) => {
      if (new URL(req.url).pathname === "/moved") {
        return { status: 302, headers: { location: `http://127.1:${new URL(req.url).port}/feed.json` } }
      }
      reached++
      return {}
    })
    const res = await value(refreshFeed(tempDir(), { force: true }), { [FEED_URL_ENV]: feed.url + "/moved" })
    expect(res.error).toBe(
      "The feed redirected to a URL that must use https:// (plain http:// is allowed only for localhost)."
    )
    expect(reached).toBe(0)
  })

  test("a relative redirect keeps the feed's host", async () => {
    const feed = serve((req) =>
      new URL(req.url).pathname === "/moved"
        ? { status: 302, headers: { location: "/feed.json" } }
        : { body: feedDoc([community("tiny-one")]) }
    )
    const res = await value(refreshFeed(tempDir(), { force: true }), { [FEED_URL_ENV]: feed.url + "/moved" })
    expect(res.outcome).toBe("updated")
  })

  // The state write fails quietly; the cache write says so.
  test("a cache directory that cannot be made is a failed refresh, not a crash", async () => {
    const root = newRoot()
    fs.writeFileSync(join(root, "cache"), "not a directory")
    const unreachable = await value(refreshFeed(root, { force: true }), {
      [FEED_URL_ENV]: "http://127.0.0.1:1/feed.json"
    })
    expect(unreachable.outcome).toBe("failed")
    expect(unreachable.error).toStartWith("Could not reach the feed (")

    const feed = serve(() => ({ body: feedDoc([community("tiny-one")]) }))
    const res = await value(refreshFeed(root, { force: true }), { [FEED_URL_ENV]: feed.url + "/feed.json" })
    expect(res.outcome).toBe("failed")
    expect(res.error).toStartWith("The feed could not be cached (")
  })

  test("a body that breaks off is a failed download", async () => {
    const broken: typeof globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream({
            pull: (c) => c.error(new Error("connection reset by peer"))
          }),
          { status: 200 }
        ),
      { preconnect: globalThis.fetch.preconnect }
    )
    const res = await value(refreshFeed(tempDir(), { force: true, fetch: broken }), {
      [FEED_URL_ENV]: "https://feed.example/feed.json"
    })
    expect(res).toEqual({
      outcome: "failed",
      url: "https://feed.example/feed.json",
      error: "The feed download failed (connection reset by peer)."
    })
  })

  test("a 304 without a cached copy is an ordinary answer", async () => {
    const feed = serve(() => ({ status: 304 }))
    const res = await value(refreshFeed(tempDir(), { force: true }), { [FEED_URL_ENV]: feed.url })
    expect(res.error).toBe("The feed server answered 304.")
  })

  test("download, cache, fresh, unchanged, failure kept apart from the cache", async () => {
    const root = newRoot()
    let doc = feedDoc([community("tiny-one")])
    const first = doc
    let status_ = 200
    const feed = serve((req) =>
      req.headers.get("if-none-match") === '"v1"' && status_ === 200 && doc === first
        ? { status: 304 }
        : { status: status_, body: doc, headers: { etag: '"v1"' } }
    )
    const env = { [FEED_URL_ENV]: feed.url + "/feed.json" }
    let now = Date.parse("2026-12-01T00:00:00Z")
    const refresh = (force = false) => value(refreshFeed(root, { force, now: () => now }), env)

    expect(await refresh()).toEqual({ outcome: "updated", url: env[FEED_URL_ENV]!, error: "" })
    const cached = JSON.parse(fs.readFileSync(join(feedCacheDir(root), "feed.json"), "utf8"))
    expect(Object.keys(cached)).toEqual(["url", "fetchedAt", "etag", "feed"])
    expect(cached.fetchedAt).toBe("2026-12-01T00:00:00.000Z")
    expect(cached.etag).toBe('"v1"')
    expect(fs.readFileSync(join(feedCacheDir(root), "state.json"), "utf8")).toBe(
      `{"url":"${env[FEED_URL_ENV]}","checkedAt":"2026-12-01T00:00:00.000Z","lastError":null}\n`
    )
    expect((fs.statSync(join(feedCacheDir(root), "feed.json")).mode & 0o777).toString(8)).toBe("600")

    expect((await refresh()).outcome).toBe("fresh")
    now += 25 * 60 * 60 * 1000
    expect((await refresh()).outcome).toBe("unchanged") // 304
    expect(feed.requests.at(-1)?.headers.get("if-none-match")).toBe('"v1"')

    const cat = await value(loadRoot(root), env)
    expect(cat.byId("tiny-one")?.trust).toBe("community")
    expect(cat.byId("tiny-one")?.layerPath).toBe(`${env[FEED_URL_ENV]}#models[0]`)
    const layer = await value(readRemoteLayer(root), env)
    expect(layer?.entries.length).toBe(1)

    status_ = 503
    const failed = await refresh(true)
    expect(failed).toEqual({ outcome: "failed", url: env[FEED_URL_ENV]!, error: "The feed server answered 503." })
    expect(JSON.parse(fs.readFileSync(join(feedCacheDir(root), "state.json"), "utf8")).lastError).toBe(
      "The feed server answered 503."
    )
    expect((await value(loadRoot(root), env)).byId("tiny-one")).toBeDefined()

    status_ = 200
    doc = "{"
    expect((await refresh(true)).error).toBe("The feed is not JSON.")
    doc = feedDoc([community("tiny-one"), community("tiny-two")])
    expect((await refresh(true)).outcome).toBe("updated")

    const st = await value(status(root, await value(loadRoot(root), env), now), env)
    expect(st).toMatchObject({
      enabled: true,
      url: env[FEED_URL_ENV],
      source: "environment",
      problem: null,
      stale: false,
      lastError: null,
      entries: 2,
      builtIn: 0,
      added: ["tiny-one", "tiny-two"],
      skipped: 0,
      schemaVersion: 2,
      annotations: 0,
      annotationsSkipped: 0
    })
  })

  test("a directory that is not a root gets no files; an off feed does nothing", async () => {
    const dir = tempDir()
    const feed = serve(() => ({ body: feedDoc([]) }))
    expect((await value(refreshFeed(dir), { [FEED_URL_ENV]: feed.url })).outcome).toBe("updated")
    expect(fs.existsSync(feedCacheDir(dir))).toBe(false)
    expect((await value(refreshFeed(dir), { [FEED_URL_ENV]: "off" })).outcome).toBe("disabled")
    const st = await value(status(dir, undefined, Date.now()), { [FEED_URL_ENV]: "off" })
    expect(st).toEqual({
      enabled: false,
      url: null,
      source: "environment",
      problem: null,
      fetchedAt: null,
      checkedAt: null,
      revision: null,
      stale: false,
      lastError: null,
      entries: 0,
      builtIn: 0,
      added: [],
      skipped: 0,
      schemaVersion: null,
      annotations: 0,
      annotationsSkipped: 0
    })
  })

  test("a feed that says it is too large is refused", async () => {
    const feed = serve(() => ({ body: "x".repeat(MAX_FEED_BYTES + 1) }))
    const res = await value(refreshFeed(tempDir()), { [FEED_URL_ENV]: feed.url })
    expect(res.error).toBe("The feed is larger than 8 MiB.")
  })

  test("feed entries for shipped ids never load", async () => {
    const root = newRoot()
    const builtIn: Record<string, unknown> = { ...builtInEntries()[0], notes: "from the feed" }
    const feed = serve(() => ({ body: feedDoc([builtIn, community("tiny-three")]) }))
    const env = { [FEED_URL_ENV]: feed.url }
    await value(refreshFeed(root), env)
    const cat = await value(loadRoot(root), env)
    const id = String(builtIn["modelId"])
    expect(cat.byId(id)?.trust).toBe("qualified")
    expect(cat.byId(id)?.notes).not.toBe("from the feed")
    const st = await value(status(root, cat, Date.now()), env)
    expect([st.entries, st.builtIn, st.added]).toEqual([2, 1, ["tiny-three"]])
  })
})
