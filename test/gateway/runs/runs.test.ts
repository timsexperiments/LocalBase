// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Detached runs over HTTP: followed, resumed, stopped, owned, kept for a while, and bounded in every way. */
import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { DEFAULT_LIMITS } from "../../../src/gateway/httpx/limits.ts"
import { Checkpoints } from "../../../src/gateway/runs/checkpoints.ts"
import { runPolicy } from "../../../src/gateway/runs/policy.ts"
import { RetainedRuns } from "../../../src/gateway/runs/retention.ts"
import { newRunID, Run } from "../../../src/gateway/runs/run.ts"
import {
  ACTIVE_PER_OWNER,
  CHAT_TARGET,
  MAX_LIST_ERROR_TEXT,
  RUN_IN_PROGRESS,
  RUN_RETAINED_PER_OWNER
} from "../../../src/gateway/runs/runs.ts"
import { chatBody, type Options, raw, runOutOfMemory, waitFor } from "../gatewaytest.ts"
import { mediaGateway, IMAGE_MODEL } from "../server/media.ts"
import { dial } from "../socket.ts"
import { cleanupStack } from "../../fixture.ts"
import { noticeExitsLate } from "../../effects.ts"
import { StepHost } from "../../runtime/llmtest.ts"
import { capture } from "../../runtime/logs.ts"
import { CHAT_RUN, content, RUNS, runGateway, runsOf, textOf, words, wordsOf } from "./harness.ts"

const cleanup = cleanupStack()
afterEach(cleanup.run)

const setEnv = (name: string, value: string) => {
  process.env[name] = value
  cleanup.add(() => void delete process.env[name])
}
const cancelLog = () => {
  const path = join(cleanup.dir("lb-cancel-"), "cancel.log")
  setEnv("GGML_FAKE_CANCEL_LOG", path)
  return () => waitFor(5000, () => fs.existsSync(path))
}

type Gate = Awaited<ReturnType<typeof runGateway>>
let shared: Gate
beforeAll(async () => {
  shared = await runGateway()
})

describe("following a run", () => {
  test("resumes at exactly what was missed", async () => {
    const { runs } = shared
    const id = await runs.start("fake:slow 20")
    const { events: first } = await runs.events(id, { until: words(5) })
    const last = first.at(-1)!.id
    const { events: rest } = await runs.events(id, { headers: { "Last-Event-ID": String(last) } })
    expect(rest.map((e) => e.id)).toEqual(rest.map((_, i) => last + 1 + i))
    expect(rest.at(-1)?.name).toBe("end")
    expect(textOf(first) + textOf(rest)).toBe(wordsOf(20))
    const { events: all } = await runs.events(id, { query: "?after=0" })
    expect([all.length, all[0]?.id, textOf(all)]).toEqual([last + rest.length, 1, wordsOf(20)])
  })

  test("from nowhere is refused before the stream starts", async () => {
    const { runs } = shared
    const id = await runs.start("fake:slow 3")
    for (const [query, header] of [
      ["?after=-1"],
      ["?after=x"],
      ["?after=99999999999999999999"],
      ["", "-1"],
      ["", "x"]
    ] as const) {
      const headers = header === undefined ? {} : { "Last-Event-ID": header }
      const { status, error } = await runs.send("GET", `/${id}/events${query}`, { headers })
      expect([query, header, status, error.code]).toEqual([query, header, 400, "invalid_event_cursor"])
    }
    expect(content(await runs.ended(id, "completed"))).toBe(wordsOf(3))
  })

  test("hears comments while it is quiet, on a stream no proxy holds back", async () => {
    setEnv("GGML_FAKE_DELAY_MS", "800")
    const { runs, mgr } = await runGateway()
    mgr.policy.ping = 100
    const { comments, headers } = await runs.events(await runs.start("hi"))
    expect(comments).toBeGreaterThanOrEqual(5)
    expect(headers.get("content-type")).toStartWith("text/event-stream")
    expect(Object.fromEntries(headers)).toMatchObject({
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no"
    })
  })
})

