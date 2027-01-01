// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Research over HTTP: whose it is, its limits, stopping it, and what is left of it after a restart. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { Effect } from "effect"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { saveAccess } from "../../../src/auth/access.ts"
import { PERMISSIONS, type Principal } from "../../../src/auth/auth.ts"
import type { Options as ResearchOptions } from "../../../src/gateway/research.ts"
import { webError } from "../../../src/websearch/errors.ts"
import { cleanupStack, tempDir } from "../../fixture.ts"
import {
  ACCESS,
  applyPolicy,
  bindEmail,
  HOST,
  keyPrincipal,
  KEYS,
  outcome,
  post,
  revokeKey,
  role,
  setScopes
} from "../admin/admin.ts"
import {
  CHAT_MODEL,
  directAccess,
  type Gateway,
  newGateway,
  type Options,
  person,
  PROVIDER,
  waitFor
} from "../gatewaytest.ts"

const RESEARCH = "/_localbase/research"
const SCOPES = ["web:search", "inference:chat"]
const SECRET = "planted-words-k3"

// Each loads a model, and a busy computer takes its time.
setDefaultTimeout(60_000)

const undo = cleanupStack()
afterEach(undo.run)

/** A web of numbered pages, each on a site of its own. */
const web = () => {
  const searched: Array<string> = []
  const read: Array<string> = []
  const seam: NonNullable<Options["research"]> = {
    searchGapMs: 0,
    search: (_, words) =>
      Effect.sync(() => {
        searched.push(words)
        const n = searched.length * 2
        return [n, n + 1].map((i) => ({ url: `https://site${i}.example/a`, title: `Site ${i}`, snippet: "" }))
      }),
    read: (url) =>
      Effect.suspend(() => {
        read.push(url)
        const site = new URL(url).hostname
        if (site.startsWith("site3.")) return Effect.fail(webError("web_page_failed", "The site is closed (403)."))
        const text = `On ${site} it is written that ferries float.\nMore.`
        return Effect.succeed({
          url,
          title: `Page of ${site}`,
          text,
          cut: false,
          links: [],
          list: false,
          date: "2025-02-01"
        })
      })
  }
  return { searched, read, seam }
}

const gateway = async (o: Options = {}, more: Partial<ResearchOptions> = {}) => {
  const w = web()
  const g = await newGateway({ fake: true, ...o, research: { ...w.seam, ...more } })
  const service = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ results: [] }) })
  undo.add(() => service.stop(true))
  const save = JSON.stringify({ action: "save", address: `http://127.0.0.1:${service.port}` })
  expect(outcome(await g.as(HOST, "POST", "/_localbase/web-search", save))).toBe("200")
  return { g, ...w }
}

const caller = (g: Gateway, token: string) => {
  const post = (path: string, body: object = {}) => g.post(RESEARCH + path, body, token)
  const get = async (id: string) => (await g.send("GET", `${RESEARCH}/${id}`, { token })).json
  const list = async () => (await g.send("GET", RESEARCH, { token })).json.data
  const until = async (id: string, ...statuses: Array<string>) => {
    let last: { status?: string } = {}
    if (!(await waitFor(15_000, async () => statuses.includes((last = await get(id)).status ?? ""))))
      throw new Error(`still ${JSON.stringify(last)}`)
    return last as any
  }
  const ask = (question: string, more: object = {}) => post("", { question, model: CHAT_MODEL, ...more })
  const planned = async (question: string, more: object = {}) => {
    const made = await ask(question, more)
    expect(outcome(made)).toBe("202")
    return until(made.json.id, "planned")
  }
  const started = async (question: string) => {
    const { id, parts } = await planned(question)
    expect(outcome(await post(`/${id}/start`, { parts }))).toBe("202")
    return id as string
  }
  return { post, get, list, until, ask, planned, started }
}

