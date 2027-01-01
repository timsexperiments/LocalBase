// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Research without a gateway around it: how it stops, whom it is for, what it keeps, and what ends it. */
import { afterEach, expect, test } from "bun:test"
import { Effect, Logger } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { chmodSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Principal } from "../../src/auth/auth.ts"
import { CurrentPrincipal } from "../../src/gateway/httpx/principal.ts"
import { type Options, Research } from "../../src/gateway/research.ts"
import { plain } from "../../src/secrets/vault.ts"
import { WEB_SEARCH_KEY } from "../../src/store/settings.ts"
import { cleanupStack, tempDir } from "../fixture.ts"
import { researchAnswer } from "../support/fakebackend/research.ts"
import { waitFor } from "./gatewaytest.ts"

const undo = cleanupStack()
afterEach(undo.run)

const PATH = "/_localbase/research"
const DAY = 24 * 3_600_000
const OFF = "Web search was turned off on this LocalBase."
const GONE = "Whoever asked for this research may no longer do research on this LocalBase."

const someone = (id: string): Principal => ({ kind: "api-key", id, name: id, permissions: [] })

interface Asked {
  readonly system: string
  readonly user: string
}
type Said = { readonly status: number; readonly body: object } | undefined

interface Setup extends Partial<Omit<Options, "chat">> {
  /** What a model request gets instead of its answer. */
  readonly says?: (q: Asked, nth: number) => Said | Effect.Effect<Said>
}

const error = (status: number, code: string, message: string): Said => ({ status, body: { error: { code, message } } })

const make = async ({ says, ...o }: Setup = {}) => {
  const dir = o.dir ?? join(tempDir("lb-research-"), "research")
  const asked: Array<Asked> = []
  const searched: Array<string> = []
  const read: Array<string> = []
  const logs: Array<unknown> = []
  const world = { address: "http://127.0.0.1:9", allowed: true }
  const json = (status: number, v: object) => ({
    status,
    headers: new Headers(),
    body: new TextEncoder().encode(JSON.stringify(v))
  })
  const quiet = Logger.layer([Logger.make(({ message }) => void logs.push(message))])
  const research = await Effect.runPromise(
    Research.make({
      store: {
        sql: (() =>
          Effect.sync(() => (world.address === "" ? [] : [{ key: WEB_SEARCH_KEY, value: world.address }]))) as never,
        secrets: plain
      },
      owner: Effect.map(CurrentPrincipal, (p) => p!.id),
      holds: () => Effect.succeed(true),
      still: () => Effect.sync(() => world.allowed),
      context: () => Effect.succeed(8192),
      chat: (_, body) =>
        Effect.gen(function* () {
          const { messages } = JSON.parse(new TextDecoder().decode(body))
          const q = { system: messages[0].content, user: messages[1].content }
          asked.push(q)
          const given = says?.(q, asked.length - 1)
          const said = Effect.isEffect(given) ? yield* given : given
          if (said !== undefined) return json(said.status, said.body)
          const { text } = researchAnswer(q.system, q.user)!
          return json(200, { choices: [{ message: { content: text } }] })
        }),
      searchGapMs: 0,
      waitMs: 0,
      search: (_, words) =>
        Effect.sync(() => {
          const n = searched.push(words) * 2
          return [n, n + 1].map((i) => ({ url: `https://site${i}.example/a`, title: `Site ${i}`, snippet: "" }))
        }),
      read: (url) =>
        Effect.sync(() => {
          read.push(url)
          const text = `On ${new URL(url).hostname} it is written that ferries float.`
          return { url, title: "Page", text, cut: false, links: [], list: false, date: "" }
        }),
      ...o,
      dir
    }).pipe(Effect.provide(quiet))
  )
  undo.add(() => Effect.runPromise(research.shutdown(1000)))

  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const route =
      path === ""
        ? research.collection
        : path.endsWith("/start")
          ? research.start
          : path.endsWith("/finish")
            ? research.finish
            : path.endsWith("/delivered")
              ? research.delivered
              : path.endsWith("/stop")
                ? research.stop
                : research.one
    const sent = new Request(`http://localhost${PATH}${path}`, {
      method,
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
    })
    const req = HttpServerRequest.fromWeb(sent).modify({ url: PATH + path })
    const response = await Effect.runPromise(
      route.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, req),
        Effect.provideService(CurrentPrincipal, someone(who)),
        Effect.provide(quiet)
      )
    )
    const answer = HttpServerResponse.toWeb(response)
    const json: any = await answer.json()
    return { status: answer.status, json, code: json.error?.code as string | undefined }
  }
  const as = (who: string) => {
    const get = async (id: string) => (await call(who, "GET", `/${id}`)).json
    const until = async (id: string, status: string) => {
      let last: any
      const there = await waitFor(5000, async () => (last = await get(id)).status === status)
      expect([there, last.error, last.status]).toEqual([true, last.error, status])
      return last
    }
    const plan = (more: object = {}) => call(who, "POST", "", { question: "Why?", model: "m", ...more })
    const post = (id: string, action: string, body: object = {}) => call(who, "POST", `/${id}/${action}`, body)
    const start = (id: string) => post(id, "start", { parts: ["What is known: Why?"] })
    const planned = async () => (await until((await plan()).json.id, "planned")).id as string
    const started = async () => {
      const id = await planned()
      expect((await start(id)).status).toBe(202)
      return id
    }
    const list = async () => (await call(who, "GET", "")).json.data as Array<{ id: string }>
    return {
      get,
      until,
      plan,
      post,
      start,
      planned,
      started,
      list,
      remove: (id: string) => call(who, "DELETE", `/${id}`)
    }
  }
  return { research, world, dir, asked, searched, read, logs, call, as }
}