describe("a run", () => {
  test("stopped keeps what it had, and dismissed is gone", async () => {
    const backendStopped = cancelLog()
    const { runs, mgr, flushed } = await runGateway()
    const id = await runs.start("fake:slow 200")
    await runs.events(id, { until: words(3) })
    const { json: stopped } = await runs.send("POST", `/${id}/cancel`)
    expect(stopped).toMatchObject({ status: "cancelled", reason: "stopped" })
    expect(content(stopped)).toStartWith("w1 w2 w3 ")
    expect(await backendStopped()).toBe(true)
    await flushed()
    const file = join(mgr.checkpoints.dir, id + ".json")
    expect(fs.existsSync(file)).toBe(true)
    expect((await runs.send("DELETE", `/${id}`)).status).toBe(200)
    await flushed()
    expect((await runs.send("GET", `/${id}`)).error.code).toBe("run_not_found")
    expect(fs.existsSync(file)).toBe(false)
  })

  test("is its owner's alone", async () => {
    const { g } = await runGateway({ noAuth: false })
    const [mine, theirs] = [runsOf(g, await g.key("inference:chat")), runsOf(g, await g.key("inference:chat"))]
    const id = await mine.start("fake:slow 10")
    for (const [method, suffix] of [
      ["GET", ""],
      ["GET", "/events"],
      ["GET", "/result"],
      ["POST", "/cancel"],
      ["DELETE", ""]
    ] as const) {
      const { status, error } = await theirs.send(method, `/${id}${suffix}`)
      expect([method, suffix, status, error.code]).toEqual([method, suffix, 404, "run_not_found"])
    }
    expect([await theirs.list(), (await mine.list()).length]).toEqual([[], 1])
    expect(content(await mine.ended(id, "completed"))).toBe(wordsOf(10))
  })

  test("doesn't exist when its request is refused", async () => {
    const { runs, mgr } = await runGateway()
    for (const [target, body, status] of [
      [CHAT_TARGET, { messages: [] }, 400],
      [CHAT_TARGET, "not json", 400],
      [CHAT_TARGET, chatBody("x", { model: "nope" }), 404],
      ["/v1/embeddings", {}, 404]
    ] as const)
      expect([target, body, (await runs.create(target, body)).status]).toEqual([target, body, status])
    expect([await runs.list(), mgr.retained.held]).toEqual([[], 0])
  })

  test("says which methods each of its paths takes", async () => {
    const { runs } = shared
    const id = await runs.start("hi")
    for (const [method, path, allow] of [
      ["PUT", `/${id}`, "GET, DELETE"],
      ["GET", `/${id}/cancel`, "POST"],
      ["POST", `/${id}/result`, "GET"],
      ["POST", `/${id}/events`, "GET"]
    ] as const) {
      const { status, headers } = await runs.send(method, path)
      expect([method, path, status, headers.get("allow")]).toEqual([method, path, 405, allow])
    }
    expect((await runs.send("GET", `/${id}/nothing`)).error.code).toBe("run_not_found")
  })

  test("is logged with ids and never its text", async () => {
    const { g, runs } = await runGateway()
    const created = await runs.create(CHAT_TARGET, chatBody("fake:reply secretOutputText42"))
    const { id, requestId } = created.json
    expect(content(await runs.ended(id, "completed"))).toBe("secretOutputText42 ")
    await runs.send("DELETE", `/${id}`)
    const line = (event: string) => g.logs.events(event)[0]?.ann
    expect(line("run.started")).toMatchObject({ run_id: id, request_id: requestId })
    expect(line("run.dismissed")).toMatchObject({ run_id: id })
    expect(line("run.completed")).toMatchObject({
      category: "run",
      run_id: id,
      request_id: requestId,
      status: "completed",
      target: CHAT_TARGET,
      duration_ms: expect.any(Number)
    })
    expect(g.logged()).not.toContain("secretOutputText42")
  })

  test("goes to the gateway itself, whatever Host its request named", async () => {
    const { g } = await runGateway({ noAuth: false })
    const token = await g.key("inference:chat")
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    for (const host of ["evil.example/_localbase/admin?", "x#", "[::1", "a b"]) {
      const answered = await raw(g.listening.port, "POST", CHAT_RUN, headers, chatBody("hi"), host)
      expect([host, answered.status]).toEqual([host, 202])
      await runsOf(g, token).ended(JSON.parse(answered.body).id, "completed")
    }
  })

  test("that takes too long is interrupted, and says how to go on", async () => {
    const { runs } = await runGateway({ runMaxDurationMs: 300 })
    const run = await runs.ended(await runs.start("fake:slow 200"), "interrupted")
    expect(run).toMatchObject({ reason: "max_duration", continuation: { by: "client" }, endedAt: expect.any(String) })
  })

  test("is interrupted when memory runs out", async () => {
    const host = new StepHost(50)
    const { g, runs } = await runGateway({ host })
    const id = await runs.start("fake:slow 200")
    await runOutOfMemory(g, host)
    const run = await runs.ended(id, "interrupted")
    expect([run.reason, content(run) !== ""]).toEqual(["memory_pressure", true])
  })

  test("is gone with its checkpoint once its time is up", async () => {
    const { g, runs, mgr, dir, flushed } = await runGateway()
    const id = await runs.start("hi")
    await runs.ended(id, "completed")
    await flushed()
    const modeOf = (path: string) => fs.statSync(path).mode & 0o777
    expect([modeOf(join(dir, id + ".json")), modeOf(dir)]).toEqual([0o600, 0o700])
    expect(mgr.retained.held).toBeGreaterThan(0)
    mgr.policy.now = () => Date.now() + 31 * 60_000
    expect(await runs.list()).toEqual([])
    expect((await runs.send("GET", `/${id}`)).status).toBe(404)
    await flushed()
    expect([mgr.retained.held, fs.readdirSync(dir)]).toEqual([0, []])
    expect(g.logs.events("run.expired").length).toBe(1)
  })
})