test("a plan waits, can be edited, and ends in a report whose sources were read", async () => {
  const { g, searched, read } = await gateway()
  const me = caller(g, await g.key(...SCOPES))
  const plan = await me.planned("Do ferries float?", { context: "We spoke of boats.", first_source: 5 })
  expect(plan).toMatchObject({ question: "Do ferries float?", elapsed_ms: 0, steps: [], report: "", can_write: false })
  expect(plan.parts).toEqual(["What is known: Do ferries float?", "What speaks against it: Do ferries float?"])
  // What would be sent first can be seen before anything is.
  expect(plan.first_searches).toEqual([["known things"], ["other side"]])
  expect(searched).toEqual([])
  const parts = [plan.parts[0], "My own question about ferries"]
  expect((await me.post(`/${plan.id}/start`, { parts })).json).toMatchObject({ status: "looking", parts })
  const done = await me.until(plan.id, "done")
  expect(searched).toEqual(["known things", "My own question about ferries"])
  expect(read).toHaveLength(4)
  expect(done.sources.map((s: { n: number }) => s.n)).toEqual([5, 6, 7])
  expect(done).toMatchObject({ searches: 2, pages: 3, notes: 3 })
  expect(done.steps.filter((s: { error: string }) => s.error !== "")).toMatchObject([
    { kind: "page", url: "https://site3.example/a", error: "The site is closed (403)." }
  ])
  expect(done.report).toStartWith("Yes, as far as is known [5]")
  expect(done.report).not.toContain("[8]")
})

test("a service with a limit a day is asked no more than that, and the plan says how much is left", async () => {
  const { search: _, ...seam } = web().seam
  const g = await newGateway({ fake: true, research: seam })
  const asked: Array<string> = []
  const service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (r) => {
      const n = asked.push(new URL(r.url).search)
      return Response.json({ results: [{ url: `https://site${n + 3}.example/a`, title: "Site" }] })
    }
  })
  undo.add(() => service.stop(true))
  const setup = (per_day: number) =>
    g.as(
      HOST,
      "POST",
      "/_localbase/web-search",
      JSON.stringify({ action: "save", service: "other", address: `http://127.0.0.1:${service.port}/`, per_day })
    )
  // Saving is one of them.
  expect(outcome(await setup(2))).toBe("200")
  const me = caller(g, await g.key(...SCOPES))
  const plan = await me.planned("Do ferries float?")
  expect(plan.most).toMatchObject({ searches: 1, searches_left_today: 1 })
  expect(outcome(await me.post(`/${plan.id}/start`, { parts: plan.parts }))).toBe("202")
  const done = await me.until(plan.id, "done", "failed")
  expect(done).toMatchObject({ status: "done", searches: 1 })
  // A hint it doesn't know isn't sent.
  expect(asked).toEqual(["?q=wikipedia", "?q=known+things"])
  expect(outcome(await me.ask("And planes?"))).toBe("429 web_search_limit")
  expect(outcome(await setup(0))).toBe("200")
  expect((await me.planned("And planes?")).most).toEqual({ parts: 6, searches: 12, pages: 24 })
})

test("it takes web:search and inference:chat, a question, a model and a search service", async () => {
  const { g } = await gateway()
  const may = await g.key(...SCOPES)
  const refused = "403 insufficient_permissions"
  const ask = async (token: string, body: object) => outcome(await g.post(RESEARCH, body, token))
  const question = "Why?"
  expect(await ask(await g.key("inference:chat"), { question, model: CHAT_MODEL })).toBe(refused)
  expect(await ask(await g.key("web:search"), { question, model: CHAT_MODEL })).toBe(refused)
  for (const wrong of [
    { model: CHAT_MODEL },
    { question: "x".repeat(2001), model: CHAT_MODEL },
    { question },
    { question, model: CHAT_MODEL, first_source: 9001 }
  ])
    expect(await ask(may, wrong)).toBe("400 validation_failed")
  await g.as(HOST, "POST", "/_localbase/web-search", JSON.stringify({ action: "clear" }))
  expect(await ask(may, { question, model: CHAT_MODEL })).toBe("409 web_search_not_configured")
})

test("a model that isn't there ends the plan, and says so", async () => {
  const { g } = await gateway()
  const me = caller(g, await g.key(...SCOPES))
  const made = await me.ask("Why?", { model: "no-such-model" })
  const failed = await me.until(made.json.id, "failed")
  expect(failed.error).toContain("no-such-model")
})

