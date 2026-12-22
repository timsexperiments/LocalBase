// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/hub: hub_test.go (the TS goldens against the recorded Hub responses), model_info_id_test.go,
 * guard_test.go and refused_write_test.go.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { parseAnnotations } from "../../src/catalog/annotations.ts"
import { builtInCatalog, type Catalog, loadLayers } from "../../src/catalog/catalog.ts"
import { parseFeed } from "../../src/catalog/feed.ts"
import { entryChoices } from "../../src/hub/choices.ts"
import { commercialStatus, likelyKind } from "../../src/hub/classify.ts"
import { cachePath, Client, type ModelInfo, readLimited } from "../../src/hub/client.ts"
import { catalogNotes, discover, previewRepository } from "../../src/hub/discovery.ts"
import { entryJson, generateEntry, vPrediction } from "../../src/hub/entry.ts"
import {
  trimWhitespace,
  HubError,
  modelIdFor,
  parseReference,
  quantOf,
  referenceJson
} from "../../src/hub/reference.ts"
import { REPO } from "../fixture.ts"
import { fixtureHub, HUB_TESTDATA, outcome, plain, run, serve, tempDir, value } from "./helpers.ts"

interface Outcome {
  readonly ok?: unknown
  readonly error?: string | null
}

interface GoldenModel {
  readonly repo: string
  readonly info: unknown
  readonly likely: unknown
  readonly choices: Outcome
  readonly vPrediction: string | null
  readonly entries: ReadonlyArray<{ readonly selector: string | null; readonly result: Outcome }>
}

interface Golden {
  readonly models: ReadonlyArray<GoldenModel>
  readonly explicitID: Outcome
  readonly badID: Outcome
  readonly searches: ReadonlyArray<{
    readonly kind: string
    readonly query: string
    readonly limit: number
    readonly result: Outcome
  }>
  readonly previews: ReadonlyArray<{ readonly repo: string; readonly preview: Outcome; readonly notes: unknown }>
  readonly references: ReadonlyArray<{ readonly value: string; readonly result: Outcome }>
  readonly quants: ReadonlyArray<{
    readonly path: string
    readonly quant: string | null
    readonly llm: string
    readonly stt: string
    readonly image: string
  }>
  readonly licenses: ReadonlyArray<{ readonly license: string | null; readonly status: string }>
  readonly discovery: Outcome
}

// The golden document tools/golden/hub.ts wrote.
const golden = JSON.parse(fs.readFileSync(join(HUB_TESTDATA, "golden.json"), "utf8")) as Golden

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Go's check: the error's text, or the value as JSON. */
const check = (label: string, got: Result.Result<unknown, unknown>, want: Outcome) => {
  if (want.error !== undefined && want.error !== null) {
    expect(Result.isFailure(got) ? messageOf(got.failure) : "no error", label).toBe(want.error)
    return
  }
  if (Result.isFailure(got)) throw new Error(`${label}: ${messageOf(got.failure)}`)
  expect(plain(got.success), label).toEqual(plain(want.ok))
}

const fromOutcome = <A, E>(o: { readonly ok: A } | { readonly error: E }): Result.Result<A, E> =>
  "ok" in o ? Result.succeed(o.ok) : Result.fail(o.error)

const ok = <A>(r: Result.Result<A, unknown>): A => {
  if (Result.isFailure(r)) throw new Error(messageOf(r.failure))
  return r.success
}