describe("a restart", () => {
  test("interrupts a run, keeping what it had and numbering its end after it", async () => {
    const old = await runGateway()
    const id = await old.runs.start("fake:slow 200")
    await old.runs.events(id, { until: words(25) })
    await old.flushed()
    const { runs } = await runGateway({}, old.dir)
    const run = await runs.get(id)
    expect(run).toMatchObject({
      status: "interrupted",
      reason: "gateway_restart",
      resumable: false,
      continuation: { by: "client" }
    })
    expect(content(run)).toStartWith("w1 w2 w3 ")
    const { events } = await runs.events(id)
    expect(events.map((e) => e.name)).toEqual(["snapshot", "end"])
    expect(events[0]?.data).toContain(`"content":"w1 w2`)
    expect(run.lastEventId).toBe(events[1]!.id)
    for (const seen of ["1", "52", "100000"])
      expect((await runs.events(id, { headers: { "Last-Event-ID": seen } })).events).toEqual(events)

    await Effect.runPromise(old.mgr.shutdown(5000))
    expect(await old.runs.get(id)).toMatchObject({ status: "interrupted", reason: "gateway_restart" })
    expect((await old.runs.create(CHAT_TARGET, chatBody("hi"))).status).toBe(503)
  })

  test("reads checkpoints back, counts them, and removes what isn't one", async () => {
    const dir = join(cleanup.dir("lb-runs-"), "runs")
    fs.mkdirSync(dir, { mode: 0o700 })
    const [done, live] = ["run_" + "0".repeat(32), "run_" + "1".repeat(32)]
    const expiresAt = new Date(Date.now() + 3600_000).toISOString()
    const { runs: before, g } = shared
    const owner = JSON.parse(await checkpointOf(shared, await before.start("hi"))).owner
    expect(g.logged()).not.toContain("lb_")
    const record = {
      object: "localbase.run",
      owner,
      target: CHAT_TARGET,
      label: "Chat",
      model: "m",
      error: null,
      createdAt: "2026-12-14T10:00:00.123Z",
      startedAt: null,
      endedAt: null,
      events: 9
    }
    const files = {
      [done]: { ...record, id: done, status: "completed", expiresAt, output: { content: "x".repeat(5000) } },
      [live]: { ...record, id: live, status: "in_progress", expiresAt: null, output: { content: "part" } },
      run_33: { id: "run_33", status: "completed", expiresAt },
      run_44: { ...record, id: "run_45", status: "in_progress" },
      run_55: { ...record, id: "run_55", status: "completed", expiresAt: "2020-01-01T00:00:00Z" },
      other: { ...record, id: "other", status: "in_progress" }
    }
    for (const [name, value] of Object.entries(files))
      fs.writeFileSync(join(dir, name + ".json"), JSON.stringify(value))
    fs.writeFileSync(join(dir, "junk.json"), "x")
    fs.writeFileSync(join(dir, "run_66.txt"), "x")
    const { runs, mgr, flushed } = await runGateway({}, dir)
    await flushed()
    expect(fs.readdirSync(dir).sort()).toEqual([done + ".json", live + ".json"])
    expect(mgr.retained.held).toBeGreaterThanOrEqual(5000)
    expect(await runs.get(done)).toMatchObject({ status: "completed", createdAt: record.createdAt, lastEventId: 11 })
    expect(await runs.get(live)).toMatchObject({ reason: "gateway_restart", output: { content: "part" } })
    const again = JSON.parse(fs.readFileSync(join(dir, live + ".json"), "utf8"))
    expect(again).toMatchObject({ status: "interrupted", reason: "gateway_restart", events: 9 })
  })
})