test("nobody sees or touches another's", async () => {
  const { g } = await gateway()
  const [me, other] = [caller(g, await g.key(...SCOPES)), caller(g, await g.key(...SCOPES))]
  const { id, parts } = await me.planned("Why?")
  const missing = "404 research_not_found"
  expect((await other.get(id)).error.code).toBe("research_not_found")
  for (const [path, body] of [
    [`/${id}/start`, { parts }],
    [`/${id}/finish`, {}],
    [`/${id}/stop`, {}]
  ] as const)
    expect(outcome(await other.post(path, body))).toBe(missing)
  expect(await other.list()).toEqual([])
  expect(await me.list()).toMatchObject([{ id, status: "planned", question: "Why?" }])
})

test("one at a time for a person, and an unstarted plan gives way", async () => {
  const { g } = await gateway()
  const me = caller(g, await g.key(...SCOPES))
  const first = await me.planned("First?")
  const id = await me.started("fake:pause 700 Second?")
  expect((await me.get(first.id)).error.code).toBe("research_not_found")
  expect(outcome(await me.ask("Third?"))).toBe("409 research_running")
  expect(outcome(await me.post(`/${id}/start`, { parts: ["x"] }))).toBe("409 research_not_planned")
  // Somebody else can, and a chat goes on beside it.
  const other = caller(g, await g.key(...SCOPES))
  expect((await other.planned("Other?")).status).toBe("planned")
  expect((await g.chat("hi", {}, { token: await g.key("inference:chat") })).status).toBe(200)
  await me.post(`/${id}/stop`)
  expect((await me.planned("Third?")).status).toBe("planned")
})

test("a chat on another model gets its turn, for one change of models there and one back", async () => {
  const model = "qwen3.5-4b-q4_k_m"
  // Each start is written down: the other model runs too briefly to be seen by looking now and then.
  const log = join(tempDir("lb-research-"), "started")
  process.env["GGML_FAKE_START_LOG"] = log
  undo.add(() => void delete process.env["GGML_FAKE_START_LOG"])
  const { g } = await gateway({ moreModels: [model] })
  const me = caller(g, await g.key(...SCOPES))
  const id = await me.started("fake:pause 500 Why?")
  expect(await waitFor(15_000, () => g.llm.running().active > 0)).toBe(true)
  expect((await g.chat("hi", { model }, { token: await g.key("inference:chat") })).status).toBe(200)
  expect((await me.get(id)).status).toBe("looking")
  await me.until(id, "done")
  expect(readFileSync(log, "utf8").match(/Qwen3\.5-\dB/g)).toEqual(["Qwen3.5-9B", "Qwen3.5-4B", "Qwen3.5-9B"])
})

test("Stop ends the request that runs, and what was found can still be written up", async () => {
  const log = join(tempDir("lb-research-"), "cancelled")
  process.env["GGML_FAKE_CANCEL_LOG"] = log
  undo.add(() => void delete process.env["GGML_FAKE_CANCEL_LOG"])
  const { g } = await gateway()
  const me = caller(g, await g.key(...SCOPES))
  const id = await me.started("fake:pause 700 Why?")
  // Something was found, and the model is at work on the next.
  const working = async () => (await me.get(id)).notes > 0 && g.llm.running().active > 0
  expect(await waitFor(15_000, working)).toBe(true)
  const stopped = (await me.post(`/${id}/stop`)).json
  expect(stopped).toMatchObject({ status: "stopped", can_write: true, report: "" })
  expect(await waitFor(5000, () => existsSync(log))).toBe(true)
  const { searches, pages } = stopped
  expect(outcome(await me.post(`/${id}/finish`))).toBe("202")
  const done = await me.until(id, "done")
  expect(done.report).toContain("[1]")
  expect([done.searches, done.pages]).toEqual([searches, pages])
})

test("Finish now writes up what is there, and needs something to write", async () => {
  const { g } = await gateway()
  const me = caller(g, await g.key(...SCOPES))
  const plan = await me.planned("fake:pause 300 Why?")
  expect(outcome(await me.post(`/${plan.id}/finish`))).toBe("409 research_nothing_found")
  await me.post(`/${plan.id}/start`, { parts: plan.parts })
  await waitFor(10_000, async () => (await me.get(plan.id)).notes > 0)
  expect(outcome(await me.post(`/${plan.id}/finish`))).toBe("202")
  const done = await me.until(plan.id, "done")
  expect(done.pages).toBeLessThan(3)
  expect(done.report).toStartWith("Yes")
})