/** Holds up the requests whose instructions begin with these words, and counts those held and those let go by a stop. */
const holding = (begin: string) => {
  const count = { held: 0, ended: 0 }
  const says = (q: Asked): Effect.Effect<Said> | undefined =>
    q.system.startsWith(begin)
      ? Effect.suspend(() => {
          count.held++
          return Effect.never
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => count.ended++)))
      : undefined
  return { count, says }
}
const NOTES = "You take notes"

// --- stopping it ------------------------------------------------------------------------

test.each(["stop", "delete", "shutdown"])("%s reaches a research that still looks up its model", async (how) => {
  const count = { held: 0, ended: 0 }
  const context = () =>
    Effect.suspend(() => {
      count.held++
      return Effect.never
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => count.ended++)))
  const t = await make({ context })
  const me = t.as("me")
  const { id } = (await me.plan()).json
  await waitFor(2000, () => count.held > 0)
  if (how === "stop") expect((await me.post(id, "stop")).json.status).toBe("stopped")
  else if (how === "delete") expect((await me.remove(id)).status).toBe(200)
  else await Effect.runPromise(t.research.shutdown(1000))
  expect(count).toEqual({ held: 1, ended: 1 })
  expect(t.research.activeCount()).toBe(0)
  expect(t.asked).toEqual([])
})

test("deleting one that is going stops its work", async () => {
  const { count, says } = holding(NOTES)
  const t = await make({ says })
  const me = t.as("me")
  const id = await me.started()
  await waitFor(2000, () => count.held > 0)
  const before = t.asked.length
  expect((await me.remove(id)).json.deleted).toBe(true)
  expect(count.ended).toBe(1)
  expect(t.asked).toHaveLength(before)
  expect(await me.list()).toEqual([])
  expect(await waitFor(2000, () => readdirSync(t.dir).length === 0)).toBe(true)
})

test("nothing begins once it is closing", async () => {
  const dir = tempDir("lb-research-")
  put(dir, record("research_a", { status: "stopped" }))
  const t = await make({ dir })
  const me = t.as("me")
  const id = await me.planned()
  await Effect.runPromise(t.research.shutdown(1000))
  expect((await me.post("research_a", "finish")).status).toBe(503)
  expect((await me.start(id)).status).toBe(503)
  expect((await me.plan()).status).toBe(503)
  expect(t.searched).toEqual([])
})

// --- who and how many -------------------------------------------------------------------

test("one at a time for a person holds for a start and for writing up, too", async () => {
  const dir = tempDir("lb-research-")
  for (const id of ["research_a", "research_b"]) put(dir, record(id, { status: "stopped", endedAt: Date.now() }))
  put(dir, record("research_p", { status: "planned", notes: [], sources: [] }))
  const writing = holding("You write one section")
  const u = await make({ dir, says: writing.says })
  const you = u.as("me")
  expect((await you.post("research_a", "finish")).status).toBe(202)
  expect((await you.post("research_b", "finish")).code).toBe("research_running")
  expect((await you.start("research_p")).code).toBe("research_running")
  expect((await u.as("other").planned()).startsWith("research_")).toBe(true)
  await you.post("research_a", "stop")
  expect((await you.start("research_p")).status).toBe(202)
})

test("four go at once, whoever they are for", async () => {
  const { count, says } = holding(NOTES)
  const dir = tempDir("lb-research-")
  put(dir, record("research_a", { owner: "five", status: "stopped", endedAt: Date.now() }))
  put(dir, record("research_p", { owner: "six", status: "planned", notes: [], sources: [] }))
  const t = await make({ dir, says })
  const ids: Array<string> = []
  for (const who of ["one", "two", "three", "four"]) ids.push(await t.as(who).started())
  expect(await waitFor(2000, () => count.held === 4)).toBe(true)
  expect((await t.as("seven").plan()).code).toBe("research_busy")
  expect((await t.as("five").post("research_a", "finish")).code).toBe("research_busy")
  expect((await t.as("six").start("research_p")).code).toBe("research_busy")
  await t.as("one").post(ids[0]!, "stop")
  expect((await t.as("seven").plan()).status).toBe(202)
})