// Windows has no modes, and root reads everything.
const modes = process.platform !== "win32" && process.getuid?.() !== 0

test.if(modes)("a checkpoint that can't be read at the start is kept for its time, and comes back", async () => {
  const { dir, runs: before, mgr: first, flushed: written } = await runGateway()
  const ids = [await before.start("hello"), await before.start("hi"), await before.start("hey")] as const
  for (const id of ids) await before.ended(id, "completed")
  await written()
  await Effect.runPromise(first.checkpoints.close)
  const [passing, old, later] = ids.map((id) => join(dir, id + ".json")) as [string, string, string]
  for (const path of [passing, old, later]) fs.chmodSync(path, 0)
  const minutes = (n: number) => new Date(Date.now() + n * 60_000)
  fs.utimesSync(passing, minutes(-29), minutes(-29))
  fs.utimesSync(old, minutes(-31), minutes(-31))
  // A clock that was set back doesn't keep one for longer.
  fs.utimesSync(later, minutes(600), minutes(600))
  // Not a file of its own: removed at once, and what it leads to is left alone.
  const elsewhere = join(cleanup.dir("lb-elsewhere-"), "file")
  fs.writeFileSync(elsewhere, "theirs")
  fs.symlinkSync(elsewhere, join(dir, "run_link.json"))

  const second = await runGateway({}, dir)
  expect(fs.readdirSync(dir).sort()).toEqual([ids[0] + ".json", ids[2] + ".json"].sort())
  expect(fs.readFileSync(elsewhere, "utf8")).toBe("theirs")
  expect(await second.runs.list()).toEqual([])
  const logs = capture()
  const again = new RetainedRuns(runPolicy({}), new Checkpoints(dir, Date.now))
  await Effect.runPromise(Effect.provide(again.restore, logs.layer))
  expect(logs.records).toEqual([
    {
      level: "Warn",
      message: "Some of the kept runs can't be read.",
      ann: { event: "run.unreadable", category: "run", codes: "EACCES" },
      attrs: {}
    }
  ])

  fs.chmodSync(passing, 0o600)
  const { runs } = await runGateway({}, dir)
  expect((await runs.get(ids[0])).status).toBe("completed")

  second.mgr.policy.now = () => Date.now() + 31 * 60_000
  await second.runs.list()
  expect(fs.existsSync(later)).toBe(false)
})

const checkpointOf = async ({ runs, flushed, dir }: Gate, id: string) => {
  await runs.ended(id, "completed")
  await flushed()
  return fs.readFileSync(join(dir, id + ".json"), "utf8")
}

