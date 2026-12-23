// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { parseAnnotations } from "../../src/catalog/annotations.ts"
import { builtInCatalog, loadLayers } from "../../src/catalog/catalog.ts"
import { parseFeed } from "../../src/catalog/feed.ts"
import { entryChoices } from "../../src/hub/choices.ts"
import { commercialStatus, likelyKind } from "../../src/hub/classify.ts"
import { cachePath, Client } from "../../src/hub/client.ts"
import { catalogNotes, discover, previewRepository } from "../../src/hub/discovery.ts"
import { entryJson, generateEntry, vPrediction } from "../../src/hub/entry.ts"
import type { ModelInfo } from "../../src/hub/info.ts"
import { HubError, modelIdFor, parseReference, quantOf, referenceJson } from "../../src/hub/reference.ts"
import { failureOf, run, serveLocal } from "../effects.ts"
import { REPO } from "../fixture.ts"
import { capture } from "../runtime/logs.ts"
import { tempDir } from "../tempDirs.ts"
import { cachingRoot, HUB_TESTDATA, recordedHub } from "./helpers.ts"

interface Outcome {
  readonly ok?: unknown
  readonly error?: string | null
}

interface Golden {
  readonly models: ReadonlyArray<{
    readonly repo: string
    readonly info: unknown
    readonly likely: unknown
    readonly choices: Outcome
    readonly vPrediction: string | null
    readonly entries: ReadonlyArray<{ readonly selector: string | null; readonly result: Outcome }>
  }>
  readonly explicitID: Outcome
  readonly badID: Outcome
  readonly searches: ReadonlyArray<{ kind: string; query: string; limit: number; result: Outcome }>
  readonly previews: ReadonlyArray<{ readonly repo: string; readonly preview: Outcome; readonly notes: unknown }>
  readonly references: ReadonlyArray<{ readonly value: string; readonly result: Outcome }>
  readonly quants: ReadonlyArray<{ path: string; quant: string | null; llm: string; stt: string; image: string }>
  readonly licenses: ReadonlyArray<{ readonly license: string | null; readonly status: string }>
  readonly discovery: Outcome
}

const golden = JSON.parse(fs.readFileSync(join(HUB_TESTDATA, "golden.json"), "utf8")) as Golden

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value) ?? "null")
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
const orNull = (text: string) => (text === "" ? null : text)

const matches = (label: string, got: Result.Result<unknown, unknown>, want: Outcome) => {
  const outcome = Result.isFailure(got) ? { error: messageOf(got.failure) } : { ok: plain(got.success) }
  expect(outcome, label).toEqual(typeof want.error === "string" ? { error: want.error } : { ok: plain(want.ok) })
}

const resultOf = <A, E>(effect: Effect.Effect<A, E>) => run(Effect.result(effect))

test("repositories, their choices and the entries made from them come out as recorded", async () => {
  const { client, missing } = recordedHub()
  const catalog = builtInCatalog()
  const infos = new Map<string, ModelInfo>()
  for (const m of golden.models) {
    const found = await resultOf(client.modelInfo(m.repo))
    if (Result.isFailure(found)) {
      expect({ error: messageOf(found.failure) } as unknown, m.repo).toEqual(m.info)
      continue
    }
    const info = found.success
    infos.set(m.repo, info)
    const { id, sha, schedulerPrediction } = info
    expect({ id, sha, schedulerPrediction: orNull(schedulerPrediction) } as unknown, m.repo).toEqual(m.info)
    expect(plain(likelyKind(info.pipelineTag, info.tags, info.id, info.library)), m.repo).toEqual(m.likely)
    const choices = Result.map(entryChoices(info), (c) => ({
      ...{ kind: c.kind, choices: c.files.map((f) => f.path), default: c.default?.path ?? null },
      ...{ pipeline: orNull(c.pipeline), lora: orNull(c.lora) }
    }))
    matches(`${m.repo} choices`, choices, m.choices)
    expect(orNull(vPrediction(info, "")), m.repo).toBe(m.vPrediction)
    for (const { selector, result } of m.entries) {
      const entry = generateEntry(catalog, info, { repo: m.repo, selector: selector ?? "" }, "")
      matches(`${m.repo}:${selector}`, Result.map(entry, entryJson), result)
    }
  }
  const repo = "ggerganov/whisper.cpp"
  const named = (id: string, selector = "ggml-base.en-q8_0.bin") =>
    Result.map(generateEntry(catalog, infos.get(repo)!, { repo, selector }, id), (e) => e.spec)
  matches("explicit id", named("my-whisper"), golden.explicitID)
  matches("bad id", named("Bad ID", ""), golden.badID)
  expect(Result.isSuccess(named("a".repeat(128)))).toBe(true)
  const tooLong = named("a".repeat(129))
  expect(Result.isFailure(tooLong) && tooLong.failure).toBeInstanceOf(HubError)
  expect(missing).toEqual([])
})

const MACHINE = { totalGb: 64, unified: true }