describe("hub goldens", () => {
  test("TestHubGolden", async () => {
    const hub = fixtureHub()
    const c = new Client({ root: tempDir(), endpoint: hub.url })
    const cat = builtInCatalog()
    const infos = new Map<string, ModelInfo>()
    let entries = 0
    for (const m of golden.models) {
      const r = await outcome(c.modelInfo(m.repo))
      let infoJson: unknown
      if ("ok" in r) {
        infos.set(m.repo, r.ok)
        infoJson = {
          id: r.ok.id,
          sha: r.ok.sha,
          schedulerPrediction: r.ok.schedulerPrediction === "" ? null : r.ok.schedulerPrediction
        }
      } else infoJson = { error: messageOf(r.error) }
      expect(plain(infoJson), `${m.repo} info`).toEqual(m.info)
      if (!("ok" in r)) continue
      const info = r.ok
      expect(plain(likelyKind(info.pipelineTag, info.tags, info.id, info.library)), `${m.repo} likely`).toEqual(
        m.likely
      )
      const choices = entryChoices(info)
      check(
        `${m.repo} choices`,
        Result.map(choices, (x) => ({
          kind: x.kind,
          choices: x.files.map((f) => f.path),
          default: x.default?.path ?? null,
          pipeline: x.pipeline === "" ? null : x.pipeline,
          lora: x.lora === "" ? null : x.lora
        })),
        m.choices
      )
      const vp = vPrediction(info, "")
      expect(vp === "" ? null : vp, `${m.repo} vPrediction`).toBe(m.vPrediction)
      for (const e of m.entries) {
        entries++
        const ref = { repo: m.repo, selector: e.selector ?? "" }
        check(`${m.repo}:${ref.selector}`, Result.map(generateEntry(cat, info, ref, ""), entryJson), e.result)
      }
    }
    const whisper = infos.get("ggerganov/whisper.cpp")
    if (whisper === undefined) throw new Error("no whisper.cpp information")
    const sel = { repo: "ggerganov/whisper.cpp", selector: "ggml-base.en-q8_0.bin" }
    check(
      "explicit id",
      Result.map(generateEntry(cat, whisper, sel, "my-whisper"), (e) => e.spec),
      golden.explicitID
    )
    check(
      "bad id",
      generateEntry(cat, whisper, { repo: "ggerganov/whisper.cpp", selector: "" }, "Bad ID"),
      golden.badID
    )
    // The one model id rule (models.validId): at most 128 characters, which the hub's own pattern didn't cap.
    expect(Result.isSuccess(generateEntry(cat, whisper, sel, "a".repeat(128)))).toBe(true)
    const long = generateEntry(cat, whisper, sel, "a".repeat(129))
    expect(Result.isFailure(long) && long.failure instanceof HubError).toBe(true)
    expect(Result.isFailure(long) ? long.failure.message : "").toContain(
      "is not a usable model id; choose one with --id"
    )

    for (const s of golden.searches) {
      const r = await outcome(c.search(s.kind, s.query, s.limit))
      check(`search ${s.kind} ${s.query}`, fromOutcome(r), s.result)
    }
    for (const r of golden.references) {
      check(`reference ${r.value}`, Result.map(parseReference(r.value), referenceJson), r.result)
    }
    for (const q of golden.quants) {
      expect([
        quantOf(q.path),
        modelIdFor(q.path, "llm"),
        modelIdFor(q.path, "stt"),
        modelIdFor(q.path, "image")
      ]).toEqual([q.quant ?? "", q.llm, q.stt, q.image])
    }
    for (const l of golden.licenses) expect(commercialStatus(l.license ?? "")).toBe(l.status)
    expect(entries).toBeGreaterThan(0)
    expect(hub.misses()).toBe(0)
  })

  // Every repository previewed with the published feed's annotations in force (fit on a 64 GB
  // machine), and the feed notes.
  test("TestDiscoveryGolden", async () => {
    const hub = fixtureHub()
    const c = new Client({ root: tempDir(), endpoint: hub.url })
    const feed = ok(parseFeed(fs.readFileSync(join(REPO, "catalog", "feed-v2.json"))))
    const { annotations } = parseAnnotations(feed.annotationItems)
    const cat: Catalog = Effect.runSync(loadLayers("", { url: "feed", entries: [], annotations }))
    for (const p of golden.previews) {
      check(`preview ${p.repo}`, fromOutcome(await outcome(previewRepository(c, cat, p.repo, 64))), p.preview)
      const info = await outcome(c.modelInfo(p.repo))
      const sha = "ok" in info ? info.ok.sha : ""
      expect(plain(catalogNotes(cat, p.repo, sha)), `notes ${p.repo}`).toEqual(p.notes)
    }
    expect(hub.misses()).toBe(0)
  })

  // Search with previews (the gateway's discovery) equals TS discoverModels for the same query, 64 GB, the feed off.
  test("TestDiscoverGolden", async () => {
    const hub = fixtureHub()
    const c = new Client({ root: tempDir(), endpoint: hub.url })
    const r = await outcome(discover(c, builtInCatalog(), "llm", "qwen coder", 64, 20, 12))
    check("discover", fromOutcome(r), golden.discovery)
    expect(hub.misses()).toBe(0)
  })

  // The recorded Hub responses the goldens replay are exactly the pinned files, none added or changed.
  test("TestFixturesPinned", () => {
    const dir = join(HUB_TESTDATA, "hub")
    const want = new Map<string, string>()
    for (const line of fs.readFileSync(join(dir, "PINS"), "utf8").trim().split("\n")) {
      const i = line.indexOf("  ")
      expect(i).toBeGreaterThan(0)
      want.set(line.slice(0, i), line.slice(i + 2))
    }
    const files = fs.readdirSync(dir).filter((n) => n.endsWith(".json"))
    expect(files.length).toBe(want.size)
    for (const f of files) {
      expect(
        createHash("sha256")
          .update(fs.readFileSync(join(dir, f)))
          .digest("hex"),
        f
      ).toBe(want.get(f) ?? "")
    }
  })
})