describe("an image run", () => {
  const images = async (dir = join(cleanup.dir("lb-runs-"), "runs")) => {
    const { g } = await mediaGateway("image", IMAGE_MODEL, { runsDir: dir })
    const create = async (prompt: string) => (await runsOf(g).create("/v1/images/generations", { prompt })).json
    return { g, dir, runs: runsOf(g), create, mgr: g.server.runs }
  }

  test("has a result to fetch, which no checkpoint holds and a restart loses", async () => {
    const { g, dir, runs, create, mgr } = await images()
    const { id, label } = await create("fake:slow-image")
    expect(label).toBe("Image")
    const early = await runs.send("GET", `/${id}/result`)
    expect([early.status, early.error.code]).toEqual([409, "run_result_unavailable"])
    const { result, output } = await runs.ended(id, "completed")
    const fetched = await g.send("GET", result.url)
    expect(result).toEqual({
      contentType: "application/json",
      bytes: fetched.body.length,
      url: `${RUNS}/${id}/result`
    })
    expect([output, fetched.headers.get("cache-control"), fetched.body.includes("b64_json")]).toEqual([
      undefined,
      "no-store",
      true
    ])
    expect(mgr.retained.held).toBe(result.bytes)
    await Effect.runPromise(mgr.checkpoints.flush)
    expect(fs.readFileSync(join(dir, id + ".json"), "utf8")).not.toContain("b64_json")
    const after = await (await images(dir)).runs.get(id)
    expect([after.status, after.reason, after.result]).toEqual(["interrupted", "gateway_restart", undefined])
  })

  test("stops its backend, and holds nothing when it fails or can't be held", async () => {
    const backendStopped = cancelLog()
    const { runs, create, mgr } = await images()
    const slow = await create("fake:stalled-image")
    await runs.ended(slow.id, "in_progress")
    expect((await runs.send("POST", `/${slow.id}/cancel`)).json.status).toBe("cancelled")
    expect(await backendStopped()).toBe(true)
    noticeExitsLate(300)
    const failed = await runs.ended((await create("fake:die")).id, "failed")
    expect([failed.error.code, mgr.retained.held]).toEqual(["service_unavailable", 0])
    mgr.policy.maxHeldTotal = 200
    const refused = await runs.ended((await create("a")).id, "failed")
    expect([refused.reason, mgr.retained.held]).toEqual(["memory_limit", 0])
  })
})

describe("a backend's error", () => {
  const SECRET = "Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789"
  const failing = async (error: object) => {
    const { runs, mgr } = await runGateway()
    const id = await runs.start(`fake:event ${JSON.stringify({ error })}`)
    const { error: read } = await runs.ended(id, "failed")
    const { events } = await runs.events(id)
    const [event, ...more] = events.filter((e) => e.name === "error")
    expect(more).toEqual([])
    expect(JSON.parse(event!.data)).toEqual({ error: read })
    expect((await runs.list()).find((r) => r.id === id).error).toEqual(read)
    return { read, held: mgr.retained.held }
  }

  test("is told the same everywhere, short, without its secrets, and holding little", async () => {
    const huge = "x".repeat(200 << 10)
    const { read, held } = await failing({
      code: 400,
      type: "exceed_context_size_error",
      message: `${SECRET} ${huge}`,
      detail: huge,
      n_ctx: 4096,
      param: 7
    })
    expect(read).toEqual({ code: 400, type: "exceed_context_size_error", message: expect.stringMatching(/…$/) })
    expect([...read.message].length).toBeLessThanOrEqual(MAX_LIST_ERROR_TEXT)
    expect(read.message).not.toContain("sk-abcdefghij")
    expect(held).toBeLessThanOrEqual(4 << 10)
  })

  test("that says nothing still says why the run failed", async () => {
    const { read } = await failing({ detail: "x" })
    expect(read).toMatchObject({ code: "upstream_error", message: "The run ended without a result." })
  })
})