test("searches, previews and catalog notes come out as recorded", async () => {
  const { client, missing } = recordedHub()
  for (const s of golden.searches) {
    matches(`${s.kind} ${s.query}`, await resultOf(client.search(s.kind, s.query, s.limit)), s.result)
  }
  matches("discovery", await resultOf(discover(client, builtInCatalog(), "llm", "qwen coder", MACHINE, 20, 12)), {
    ...golden.discovery
  })
  const feed = Result.getOrThrow(parseFeed(fs.readFileSync(join(REPO, "catalog", "feed-v2.json"))))
  const { annotations } = parseAnnotations(feed.annotationItems)
  const catalog = Effect.runSync(loadLayers("", { url: "feed", entries: [], annotations }))
  for (const p of golden.previews) {
    matches(p.repo, await resultOf(previewRepository(client, catalog, p.repo, MACHINE)), p.preview)
    const info = await resultOf(client.modelInfo(p.repo))
    const sha = Result.isSuccess(info) ? info.success.sha : ""
    expect(plain(catalogNotes(catalog, p.repo, sha)), p.repo).toEqual(p.notes)
  }
  expect(missing).toEqual([])
})

test("references, quantizations and licences are read as recorded", () => {
  for (const { value, result } of golden.references) {
    matches(value, Result.map(parseReference(value), referenceJson), result)
  }
  for (const { path, quant, ...ids } of golden.quants) {
    const [llm, stt, image] = (["llm", "stt", "image"] as const).map((kind) => modelIdFor(path, kind))
    expect({ quant: orNull(quantOf(path)), llm, stt, image } as unknown, path).toEqual({ quant, ...ids })
  }
  for (const { license, status } of golden.licenses) expect(commercialStatus(license ?? "")).toBe(status)
})

test.each(["noslash", "org/repo/extra", "org/..", "../repo", "org/repo?x=1", "org/repo#x", "/repo", "org/"])(
  "an answer naming the repository %p is refused",
  async (id) => {
    const { url } = serveLocal(() => Response.json({ id, sha: "0".repeat(40) }))
    const refused = await failureOf(new Client({ root: tempDir(), endpoint: url }).modelInfo("org/repo"))
    expect(refused).toBeInstanceOf(HubError)
    expect(refused?.message).toContain("model information for org/repo that LocalBase does not understand")
  }
)

test("a renamed repository keeps its new name", async () => {
  const { url } = serveLocal(() => Response.json({ id: "org/new", sha: "0".repeat(40) }))
  expect((await run(new Client({ root: tempDir(), endpoint: url }).modelInfo("org/old"))).id).toBe("org/new")
})

test("a redirect to another host is refused before it is reached", async () => {
  let reached = 0
  const away = serveLocal(() => (reached++, new Response("")))
  const Location = `http://localhost:${away.port}/x`
  const { url } = serveLocal((request) =>
    request.url.endsWith("/moved") ? new Response(null, { status: 302, headers: { Location } }) : new Response("{}")
  )
  const client = new Client({ root: tempDir(), endpoint: url, token: "hf_secret" })
  expect((await failureOf(client.getJSON(`${url}/moved`, "look")))?.message).toContain("refusing to connect")
  expect(reached).toBe(0)
  expect(await failureOf(client.getJSON(`${url}/ok`, "look"))).toBeUndefined()
})

test("a link planted in the response cache is refused, and the log leaves out the body", async () => {
  const [root, url, own] = [cachingRoot(), "https://huggingface.co/api/models/x", join(tempDir(), "own")]
  fs.mkdirSync(dirname(cachePath(root, url)), { recursive: true, mode: 0o700 })
  fs.writeFileSync(own, "mine")
  fs.symlinkSync(own, cachePath(root, url))
  const logs = capture()
  await run(new Client({ root }).writeCache(url, '"private body"', Date.now()).pipe(Effect.provide(logs.layer)))
  expect(logs.events("root.write-refused")).toHaveLength(1)
  expect(JSON.stringify(logs.records)).toContain("symbolic link")
  expect(JSON.stringify(logs.records)).not.toContain("private body")
  expect(fs.readFileSync(own, "utf8")).toBe("mine")
})

test("a fresh answer is cached, and a stale one stands in when the Hub fails", async () => {
  const good = () => new Response('{"n":1}')
  const down = () => new Response("down", { status: 503 })
  const cutOff = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start: (c) => {
          c.enqueue(new TextEncoder().encode('{"n":'))
          c.error(new Error("connection reset by peer"))
        }
      })
    )
  let [now, asked, answer] = [1_000_000, 0, good]
  const fetch = Object.assign(async () => (asked++, answer()), { preconnect: globalThis.fetch.preconnect })
  const client = new Client({ root: cachingRoot(), endpoint: "https://hub.test", fetch, now: () => now })
  const get = client.getJSON("https://hub.test/a", "look")
  expect(await run(get)).toEqual({ body: { n: 1 }, cached: false })
  expect([await run(get), asked]).toEqual([{ body: { n: 1 }, cached: true }, 1])
  now += 11 * 60_000
  for (answer of [down, cutOff]) expect(await run(get)).toEqual({ body: { n: 1 }, cached: true })
  expect(asked).toBe(3)
  answer = () => new Response(null, { status: 429 })
  expect((await failureOf(get))?.code).toBe("hub_rate_limited")
})