/** A Hub that answers every model lookup with information naming this repository id. */
const hubAnsweringId = (id: string): Client => {
  const url = serve(() => Response.json({ id, sha: "0123456789abcdef0123456789abcdef01234567" }))
  return new Client({ root: tempDir(), endpoint: url })
}

describe("model information ids", () => {
  // The id the Hub answers with is a repository id like any other. One that isn't is refused, as an
  // answer LocalBase doesn't understand, before anything is built from it or put in an address.
  test.each(["noslash", "org/repo/extra", "org/..", "../repo", "org/repo?x=1", "org/repo#x", "/repo", "org/"])(
    "TestAModelIDThatIsntARepositoryIsRefused %s",
    async (id) => {
      const r = await outcome(hubAnsweringId(id).modelInfo("org/repo"))
      expect("error" in r && r.error instanceof HubError ? r.error.message : "").toBe(
        "Hugging Face returned model information for org/repo that LocalBase does not understand."
      )
    }
  )

  // The Hub answers a renamed repository with its new name, so a valid id that differs from the one asked for is kept.
  test("TestARenamedRepositoryKeepsItsNewName", async () => {
    const info = await value(hubAnsweringId("org/new-name").modelInfo("org/old-name"))
    expect(info.id).toBe("org/new-name")
  })
})

describe("the guarded client", () => {
  // The Hub endpoint may be a private mirror the person named. Where it redirects is judged like
  // anything else, and the token does not go there.
  test("TestHubRedirectIsJudged", async () => {
    let reached = 0
    let token = 0
    const target = serve((req) => {
      reached++
      if (req.headers.get("authorization") !== null) token++
      return new Response("")
    })
    const away = target.replace("127.0.0.1", "localhost")
    const hubUrl = serve((req) =>
      new URL(req.url).pathname === "/moved"
        ? new Response(null, { status: 302, headers: { Location: away + "/x" } })
        : new Response("{}")
    )
    const c = new Client({ root: tempDir(), endpoint: hubUrl, token: "hf_secret" })
    const moved = await outcome(c.getJSON(hubUrl + "/moved", "look"))
    expect("error" in moved ? moved.error.message : "").toContain("refusing to connect")
    expect([reached, token]).toEqual([0, 0])
    expect("ok" in (await outcome(c.getJSON(hubUrl + "/ok", "look")))).toBe(true)
  })
})