test("a page that asks again gets only what is new", async () => {
  const { g } = await gateway()
  const token = await g.key(...SCOPES)
  const { id, version } = await caller(g, token).planned("Why?")
  const ask = async (after: number) => (await g.send("GET", `${RESEARCH}/${id}?after=${after}`, { token })).status
  expect([await ask(version), await ask(version - 1)]).toEqual([204, 200])
})

test("it is deleted when asked, and a day after it ended", async () => {
  let now = Date.now()
  const { g } = await gateway({}, { now: () => now })
  const me = caller(g, await g.key(...SCOPES))
  const dir = join(g.root.dir, "research")
  const id = await me.started("Why?")
  await me.until(id, "done")
  await waitFor(5000, () => existsSync(join(dir, id + ".json")))
  if (process.platform !== "win32") expect(statSync(join(dir, id + ".json")).mode & 0o777).toBe(0o600)
  now += 23 * 3_600_000
  expect((await me.get(id)).status).toBe("done")
  now += 2 * 3_600_000
  expect((await me.get(id)).error.code).toBe("research_not_found")
  expect(await waitFor(5000, () => readdirSync(dir).length === 0)).toBe(true)
  const next = await me.started("Again?")
  expect((await g.send("DELETE", `${RESEARCH}/${next}`, { token: await g.key(...SCOPES) })).status).toBe(404)
})

test("a gateway that restarts keeps the report, and what an unfinished one found", async () => {
  const record = (id: string, more: object) => ({
    ...{ id, owner: "local", model: CHAT_MODEL, from: 1, question: "Why?", createdAt: Date.now(), startedAt: 1 },
    ...{ endedAt: 0, level: 1, parts: [{ question: "Why?", searches: ["why"] }], steps: [], missing: [], error: "" },
    sources: [{ n: 1, url: "https://a.example/", title: "A", date: "", copyOf: 0 }],
    notes: [{ part: 0, source: 1, claim: "It is so.", quote: "it is indeed so", when: "" }],
    ...{ report: "", interrupted: false, status: "looking", ...more }
  })
  const configure: NonNullable<Options["configure"]> = async ({ root }) => {
    const dir = join(root.dir, "research")
    mkdirSync(dir, { mode: 0o700 })
    const put = (name: string, v: unknown) =>
      writeFileSync(join(dir, name + ".json"), JSON.stringify(v), { mode: 0o600 })
    put("research_a", record("research_a", {}))
    put("research_b", record("research_b", { status: "done", report: "The report [1].", endedAt: Date.now() }))
    put("research_c", { ...record("research_x", {}) })
    writeFileSync(join(dir, "research_d.json"), "{", { mode: 0o600 })
    return {}
  }
  const { g } = await gateway({ noAuth: true, configure })
  const me = caller(g, "")
  expect((await me.get("research_b")).report).toBe("The report [1].")
  expect(await me.get("research_a")).toMatchObject({
    status: "stopped",
    can_write: true,
    error: "LocalBase restarted while this was going."
  })
  expect(await me.list()).toHaveLength(2)
  await me.post("/research_a/finish")
  expect((await me.until("research_a", "done")).report).toContain("[1]")
})

test("closing the gateway stops a research and writes its file", async () => {
  const { g } = await gateway()
  const me = caller(g, await g.key(...SCOPES))
  const id = await me.started("fake:pause 5000 Why?")
  await waitFor(5000, async () => (await me.get(id)).searches > 0)
  await Effect.runPromise(g.server.stopRuns(2000))
  const kept = JSON.parse(readFileSync(join(g.root.dir, "research", id + ".json"), "utf8"))
  expect(kept).toMatchObject({ status: "stopped", interrupted: true })
  expect(outcome(await me.ask("More?"))).toStartWith("503")
})

test("turning web search off ends the searching", async () => {
  const { g } = await gateway()
  const me = caller(g, await g.key(...SCOPES))
  const { id, parts } = await me.planned("Why?")
  await g.as(HOST, "POST", "/_localbase/web-search", JSON.stringify({ action: "clear" }))
  await me.post(`/${id}/start`, { parts })
  expect((await me.until(id, "failed")).error).toBe("Web search was turned off on this LocalBase.")
})