describe("what runs may hold", () => {
  test("is limited for each, which fails with what it had", async () => {
    const backendStopped = cancelLog()
    const { runs, mgr } = await runGateway({ runMemoryLimit: 3000 })
    const over = await runs.ended(await runs.start("fake:slow 200"), "failed")
    expect([over.reason, content(over) !== ""]).toEqual(["output_limit", true])
    expect(mgr.retained.held).toBeLessThanOrEqual(3000)
    expect(await backendStopped()).toBe(true)
    mgr.policy.maxHeld = 1 << 20
    mgr.policy.maxOutput = 100
    expect((await runs.ended(await runs.start("fake:slow 200"), "failed")).reason).toBe("output_limit")
  })

  test("is limited for all together, says what to do, and is given back", async () => {
    const { runs, mgr } = await runGateway()
    const first = await runs.start("hello")
    const { expiresAt } = await runs.ended(first, "completed")
    mgr.policy.maxHeldTotal = mgr.retained.held + 2000
    const id = await runs.start("fake:slow 200")
    const { reason, error, output } = await runs.ended(id, "failed")
    expect([reason, error.code, output.content !== ""]).toEqual(["memory_limit", "runs_memory_full", true])
    expect(error.finishedBytes).toBeGreaterThan(0)
    expect(error.message).toContain("Remove finished results, or wait")
    expect(error.message).toContain(`(${expiresAt.slice(11, 16)} UTC)`)
    expect((await runs.list()).find((r) => r.id === id).error).toEqual(error)
    for (const one of [first, id]) expect((await runs.send("DELETE", `/${one}`)).json.deleted).toBe(true)
    expect(mgr.retained.held).toBe(0)
  })

  test("counts a request's body while it is needed", async () => {
    const { runs, mgr } = await runGateway({ runsMemoryLimit: 8000 })
    const big = await runs.create(CHAT_TARGET, chatBody(wordsOf(2000)))
    expect([big.status, big.json.reason, mgr.retained.held]).toEqual([202, "memory_limit", 0])
    const small = chatBody("fake:slow 3")
    let counted = 0
    mgr.lifecycle.afterPublish = () => Effect.sync(() => void (counted = mgr.retained.held))
    const { json } = await runs.create(CHAT_TARGET, small)
    await runs.ended(json.id, "completed")
    expect(counted).toBeGreaterThanOrEqual(small.length)
    expect(mgr.retained.held).toBe(mgr.retained.runs.get(json.id)!.held)
  })

  test("is freed by dropping the oldest of too many finished runs", async () => {
    const { mgr } = await runGateway()
    for (let i = 0; i < RUN_RETAINED_PER_OWNER + 1; i++) {
      const run = new Run({ id: "run_" + i, owner: "me", status: "completed", createdAt: i })
      mgr.retained.runs.set(run.id, run)
      mgr.retained.hold(run, 100)
    }
    Effect.runSync(mgr.retained.trim("me"))
    expect([mgr.retained.held, mgr.retained.runs.has("run_0")]).toEqual([RUN_RETAINED_PER_OWNER * 100, false])
  })
})

test("a caller has only so many runs at once, refused before their body is read", async () => {
  const { g, runs } = await runGateway()
  const ids = await Promise.all(Array.from({ length: ACTIVE_PER_OWNER }, () => runs.start("fake:slow 200")))
  let read = 0
  const piece = new Uint8Array(64 << 10)
  const body = new ReadableStream<Uint8Array>({
    pull: (c) => {
      if (read >= 8 << 20) return c.close()
      read += piece.length
      c.enqueue(piece)
    }
  })
  const refused = await g.fetch(`${RUNS}/v1/images/generations`, {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json" }
  })
  expect([refused.status, await refused.json()]).toEqual([
    429,
    { error: expect.objectContaining({ code: "too_many_runs" }) }
  ])
  expect(read).toBeLessThanOrEqual(DEFAULT_LIMITS.refusedDrainBytes + (4 << 20))
  for (const id of ids) await runs.send("POST", `/${id}/cancel`)
})

describe("before a run's body is read", () => {
  /** Uploads that have begun and not ended, on a gateway that counts what it reads. */
  const uploading = async (o: Options = {}) => {
    let read = 0
    const { g, mgr } = await runGateway({ noAuth: false, onBodyRead: (n) => void (read += n), ...o })
    const begin = async (key: string, size: number) => {
      const before = read
      const client = await dial(g)
      client.head(
        `POST ${CHAT_RUN}`,
        `Authorization: Bearer ${key}`,
        "Content-Type: application/json",
        `Content-Length: ${size}`
      )
      client.write("{")
      await waitFor(5000, () => read > before)
      return client
    }
    return { g, mgr, begin, bytesRead: () => read }
  }

  test("its caller needs the permission of what it runs", async () => {
    const { g, bytesRead } = await uploading()
    const refused = await g.post(CHAT_RUN, chatBody("hi"), await g.key("inference:image", "models:read"))
    expect([refused.status, refused.error.code, bytesRead()]).toEqual([403, "insufficient_permissions", 0])
  })

  test("it counts as one of its caller's, until its upload is given up", async () => {
    const { g, begin, bytesRead } = await uploading()
    const key = await g.key("inference:chat")
    const uploads = await Promise.all(Array.from({ length: ACTIVE_PER_OWNER }, () => begin(key, 1 << 20)))
    expect(await waitFor(5000, () => bytesRead() === ACTIVE_PER_OWNER)).toBe(true)
    expect((await g.post(CHAT_RUN, chatBody("hi"), key)).error.code).toBe("too_many_runs")
    expect(bytesRead()).toBe(ACTIVE_PER_OWNER)
    uploads[0]!.close()
    const started = async () => (await g.post(CHAT_RUN, chatBody("hi"), key)).status === 202
    expect(await waitFor(5000, started)).toBe(true)
  })

  test("its size counts towards what all runs may hold", async () => {
    const { g, mgr, begin, bytesRead } = await uploading({ runsMemoryLimit: 5000 })
    const upload = await begin(await g.key("inference:chat"), 4990)
    const { status, json } = await g.post(CHAT_RUN, chatBody("hi"), await g.key("inference:chat"))
    expect([status, json.reason, bytesRead()]).toEqual([202, "memory_limit", 1])
    upload.close()
    expect(await waitFor(5000, () => mgr.retained.held === 0)).toBe(true)
  })
})