describe("the response cache", () => {
  // A planted link at a cache file logs one warning: path and reason, not the body.
  test("TestCacheWriteRefusalIsLogged", async () => {
    const root = tempDir()
    fs.writeFileSync(join(root, ".localbase-root.json"), "{}", { mode: 0o600 })
    const u = "https://huggingface.co/api/models/x"
    const c = new Client({ root })
    fs.mkdirSync(dirname(cachePath(root, u)), { recursive: true, mode: 0o700 })
    const target = join(tempDir(), "victim")
    fs.writeFileSync(target, "mine", { mode: 0o644 })
    fs.symlinkSync(target, cachePath(root, u))
    const { logs } = await run(c.writeCache(u, '"private body"', Date.now()))
    const refused = logs.filter((l) => l.annotations["event"] === "root.write-refused")
    expect(refused.length).toBe(1)
    const text = JSON.stringify(logs)
    expect(text).toContain("symbolic link")
    expect(text).not.toContain("private body")
    expect(fs.readFileSync(target, "utf8")).toBe("mine")
  })

  test("a fresh copy is served from the cache, a failure falls back to it", async () => {
    const root = tempDir()
    fs.writeFileSync(join(root, ".localbase-root.json"), "{}", { mode: 0o600 })
    let answers = 0
    let status = 200
    const url = serve(() => {
      answers++
      return new Response(status === 200 ? '{"n":1}' : "down", { status })
    })
    let now = 1_000_000
    const c = new Client({ root, endpoint: url, now: () => now })
    expect(await value(c.getJSON(url + "/a", "look"))).toEqual({ body: { n: 1 }, cached: false })
    expect(await value(c.getJSON(url + "/a", "look"))).toEqual({ body: { n: 1 }, cached: true })
    expect(answers).toBe(1)
    now += 11 * 60 * 1000
    status = 503
    expect(await value(c.getJSON(url + "/a", "look"))).toEqual({ body: { n: 1 }, cached: true })
    expect(answers).toBe(2)
    status = 429
    const limited = await outcome(c.getJSON(url + "/a", "look"))
    expect("error" in limited ? limited.error.code : "").toBe("hub_rate_limited")
  })
})

describe("reading a response", () => {
  // Go reads io.LimitReader(resp.Body, 64<<20): reading stops at the limit, whatever the server sends.
  test("a body is read only up to the limit", async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(1000).fill(65))
      }
    })
    const body = await readLimited(new Response(endless), 2500)
    expect(body.length).toBe(2500)
    expect(pulled).toBeLessThan(10)
  })

  // Go ignores io.ReadAll's error: a body cut off after the headers is checked as it is, not
  // taken for an unreachable Hub, and a cached copy is not served for it.
  test("a body cut off partway is not JSON, not a connection failure", async () => {
    const root = tempDir()
    fs.writeFileSync(join(root, ".localbase-root.json"), "{}", { mode: 0o600 })
    let now = 1_000_000
    let cut = false
    const fetch: typeof globalThis.fetch = Object.assign(
      async () => {
        if (!cut) return new Response('{"n":1}')
        const broken = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"n":'))
            c.error(new Error("connection reset by peer"))
          }
        })
        return new Response(broken)
      },
      { preconnect: globalThis.fetch.preconnect }
    )
    const c = new Client({ root, endpoint: "https://hub.test", fetch, now: () => now })
    expect(await value(c.getJSON("https://hub.test/a", "look"))).toEqual({ body: { n: 1 }, cached: false })
    now += 11 * 60 * 1000
    cut = true
    const r = await outcome(c.getJSON("https://hub.test/a", "look"))
    expect("error" in r ? r.error.message : "").toBe(
      "Hugging Face sent a response that is not JSON while trying to look."
    )
  })

  // strings.TrimSpace takes U+0085 and leaves U+FEFF.
  test("trimWhitespace trims what Go trims", () => {
    expect(trimWhitespace("\u0085 a b\u3000\n")).toBe("a b")
    expect(trimWhitespace("\ufeffa\ufeff")).toBe("\ufeffa\ufeff")
  })
})