test("a person's latest five are kept", async () => {
  const t = await make()
  const [me, other] = [t.as("me"), t.as("other")]
  const theirs = await other.started()
  await other.until(theirs, "done")
  const ids: Array<string> = []
  for (let i = 0; i < 6; i++) {
    const id = await me.started()
    await me.until(id, "done")
    ids.push(id)
  }
  expect(new Set((await me.list()).map((r) => r.id))).toEqual(new Set(ids.slice(1)))
  expect(await other.list()).toHaveLength(1)
})

test("one whose report a chat has stays, says so, and makes room before any nobody has read", async () => {
  const dir = tempDir("lb-research-")
  const old = Date.now() - 60_000
  for (const i of [1, 2, 3, 4, 5]) put(dir, record(`research_${i}`, { createdAt: old + i }))
  put(dir, record("research_s", { owner: "other", status: "stopped" }))
  const t = await make({ dir })
  const me = t.as("me")
  expect((await me.post("research_5", "delivered")).json).toMatchObject({ delivered: true, report: "R [1]." })
  expect((await t.as("other").post("research_5", "delivered")).status).toBe(404)
  expect((await t.as("other").post("research_s", "delivered")).json.delivered).toBe(false)
  const list = (await me.list()) as Array<{ id: string; delivered?: boolean }>
  expect(list.filter((r) => r.delivered).map((r) => r.id)).toEqual(["research_5"])
  const { id } = (await me.plan()).json
  expect(new Set((await me.list()).map((r) => r.id))).toEqual(
    new Set([id, "research_1", "research_2", "research_3", "research_4"])
  )
})

// --- what it is given -------------------------------------------------------------------

test("a question too large to be one isn't read, and of the chat only the end goes to the model", async () => {
  const t = await make()
  const me = t.as("me")
  const refused = await me.plan({ context: "x".repeat(65 << 10) })
  expect(refused.status).toBe(400)
  expect(t.asked).toEqual([])
  const { id } = (await me.plan({ context: "EARLY" + "y".repeat(3996) + "LATE" })).json
  await me.until(id, "planned")
  expect(t.asked[0]!.user).toContain("yLATE\n")
  expect(t.asked[0]!.user).not.toContain("EARLY")
  expect(t.asked[0]!.user.match(/y+LATE/)![0]).toHaveLength(4000)
})

// --- a model that is busy ---------------------------------------------------------------

test.each([429, 503])("a %p is waited out, and not for ever", async (status) => {
  const busy = error(status, "busy", "The model is busy.")
  const t = await make({ says: (_, nth) => (nth < 3 ? busy : undefined) })
  await t.as("me").planned()
  expect(t.asked).toHaveLength(4)
  let now = Date.now()
  const never = await make({
    now: () => now,
    says: () => {
      now += 60_000
      return busy
    }
  })
  const me = never.as("me")
  const { id } = (await me.plan()).json
  expect((await me.until(id, "failed")).error).toBe("The model is busy.")
  expect(never.asked.length).toBeGreaterThan(5)
  expect(never.asked.length).toBeLessThan(15)
})

// --- leave to go on ---------------------------------------------------------------------

test("a person or key that loses its permission ends its research at the next request", async () => {
  const t = await make({
    says: (q) => {
      if (q.system.startsWith(NOTES)) t.world.allowed = false
      return undefined
    }
  })
  const me = t.as("me")
  const id = await me.started()
  expect((await me.until(id, "failed")).error).toBe(GONE)
  expect(t.asked.filter((q) => q.system.startsWith(NOTES))).toHaveLength(1)
  expect(t.asked.at(-1)!.system).toStartWith(NOTES)
})

test("a permission lost before a search is seen before that search is sent", async () => {
  const t = await make()
  const me = t.as("me")
  const id = await me.planned()
  t.world.allowed = false
  await me.start(id)
  expect((await me.until(id, "failed")).error).toBe(GONE)
  expect(t.searched).toEqual([])
})

test("a lookup that fails takes nobody's permission, and is tried again for a while", async () => {
  let looks = 0
  const t = await make({
    still: () => Effect.suspend(() => (++looks < 4 ? Effect.fail("locked") : Effect.succeed(true)))
  })
  await t.as("me").planned()
  expect(looks).toBe(4)
  const u = await make({ still: () => Effect.fail("locked") })
  const me = u.as("me")
  const { id } = (await me.plan()).json
  expect((await me.until(id, "failed")).error).toBe("LocalBase can’t read its settings right now.")
  expect(u.asked).toEqual([])
})

