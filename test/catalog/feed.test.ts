// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The catalog feed: its document, its settings, and refreshing it into the cache. */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { annotationJson, parseAnnotations } from "../../src/catalog/annotations.ts"
import { builtInEntries } from "../../src/catalog/builtin.ts"
import { Catalog, loadLayers } from "../../src/catalog/catalog.ts"
import {
  feedCacheDir,
  feedChecksum,
  feedSettings,
  feedSettingsPath,
  readRemoteLayer,
  loadRoot,
  MAX_FEED_BYTES,
  parseFeed,
  refreshFeed,
  status,
  writeFeedSettings
} from "../../src/catalog/feed.ts"
import { writeUserEntry } from "../../src/catalog/user.ts"
import { renderFeed } from "../../src/catalog/feedgen.ts"
import { makeFeedCheck } from "../../src/catalog/scheduler.ts"
import { MARKER_NAME } from "../../src/root/files.ts"
import { failureOf, run, serveLocal, setEnv } from "../effects.ts"
import { REPO } from "../fixture.ts"
import { PICTURES, safetensorsHeader } from "../models/pictures.ts"
import { capture } from "../runtime/logs.ts"
import { tempDir } from "../tempDirs.ts"

const PUBLISHED = fs.readFileSync(join(REPO, "catalog/feed-v2.json"), "utf8")
const PLAIN = "must use https:// (plain http:// is allowed only for localhost)"

test("a picture model added before has the family of its own file, once that is here", async () => {
  const root = tempDir()
  const file = join(root, "models", "image", "mine.safetensors")
  const { kind, ...entry } = builtInEntries().find((e) => (e as { kind: string }).kind === "image") as {
    kind: string
    [k: string]: unknown
  }
  const mine = {
    ...{ ...entry, kind, modelId: "mine", family: "DreamShaper", imageRuntime: undefined },
    artifacts: [{ filename: "mine.safetensors", expectedSizeBytes: 9, sha256: "a".repeat(64), role: "primary" }]
  }
  await run(writeUserEntry(root, JSON.parse(JSON.stringify(mine))))
  const family = async () => (await run(loadRoot(root))).byId("mine")?.family
  expect(await family()).toBe("DreamShaper")
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, safetensorsHeader(PICTURES.sd1))
  expect(await family()).toBe("Stable-Diffusion")
  // A guess from the size doesn't outlast a file that says otherwise, but a name that nothing goes by does.
  await run(writeUserEntry(root, JSON.parse(JSON.stringify({ ...mine, family: "Stable-Diffusion" }))))
  fs.writeFileSync(file, safetensorsHeader(PICTURES.refiner))
  expect(await family()).toBe("Unknown")
  fs.writeFileSync(file, "not a header")
  expect(await family()).toBe("Stable-Diffusion")
  await run(writeUserEntry(root, JSON.parse(JSON.stringify(mine))))
  fs.writeFileSync(file, safetensorsHeader(PICTURES.refiner))
  expect(await family()).toBe("DreamShaper")
})

test("annotations are read, applied to the models they are for, and skipped when invalid", () => {
  const golden = JSON.parse(fs.readFileSync(join(import.meta.dir, "testdata/annotations.json"), "utf8"))
  const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null))
  const { annotations, skipped } = parseAnnotations(golden.annotations.items)
  expect({ annotations: annotations.map(annotationJson), skipped } as unknown).toEqual(golden.annotations.result)

  const published = parseAnnotations(Result.getOrThrow(parseFeed(PUBLISHED)).annotationItems)
  expect({ annotations: published.annotations.length, skipped: published.skipped }).toEqual(golden.published)
  const catalog = Effect.runSync(loadLayers("", { url: "feed", entries: [], annotations: published.annotations }))
  for (const { modelId, ...expected } of golden.application) {
    const spec = catalog.byId(modelId)!
    const [summary, peaks, unsupported] = [
      ...[catalog.annotationSummaryFor(spec), catalog.plannableFeedPeaks(spec), catalog.effectiveUnsupported(spec)]
    ].map(plain)
    expect({ summary, peaks, unsupported }, modelId).toEqual(expected)
  }
})

test("the published feed is what its sources make", async () => {
  const measurements = fs.readFileSync(join(REPO, "assets/memory-measurements.json"), "utf8")
  expect(await run(renderFeed(measurements, join(REPO, "assets/catalog")))).toBe(PUBLISHED)
})