describe("dismissing a run", () => {
  /** A run whose request won't obey a stop, holding output and a body. */
  const stuck = async () => {
    const { mgr, ...rest } = await runGateway()
    const run = new Run({ id: newRunID(), owner: "", target: CHAT_TARGET, status: RUN_IN_PROGRESS })
    const probe = await rest.runs.start("hi")
    await rest.runs.ended(probe, "completed")
    Object.assign(run, { owner: mgr.retained.runs.get(probe)!.owner, cancel: () => {}, queuedSeen: true })
    await rest.runs.send("DELETE", `/${probe}`)
    mgr.retained.runs.set(run.id, run)
    mgr.retained.hold(run, 1000)
    mgr.retained.holdBody(run, 500)
    return { mgr, run, ...rest }
  }

  test("that won't stop is not waited for forever", async () => {
    const { runs, mgr, run } = await stuck()
    mgr.policy.stopWait = 50
    expect((await runs.send("DELETE", `/${run.id}`)).json.deleted).toBe(true)
    expect([mgr.retained.held, await runs.list()]).toEqual([0, []])
  })

  test("stops waiting when its caller leaves, and the run stays until it expires", async () => {
    const { runs, mgr, run } = await stuck()
    mgr.policy.stopWait = 3600_000
    await runs.send("DELETE", `/${run.id}`, { signal: AbortSignal.timeout(100) }).catch(() => {})
    expect([mgr.retained.runs.has(run.id), run.stopStatus]).toEqual([true, "cancelled"])
    Deferred.doneUnsafe(run.done, Exit.void)
  })

  test("before it is queued ends it, and says so", async () => {
    const { runs, mgr } = await runGateway()
    let dismissed: Promise<{ readonly status: number }> | undefined
    mgr.lifecycle.afterPublish = () =>
      Effect.promise(async () => {
        const [run] = mgr.retained.runs.values()
        dismissed = runs.send("DELETE", `/${run!.id}`)
        await waitFor(5000, () => run!.stopStatus !== "")
      })
    const created = await runs.create(CHAT_TARGET, chatBody("x"))
    expect([created.status, created.error.code]).toEqual([409, "run_stopped"])
    expect((await dismissed)?.status).toBe(200)
    expect(await runs.list()).toEqual([])
  }, 15_000)
})

test("a shutdown waits for a run just published, and stops it", async () => {
  const { runs, mgr } = await runGateway()
  const { runs: hurried, mgr: closing } = await runGateway()
  let done = false
  let early = false
  let shutdown: Promise<void> | undefined
  mgr.lifecycle.afterPublish = () =>
    Effect.promise(async () => {
      shutdown = Effect.runPromise(mgr.shutdown(30_000)).then(() => void (done = true))
      await Bun.sleep(200)
      early = done
    })
  await runs.create(CHAT_TARGET, chatBody("fake:slow 5"))
  await shutdown
  expect([early, done]).toEqual([false, true])

  closing.lifecycle.afterPublish = () => closing.shutdown(50)
  const { status, json } = await hurried.create(CHAT_TARGET, chatBody("fake:slow 5"))
  if (status === 202) expect((await hurried.ended(json.id, "interrupted")).reason).toBe("gateway_restart")
})