test("turning web search off ends the reading too, and keeps what was found", async () => {
  const t = await make({
    limits: { fetchedAtOnce: 1 },
    says: (q) => {
      if (q.system.startsWith(NOTES)) t.world.address = ""
      return undefined
    }
  })
  const me = t.as("me")
  const id = await me.started()
  expect(await me.until(id, "failed")).toMatchObject({ error: OFF, can_write: true })
  expect(t.read).toHaveLength(1)
  // Writing it up asks nothing of the web.
  expect((await me.post(id, "finish")).status).toBe(202)
  await me.until(id, "done")
})

// --- what is left at the start ------------------------------------------------------------

const record = (id: string, more: object = {}) => ({
  ...{
    id,
    owner: "me",
    model: "m",
    from: 1,
    question: "Why?",
    createdAt: Date.now(),
    startedAt: 1,
    endedAt: Date.now()
  },
  ...{
    level: 1,
    parts: [{ question: "Why?", searches: ["why"] }],
    steps: [],
    missing: [],
    error: "",
    report: "R [1]."
  },
  sources: [{ n: 1, url: "https://a.example/", title: "A", date: "", copyOf: 0 }],
  notes: [{ part: 0, source: 1, claim: "It is so.", quote: "it is indeed so", when: "" }],
  ...{ interrupted: false, status: "done", ...more }
})
const put = (dir: string, v: { readonly id: string }, name = v.id) =>
  writeFileSync(join(dir, name + ".json"), JSON.stringify(v), { mode: 0o600 })

test("files that hold no whole research are removed", async () => {
  const dir = tempDir("lb-research-")
  const note = { part: 0, source: 1, claim: "It is so.", quote: "it is indeed so", when: "" }
  const source = { n: 1, url: "https://a.example/", title: "A", date: "", copyOf: 0 }
  put(dir, record("research_good"))
  put(dir, record("research_x"), "research_other")
  put(dir, record("research_nobody", { owner: "" }))
  put(dir, record("research_source", { notes: [{ ...note, source: 2 }] }))
  put(dir, record("research_part", { notes: [{ ...note, part: 1 }] }))
  put(dir, record("research_twice", { sources: [source, source] }))
  put(dir, record("research_copy", { sources: [{ ...source, copyOf: 7 }] }))
  writeFileSync(join(dir, "research_cut.json"), '{"id":', { mode: 0o600 })
  const t = await make({ dir })
  expect(await t.as("me").list()).toHaveLength(1)
  expect(readdirSync(dir)).toEqual(["research_good.json"])
})

test("a time in the future keeps nothing for longer", async () => {
  const dir = tempDir("lb-research-")
  const later = Date.now() + 90 * DAY
  put(dir, record("research_a", { createdAt: later, startedAt: later, endedAt: later }))
  put(dir, record("research_p", { createdAt: later, startedAt: 0, endedAt: 0, status: "planned" }))
  let now = Date.now()
  const t = await make({ dir, now: () => now })
  expect((await t.as("me").get("research_a")).elapsed_ms).toBe(0)
  expect(await t.as("me").list()).toHaveLength(2)
  now += DAY + 1000
  expect(await t.as("me").list()).toEqual([])
  expect(readdirSync(dir)).toEqual([])
})

// Windows has no modes, and root reads everything.
const modes = process.platform !== "win32" && process.getuid?.() !== 0

test.if(modes)("a file that can't be read now is kept until it is a day old", async () => {
  const dir = tempDir("lb-research-")
  for (const id of ["research_new", "research_old", "research_later"]) {
    put(dir, record(id))
    chmodSync(join(dir, id + ".json"), 0)
  }
  const old = new Date(Date.now() - 2 * DAY)
  utimesSync(join(dir, "research_old.json"), old, old)
  // A clock that was set back doesn't keep one for longer.
  const later = new Date(Date.now() + 90 * DAY)
  utimesSync(join(dir, "research_later.json"), later, later)
  let now = Date.now()
  const t = await make({ dir, now: () => now })
  expect(readdirSync(dir).sort()).toEqual(["research_later.json", "research_new.json"])
  expect(t.logs.flat()).toContain("Some of the kept research can't be read.")
  now += DAY + 60_000
  await t.as("me").list()
  expect(readdirSync(dir)).toEqual([])
})

test("research works without its folder", async () => {
  const dir = join(tempDir("lb-research-"), "research")
  writeFileSync(dir, "not a folder")
  const t = await make({ dir })
  const me = t.as("me")
  const id = await me.started()
  await me.until(id, "done")
  expect(t.logs.flat()).toContain("Some of the kept research can't be read.")
  expect(existsSync(dir)).toBe(true)
  if (!modes) return
  const shut = join(tempDir("lb-research-"), "research")
  mkdirSync(shut, { mode: 0 })
  undo.add(() => chmodSync(shut, 0o700))
  await (await make({ dir: shut })).as("me").planned()
})