const feedOf = (models: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}) => {
  const body = { models, annotations: [] }
  return { format: "localbase-catalog-feed", schemaVersion: 2, sha256: feedChecksum(body), ...body, ...extra }
}

describe("a feed document", () => {
  test.each([
    ["the published feed", PUBLISHED],
    ["one that is formatted another way", JSON.stringify(feedOf([]), null, 4)],
    ["a newer version that says it can be read", JSON.stringify(feedOf([], { schemaVersion: 3, minReaderVersion: 2 }))]
  ])("is read: %s", (_, text) => {
    expect(Result.isSuccess(parseFeed(text))).toBe(true)
  })

  const NOT_A_FEED = "not a LocalBase catalog feed"
  test.each<[string, Record<string, unknown> | string, string]>([
    ["not JSON", "x", "The feed is not JSON."],
    ["an array", "[]", NOT_A_FEED],
    ["another format", { format: "other" }, NOT_A_FEED],
    ["a version that is text", { schemaVersion: "2" }, NOT_A_FEED],
    ["a zero minimum reader", { minReaderVersion: 0 }, NOT_A_FEED],
    ["version 1", { schemaVersion: 1 }, "uses schema version 1"],
    ["a newer minimum reader", { schemaVersion: 3, minReaderVersion: 3 }, "schema version 3"],
    ["a newer version with no minimum", { schemaVersion: 3 }, "schema version 3"],
    ["a malformed checksum", { sha256: "x" }, "malformed (sha256:"],
    ["models that are no list", { models: {} }, "malformed (models:"],
    ["annotations that are no list", { annotations: 1 }, "malformed (annotations:"],
    ["too many models", { models: Array.from({ length: 5001 }, () => 0) }, "malformed (models:"],
    ["contents its checksum does not match", { extra: 1 }, "does not match its contents"],
    ["deep nesting of lists", "[".repeat(MAX_FEED_BYTES), ""],
    ["deep nesting of objects", '{"a":'.repeat(MAX_FEED_BYTES / 5), ""]
  ])("is refused: %s", (_, change, problem) => {
    const read = parseFeed(typeof change === "string" ? change : JSON.stringify(feedOf([], change)))
    expect(Result.isFailure(read) && read.failure.message).toContain(problem)
  })
})

describe("the feed's address", () => {
  test("comes from the environment, the root's settings, then is off", async () => {
    const root = tempDir()
    const read = (env = "") => feedSettings(root, env)
    const save = (address: string) => run(writeFeedSettings(root, address))
    expect(read()).toEqual({ url: "", source: "default", problem: "" })
    await save("https://mirror.example/a<b>.json")
    expect(read()).toEqual({ url: "https://mirror.example/a<b>.json", source: "settings", problem: "" })
    expect(read("off")).toEqual({ url: "", source: "environment", problem: "" })
    expect(read("https://other.example/f.json").url).toBe("https://other.example/f.json")
    await save("")
    expect(read()).toEqual({ url: "", source: "settings", problem: "" })
    expect((await failureOf(writeFeedSettings(root, "http://example.com")))?.message).toBe(PLAIN)
  })

  test.each([
    ["{", "not JSON"],
    ["[]", "object"],
    [`{"url":"https://a.example","x":1}`, "x: unknown field"],
    ["{}", "url: is required"],
    [`{"url":""}`, "url is not a URL"],
    [`{"url":1}`, "url:"],
    [`{"url":"ftp://a"}`, "url must use https://"]
  ])("is off, with a problem told, when the settings are %s", (text, problem) => {
    const root = tempDir()
    fs.writeFileSync(feedSettingsPath(root), text)
    const settings = feedSettings(root, "")
    expect([settings.url, settings.source]).toEqual(["", "default"])
    expect(settings.problem).toContain(problem)
  })
})

const community = (id: string) => ({
  ...builtInEntries().find((e) => e["kind"] === "stt"),
  ...{ modelId: id, source: "https://huggingface.co/community/tiny" },
  artifacts: [{ ...{ sourcePath: id, filename: id, expectedSizeBytes: 4096, sha256: "c".repeat(64) }, role: "primary" }]
})

const newRoot = () => {
  const root = tempDir()
  fs.writeFileSync(join(root, MARKER_NAME), "{}")
  return root
}