test("a key that is revoked ends its research, and another's goes on", async () => {
  const { g } = await gateway()
  const { id: keyId, raw } = await g.apiKey(SCOPES)
  const other = caller(g, await g.key(...SCOPES))
  const id = await caller(g, raw).started("fake:pause 300 Why?")
  const theirs = await other.started("Why?")
  await waitFor(15_000, () => g.llm.running().active > 0)
  await g.as(HOST, "POST", KEYS, JSON.stringify(revokeKey(keyId)))
  // Nobody can ask for it any more, so its file tells.
  const kept = () => JSON.parse(readFileSync(join(g.root.dir, "research", id + ".json"), "utf8"))
  expect(await waitFor(15_000, () => kept().status === "failed")).toBe(true)
  expect(kept().error).toContain("may no longer do research")
  await other.until(theirs, "done")
})

test("who may go on is asked of the key, the role and the account as they are now", async () => {
  const g = await newGateway({ whole: true, access: directAccess() })
  await Effect.runPromise(saveAccess(g.root.dir, directAccess()))
  const still = (p: Principal) => Effect.runPromise(g.server.identity.still(p, SCOPES))
  const { id } = await g.apiKey(SCOPES)
  const key = keyPrincipal(id, ...SCOPES)
  expect(await still(key)).toBe(true)
  await post(g, KEYS, [HOST, setScopes(id, "web:search"), "200"])
  expect(await still(key)).toBe(false)
  await post(g, KEYS, [HOST, setScopes(id, ...SCOPES), "200"], [HOST, revokeKey(id), "200"])
  expect(await still(key)).toBe(false)
  expect(await still(keyPrincipal("never-made", ...SCOPES))).toBe(false)

  const sam = person("sam", SCOPES, "sam@example.com")
  const policy = (...may: Array<string>) =>
    applyPolicy(
      [role("reader", ...may), role("admin", ...PERMISSIONS)],
      [bindEmail("admin", "boss@example.com", PROVIDER), bindEmail("reader", "sam@example.com", PROVIDER)]
    )
  await post(g, ACCESS, [HOST, policy(...SCOPES), "200"])
  expect(await still(sam)).toBe(true)
  await post(g, ACCESS, [HOST, policy("inference:chat"), "200"])
  expect(await still(sam)).toBe(false)
  // A link opened on this computer and --no-auth have no account to lose.
  expect(await still(person("local", SCOPES))).toBe(true)
  await Effect.runPromise(g.store.close)
  expect((await Effect.runPromise(Effect.result(g.server.identity.still(key, SCOPES))))._tag).toBe("Failure")
  expect((await Effect.runPromise(Effect.result(g.server.identity.still(sam, SCOPES))))._tag).toBe("Failure")
})

test("searches are apart, whoever they are for", async () => {
  const at: Array<number> = []
  const { seam } = web()
  const search: NonNullable<ResearchOptions["search"]> = (address, words) => {
    at.push(Date.now())
    return seam.search!(address, words)
  }
  const { g } = await gateway({}, { searchGapMs: 150, search })
  const [me, other] = [caller(g, await g.key(...SCOPES)), caller(g, await g.key(...SCOPES))]
  const ids = [await me.started("One?"), await other.started("Two?")]
  await me.until(ids[0]!, "done")
  await other.until(ids[1]!, "done")
  expect(at).toHaveLength(4)
  for (const [i, t] of at.entries()) if (i > 0) expect(t - at[i - 1]!).toBeGreaterThanOrEqual(145)
})

test("nothing asked, searched, read or written is logged or counted", async () => {
  const { seam } = web()
  const read: NonNullable<ResearchOptions["read"]> = (url) =>
    Effect.map(seam.read!(url), (p) => ({ ...p, text: `It says ${SECRET} on this very page here.` }))
  const { g } = await gateway({ countUsage: true }, { read })
  const me = caller(g, await g.key(...SCOPES))
  const id = await me.started(`${SECRET} why?`)
  expect((await me.until(id, "done")).report).toContain(SECRET)
  const usage = JSON.stringify(await Effect.runPromise(g.store.sql`SELECT * FROM usage_hourly`))
  for (const kept of [g.logged(), usage]) {
    expect(kept).not.toContain("planted")
    expect(kept).not.toContain("site2")
  }
  expect(g.logged()).toContain("research.done")
})