describe("a refresh", () => {
  test("downloads nothing until the user turns the feed on", async () => {
    const root = newRoot()
    let asked = 0
    const answer = async () => {
      asked++
      return Response.json(feedOf([community("one")]))
    }
    const fetch = Object.assign(answer, { preconnect: globalThis.fetch.preconnect })
    const refresh = () => run(refreshFeed(root, { force: true, fetch }))
    expect([(await refresh()).outcome, asked]).toEqual(["disabled", 0])
    await run(writeFeedSettings(root, "https://feed.example/f.json"))
    expect([(await refresh()).outcome, asked]).toEqual(["updated", 1])
    const cached = async () => (await run(readRemoteLayer(root))) !== undefined
    expect(await cached()).toBe(true)
    fs.rmSync(feedSettingsPath(root))
    expect(await cached()).toBe(false)
  })

  /** Makes this address the feed's, and refreshes it into root. */
  const refreshFrom = (address: string, root = newRoot(), options: Parameters<typeof refreshFeed>[1] = {}) => {
    setEnv({ LOCALBASE_CATALOG_FEED_URL: address })
    return run(refreshFeed(root, { force: true, ...options }))
  }

  const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } })

  test.each<[string, (port: number) => string, string | undefined, number]>([
    ["its own host", () => "/feed.json", undefined, 1],
    ["another host", (port) => `http://localhost:${port}/feed.json`, "refusing to connect", 0],
    ["a plain address elsewhere", () => "http://example.com/feed.json", `redirected to a URL that ${PLAIN}`, 0],
    ["this computer by another spelling", (port) => `http://127.1:${port}/x`, `redirected to a URL that ${PLAIN}`, 0]
  ])("follows a redirect only where a feed may be: %s", async (_, location, problem, reached) => {
    let answered = 0
    const feed = serveLocal((request) => {
      if (request.url.endsWith("/moved")) return redirectTo(location(feed.port))
      answered++
      return Response.json(feedOf([community("one")]))
    })
    const refreshed = await refreshFrom(`${feed.url}/moved`)
    expect(refreshed.outcome).toBe(problem === undefined ? "updated" : "failed")
    expect(refreshed.error).toContain(problem ?? "")
    expect(answered).toBe(reached)
  })

  test.each<[string, () => Response, string]>([
    ["304 with nothing cached", () => new Response(null, { status: 304 }), "The feed server answered 304."],
    ["too much", () => new Response("x".repeat(MAX_FEED_BYTES + 1)), "The feed is larger than 8 MiB."],
    ["no feed", () => new Response("{"), "The feed is not JSON."]
  ])("fails when the server answers %s", async (_, answer, error) => {
    const root = newRoot()
    expect(await refreshFrom(serveLocal(answer).url, root)).toMatchObject({ outcome: "failed", error })
    expect(fs.existsSync(join(feedCacheDir(root), "feed.json"))).toBe(false)
  })

  test("fails when the download breaks off", async () => {
    const broken = () => new ReadableStream({ pull: (c) => c.error(new Error("connection reset by peer")) })
    const fetch = Object.assign(async () => new Response(broken()), { preconnect: globalThis.fetch.preconnect })
    expect(await refreshFrom("https://feed.example/f.json", newRoot(), { fetch })).toMatchObject({
      ...{ outcome: "failed", error: "The feed download failed (connection reset by peer)." }
    })
  })

  test("fails when the feed can't be reached or cached", async () => {
    const root = newRoot()
    fs.writeFileSync(join(root, "cache"), "not a directory")
    const unreachable = await refreshFrom("http://127.0.0.1:1/feed.json", root)
    expect(unreachable.error).toStartWith("Could not reach the feed (")
    const { url } = serveLocal(() => Response.json(feedOf([community("one")])))
    const uncached = await refreshFrom(url, root)
    expect([unreachable.outcome, uncached.outcome]).toEqual(["failed", "failed"])
    expect(uncached.error).toStartWith("The feed could not be cached (")
  })

  test("downloads once a day, asks whether it changed, and keeps the last good copy", async () => {
    const root = newRoot()
    const asked: Array<string | null> = []
    const answers = {
      full: () => new Response(JSON.stringify(feedOf(models)), { headers: { etag: '"v1"' } }),
      unchanged: () => new Response(null, { status: 304 }),
      down: () => new Response(null, { status: 503 }),
      broken: () => new Response("{")
    }
    let models = [community("one")]
    let answer = answers.full
    let now = Date.parse("2026-12-01T00:00:00Z")
    const { url } = serveLocal((request) => {
      asked.push(request.headers.get("if-none-match"))
      return answer()
    })
    const refresh = (force = false) => refreshFrom(url, root, { force, now: () => now })
    const cached = (name: string) => JSON.parse(fs.readFileSync(join(feedCacheDir(root), name), "utf8"))
    const loaded = () => run(loadRoot(root))

    expect(await refresh()).toEqual({ outcome: "updated", url, error: "" })
    expect(cached("feed.json")).toMatchObject({ url, fetchedAt: "2026-12-01T00:00:00.000Z", etag: '"v1"' })
    expect(cached("state.json")).toEqual({ url, checkedAt: "2026-12-01T00:00:00.000Z", lastError: null })
    expect(fs.statSync(join(feedCacheDir(root), "feed.json")).mode & 0o777).toBe(0o600)

    expect((await refresh()).outcome).toBe("fresh")
    now += 25 * 3_600_000
    answer = answers.unchanged
    expect((await refresh()).outcome).toBe("unchanged")
    expect(asked).toEqual([null, '"v1"'])
    expect((await loaded()).byId("one")).toMatchObject({ trust: "community", layerPath: `${url}#models[0]` })

    for (const [failing, error] of [
      [answers.broken, "The feed is not JSON."],
      [answers.down, "The feed server answered 503."]
    ] as const) {
      answer = failing
      expect(await refresh(true)).toEqual({ outcome: "failed", url, error })
      expect(cached("state.json").lastError).toBe(error)
      expect((await loaded()).byId("one")).toBeDefined()
    }

    const shipped = { ...builtInEntries()[0], notes: "from the feed" } as Record<string, unknown>
    models = [community("one"), community("two"), shipped as never]
    answer = answers.full
    expect((await refresh(true)).outcome).toBe("updated")
    const catalog = await loaded()
    expect(catalog.byId(String(shipped["modelId"]))).toMatchObject({ trust: "qualified" })
    expect(catalog.byId(String(shipped["modelId"]))?.notes).not.toBe("from the feed")
    expect(await run(status(root, catalog, now))).toMatchObject({
      ...{ enabled: true, url, source: "environment", problem: null, stale: false, lastError: null, entries: 3 },
      ...{ builtIn: 1, added: ["one", "two"], skipped: 0, schemaVersion: 2, annotations: 0, annotationsSkipped: 0 }
    })
  })

  test("writes nothing into a directory that is not a root, and does nothing when the feed is off", async () => {
    const dir = tempDir()
    expect((await refreshFrom(serveLocal(() => Response.json(feedOf([]))).url, dir)).outcome).toBe("updated")
    expect(fs.existsSync(feedCacheDir(dir))).toBe(false)
    expect((await refreshFrom("off", dir)).outcome).toBe("disabled")
    expect(await run(status(dir, undefined, Date.now()))).toEqual({
      ...{ enabled: false, url: null, source: "environment", problem: null, fetchedAt: null, checkedAt: null },
      ...{ revision: null, stale: false, lastError: null, entries: 0, builtIn: 0, added: [], skipped: 0 },
      ...{ schemaVersion: null, annotations: 0, annotationsSkipped: 0 }
    })
  })

  test("that fails the same way twice is logged once, without the address's query", async () => {
    setEnv({ LOCALBASE_CATALOG_FEED_URL: "https://127.0.0.1:1/feed.json?token=x" })
    const logs = capture()
    const check = makeFeedCheck(newRoot(), new Catalog())
    await run(Effect.andThen(check, check).pipe(Effect.provide(logs.layer)))
    expect(logs.records).toMatchObject([
      {
        level: "Warn",
        message: "The remote catalog feed could not be refreshed; the last good copy stays in use.",
        ann: { event: "catalog_feed.refresh_failed" },
        attrs: { url: "https://127.0.0.1:1/feed.json" }
      }
    ])
    expect(String(logs.records[0]!.attrs["error"])).toStartWith("Could not reach the feed (")
    expect(JSON.stringify(logs.records[0])).not.toContain("token=x")
  })
})
