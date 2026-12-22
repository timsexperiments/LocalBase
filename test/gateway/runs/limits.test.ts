// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { Deferred, Effect, Exit } from "effect"
import { HttpServerRequest } from "effect/http"
import { DEFAULT_LIMITS } from "../../../src/gateway/httpx/limits.ts"
import { RunAnswer } from "../../../src/gateway/runs/answer.ts"
import type { Manager } from "../../../src/gateway/runs/manager.ts"
import { newRunID, Run } from "../../../src/gateway/runs/run.ts"
import {
  afterTheStop,
  CHAT_TARGET,
  CODE_MEMORY_FULL,
  RUN_CANCELLED,
  RUN_COMPLETED,
  RUN_EVENT_HELD_FOR,
  RUN_FAILED,
  RUN_IN_PROGRESS,
  RUN_MAX_HELD,
  RUN_RETAINED_PER_OWNER,
  RUN_RETENTION,
  RUNS_MAX_HELD
} from "../../../src/gateway/runs/runs.ts"
import {
  chatBody,
  closeAll,
  content,
  flushed,
  type Json,
  newManager,
  newRunHarness,
  stubOptions,
  tempDir,
  waitFor,
  wordsOf
} from "./harness.ts"

afterEach(closeAll)

const MIB = 1 << 20
const enc = new TextEncoder()

const errorOf = (m: Json): Json => (m["error"] ?? {}) as Json

/** stuckRun: a run whose inner request has not ended and won't obey a stop, holding output and a body. */
const stuckRun = (m: Manager): Run => {
  const r = new Run({ id: newRunID(), owner: "local", target: CHAT_TARGET, status: RUN_IN_PROGRESS })
  r.cancel = () => {}
  r.queuedSeen = true
  r.held = 1000
  r.body = 500
  m.retained.held += 1500
  m.retained.runs.set(r.id, r)
  return r
}

describe("memory limits", () => {
  // A chat run over what it may hold ends failed, with what it had, and the backend is told to stop.
  test("a run over its memory limit fails with what it had", async () => {
    const h = newRunHarness()
    h.mgr.policy.maxHeld = 3000
    const m = await h.client.waitStatus(await h.client.start("fake:slow 200"), "failed")
    expect(m["reason"]).toBe("output_limit")
    expect(content(m)).not.toBe("")
    expect(h.mgr.retained.held).toBeLessThanOrEqual(3000)
  })

  // All runs together have a limit too, with its own reason, and dropping a run gives its share back.
  test("runs over their total memory limit fail and give it back", async () => {
    const h = newRunHarness()
    h.mgr.policy.maxHeldTotal = 3000
    const id = await h.client.start("fake:slow 200")
    const m = await h.client.waitStatus(id, "failed")
    expect(m["reason"]).toBe("memory_limit")
    expect(content(m)).not.toBe("")
    expect(h.mgr.retained.held).toBeGreaterThan(0)
    expect(h.mgr.retained.held).toBeLessThanOrEqual(3000)
    const e = errorOf(m)
    expect(e["code"]).toBe(CODE_MEMORY_FULL)
    expect(String(e["message"])).toContain("wait for the running ones")
    const [code] = await h.client.do("DELETE", "/_localbase/runs/" + id)
    expect(code).toBe(200)
    expect(h.mgr.retained.held).toBe(0)
  })

  // The other ways a run goes give it back too.
  test("an expired run gives back what it held", async () => {
    const h = newRunHarness()
    const id = await h.client.start("hello")
    await h.client.waitStatus(id, "completed")
    expect(h.mgr.retained.held).toBeGreaterThan(0)
    const later = Date.now() + 2 * RUN_RETENTION
    h.mgr.policy.now = () => later
    Effect.runSync(h.mgr.retained.sweepExpired)
    expect(h.mgr.retained.held).toBe(0)
  })

  // A media result counts while it arrives and stays counted if kept; a failure gives it back.
  test("a media body counts and a failure gives it back", async () => {
    const { mgr: m, close } = newManager(stubOptions(""))
    try {
      const newRun = () => {
        const r = new Run({ id: "run_test", target: "/v1/images/generations" })
        r.cancel = () => {}
        r.queuedSeen = true
        return { r, w: new RunAnswer(m, r) }
      }
      const kept = newRun()
      kept.w.writeHeader(200)
      kept.w.write(new Uint8Array(1000))
      expect(m.retained.held).toBe(1000)
      Effect.runSync(m.lifecycle.settle(kept.r, kept.w))
      expect(m.retained.held).toBe(1000)
      expect(kept.r.result?.length).toBe(1000)
      m.retained.release(kept.r)

      const refused = newRun()
      refused.w.writeHeader(500)
      refused.w.write(enc.encode(`{"error":{"message":"no"}}`))
      Effect.runSync(m.lifecycle.settle(refused.r, refused.w))
      expect(m.retained.held).toBe(0)
      expect(refused.r.error).toEqual({ message: "no" })

      m.policy.maxHeldTotal = 500
      const over = newRun()
      over.w.writeHeader(200)
      over.w.write(new Uint8Array(1000))
      expect(over.r.stopStatus).toBe(RUN_FAILED)
      expect(over.r.stopReason).toBe("memory_limit")
      expect(over.w.bodyLength).toBe(0)
      expect(m.retained.held).toBe(0)
    } finally {
      await close()
    }
  })

  // Many tiny chunks are what the 8 MiB of payload doesn't see: their overhead is counted.
  test("tiny chunks count their overhead", async () => {
    const { mgr: m, close } = newManager(stubOptions(""))
    try {
      const r = new Run({ target: CHAT_TARGET })
      r.cancel = () => {}
      const w = new RunAnswer(m, r)
      m.policy.maxHeld = 10 * (2 * 2 + RUN_EVENT_HELD_FOR)
      for (let i = 0; i < 11; i++) w.event("data: {}")
      expect(r.eventList.length).toBe(10)
      expect(r.stopReason).toBe("output_limit")
    } finally {
      await close()
    }
  })

  // The limits in the options are the runs' limits, and unset they are the defaults.
  test("the limits are the options", async () => {
    const a = newManager({ ...stubOptions(""), maxHeld: 5 * MIB, maxHeldTotal: 7 * MIB })
    const b = newManager(stubOptions(""))
    expect([a.mgr.policy.maxHeld, a.mgr.policy.maxHeldTotal]).toEqual([5 * MIB, 7 * MIB])
    expect([b.mgr.policy.maxHeld, b.mgr.policy.maxHeldTotal]).toEqual([RUN_MAX_HELD, RUNS_MAX_HELD])
    await a.close()
    await b.close()
  })

  // A run refused before it queues leaves nothing counted.
  test("a refused run leaves nothing counted", async () => {
    const h = newRunHarness()
    const [code, m] = await h.client.do("POST", "/_localbase/runs/v1/chat/completions", `{"messages":[]}`)
    expect(code).toBe(400)
    expect(m["error"]).toBeDefined()
    expect(h.mgr.retained.held).toBe(0)
    const [listed, list] = await h.client.do("GET", "/_localbase/runs")
    expect(listed).toBe(200)
    expect(list["data"]).toEqual([])
  })

  // Runs dropped for being over an owner's retained count give back what they held.
  test("a trimmed run gives back what it held", async () => {
    const { mgr: m, close } = newManager(stubOptions(""))
    try {
      const now = Date.now()
      for (let i = 0; i < RUN_RETAINED_PER_OWNER + 1; i++) {
        const r = new Run({ id: "run_" + i, owner: "me", status: RUN_COMPLETED, createdAt: now + i * 1000 })
        r.held = 100
        m.retained.held += 100
        m.retained.runs.set(r.id, r)
      }
      Effect.runSync(m.retained.trim("me"))
      expect(m.retained.held).toBe(RUN_RETAINED_PER_OWNER * 100)
      expect(m.retained.runs.has("run_0")).toBe(false)
    } finally {
      await close()
    }
  })

  // A run read back after a restart holds its output again, so it counts again.
  test("a restored run counts", async () => {
    const dir = tempDir()
    const first = newManager(stubOptions(dir))
    const id = newRunID()
    const r = new Run({ id, owner: "me", target: CHAT_TARGET, status: RUN_COMPLETED, expiresAt: Date.now() + 3600_000 })
    r.output.content = "x".repeat(5000)
    first.mgr.checkpoints.save(r)
    await flushed(first.mgr)
    const second = newManager(stubOptions(dir))
    try {
      expect(second.mgr.retained.runs.has(id)).toBe(true)
      expect(second.mgr.retained.held).toBeGreaterThanOrEqual(5000)
    } finally {
      await first.close()
      await second.close()
    }
  })

  // The refusal says what holds the memory, how much, when the oldest goes, and what to do.
  test("a full total says what holds it and what to do", async () => {
    const h = newRunHarness()
    const c = h.client
    const first = await c.start("hello")
    await c.waitStatus(first, "completed")
    const done = await c.get(first)
    h.mgr.policy.maxHeldTotal = h.mgr.retained.held + 1 // Full, with a finished run holding it.
    const m = await c.waitStatus(await c.start("fake:slow 200"), "failed")
    expect(m["reason"]).toBe("memory_limit")
    const e = errorOf(m)
    expect(e["code"]).toBe(CODE_MEMORY_FULL)
    const expires = new Date(String(done["expiresAt"]))
    const hhmm = expires.toISOString().slice(11, 16)
    const message = String(e["message"])
    for (const want of [
      "Results are holding 1 MiB",
      "the limit is 1 MiB",
      "Finished results hold 1 MiB",
      "Remove finished results, or wait",
      "when the last one is removed",
      "and the oldest expires ",
      ` after this was stopped (${hhmm} UTC).`
    ]) {
      expect(message).toContain(want)
    }
    expect(Number(e["finishedBytes"])).toBeGreaterThan(0)
    expect(e["oldestExpiresAt"]).toBe(expires.toISOString().replace(/\.\d+Z$/, "Z"))
  })

  // The time given is the oldest finished result's, and only finished runs are summed.
  test("a full total names the oldest finished result", async () => {
    const { mgr: m, close } = newManager(stubOptions(""))
    try {
      const soon = Date.UTC(2026, 10, 3, 9, 15)
      const later = Date.UTC(2026, 10, 3, 9, 45)
      ;[later, soon, later].forEach((exp, i) => {
        const r = new Run({ id: "run_" + i, status: RUN_COMPLETED, expiresAt: exp })
        r.held = MIB
        m.retained.runs.set(r.id, r)
      })
      const active = new Run({ id: "run_active", status: RUN_IN_PROGRESS })
      active.held = 5 * MIB
      m.retained.runs.set(active.id, active)
      m.retained.held = 8 * MIB
      m.policy.now = () => soon - 29 * 60_000 // stopped 29 minutes before
      const e = m.retained.memoryFullError()
      const message = String(e["message"])
      for (const want of [
        "Results are holding 8 MiB",
        "Finished results hold 3 MiB",
        "and the oldest expires 29 minutes after this was stopped (09:15 UTC). Remove finished results"
      ]) {
        expect(message).toContain(want)
      }
      expect(e["finishedBytes"]).toBe(3 * MIB)
      expect(e["oldestExpiresAt"]).toBe("2026-11-03T09:15:00Z")
    } finally {
      await close()
    }
  })

  // How long until the oldest result goes, from when the run was stopped, rounded up to whole minutes.
  test.each([
    [0, "less than a minute"],
    [30_000, "less than a minute"],
    [60_000, "1 minute"],
    [61_000, "2 minutes"],
    [29 * 60_000, "29 minutes"],
    [59 * 60_000 + 30_000, "1 hour"],
    [65 * 60_000, "1 hour 5 minutes"],
    [61 * 60_000, "1 hour 1 minute"],
    [121 * 60_000, "2 hours 1 minute"],
    [120 * 60_000, "2 hours"],
    [-60_000, "less than a minute"]
  ])("the wait of %p ms is %p", (ms, want) => {
    expect(afterTheStop(ms)).toBe(want)
  })
})

describe("bounds", () => {
  // Review 02, M3: a run refused before the queue is visible for a moment, and a DELETE in that moment
  // waited forever for an end that never came.
  test("a DELETE of a run refused before the queue returns", async () => {
    const h = newRunHarness()
    let deleted: Promise<number> | undefined
    let r: Run | undefined
    h.mgr.lifecycle.afterPublish = () =>
      Effect.promise(async () => {
        h.mgr.lifecycle.afterPublish = undefined
        r = [...h.mgr.retained.runs.values()][0]
        const id = r?.id ?? ""
        deleted = fetch(h.base + "/_localbase/runs/" + id, { method: "DELETE" }).then(async (resp) => {
          await resp.text()
          return resp.status
        })
        // The DELETE has found the run and stopped it, and now waits for it to end.
        await waitFor(5000, () => r?.stopStatus !== "")
      })
    const [code, m] = await h.client.do(
      "POST",
      "/_localbase/runs/v1/chat/completions",
      `{"model":"nope","messages":[{"role":"user","content":"x"}]}`
    )
    // The run was stopped before it reached the queue, and the handler still answers as /v1 would.
    expect(code).toBe(404)
    expect((m["error"] as Json | undefined)?.["code"]).toBe("model_not_found")
    const status = await Promise.race([deleted, new Promise<string>((res) => setTimeout(() => res("timeout"), 15_000))])
    if (status === "timeout" && r !== undefined) Deferred.doneUnsafe(r.done, Exit.void)
    expect(status).toBe(200)
    const [, list] = await h.client.do("GET", "/_localbase/runs")
    expect(list["data"]).toEqual([])
  })

  // Review 02, M7: the limit on active runs is checked before a body is read, not after.
  test("the active run limit comes before the body", async () => {
    const h = newRunHarness()
    const ids: Array<string> = []
    for (let i = 0; i < 4; i++) ids.push(await h.client.start("fake:slow 200"))
    try {
      const size = 8 << 20 // over the drain of a refused body, under MAX_BODY
      let read = 0
      const piece = new Uint8Array(64 << 10)
      const body = new ReadableStream<Uint8Array>({
        pull: (c) => {
          if (read >= size) return c.close()
          read += piece.length
          c.enqueue(piece)
        }
      })
      const web = new Request("http://127.0.0.1/_localbase/runs/v1/images/generations", {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
        duplex: "half"
      })
      const res = await Effect.runPromise(
        h.mgr.lifecycle
          .create("/v1/images/generations")
          .pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)))
      )
      expect(res.status).toBe(429)
      expect(read).toBeLessThanOrEqual(DEFAULT_LIMITS.refusedDrainBytes + 1)
    } finally {
      for (const id of ids) await h.client.do("POST", "/_localbase/runs/" + id + "/cancel")
    }
  })

  // Review 02, M7: a run's body counts towards the runs' memory while its request holds it.
  test("a run's body counts towards the runs' memory", async () => {
    const h = newRunHarness()
    const c = h.client
    h.mgr.policy.maxHeldTotal = 8000
    const big = chatBody(wordsOf(2000))
    let [code, m] = await c.do("POST", "/_localbase/runs/v1/chat/completions", big)
    expect(code).toBe(202)
    expect(m["status"]).toBe("failed")
    expect(m["reason"]).toBe("memory_limit")
    expect(content(m)).toBe("")
    const e = errorOf(m)
    expect(e["code"]).toBe(CODE_MEMORY_FULL)
    expect(e["type"]).toBe("server_error")
    expect(String(e["message"])).toContain("Results are holding")
    const got = await c.get(String(m["id"]))
    expect([got["status"], got["reason"]]).toEqual(["failed", "memory_limit"])
    expect(h.mgr.retained.held).toBe(0)

    const small = chatBody("fake:slow 3")
    let atPublish = 0
    h.mgr.lifecycle.afterPublish = () =>
      Effect.sync(() => {
        atPublish = h.mgr.retained.held
      })
    ;[code, m] = await c.do("POST", "/_localbase/runs/v1/chat/completions", small)
    expect(code).toBe(202)
    const id = String(m["id"])
    expect(atPublish).toBeGreaterThanOrEqual(small.length)
    expect(content(await c.waitStatus(id, "completed"))).toBe(wordsOf(3))
    const r = h.mgr.retained.runs.get(id)
    expect(h.mgr.retained.held).toBe(r?.held ?? -1)
  })

  // A DELETE waits for a stopped run as long as a cancel does, then dismisses it anyway.
  test("a DELETE of a run that won't stop is bounded", async () => {
    const h = newRunHarness()
    const m = h.mgr
    m.policy.stopWait = 50
    const r = stuckRun(m)
    const started = Date.now()
    const [code, body] = await h.client.do("DELETE", "/_localbase/runs/" + r.id)
    expect(code).toBe(200)
    expect(body["deleted"]).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(m.retained.held).toBe(0)
    // It took a little more before it ended.
    r.held += 300
    m.retained.held += 300
    const w = new RunAnswer(m, r)
    w.writeHeader(200)
    w.sse = true
    Effect.runSync(m.lifecycle.settle(r, w))
    expect(m.retained.held).toBe(0)
    await flushed(m)
    expect(fs.existsSync(m.checkpoints.path(r.id))).toBe(false)
    const [, list] = await h.client.do("GET", "/_localbase/runs")
    expect(list["data"]).toEqual([])
  })

  // A DELETE whose caller leaves stops waiting, and leaves the run, stopped, to expire.
  test("a DELETE whose caller leaves stops waiting", async () => {
    const h = newRunHarness()
    const m = h.mgr
    m.policy.stopWait = 3600_000
    const r = stuckRun(m)
    const ac = new AbortController()
    const web = new Request("http://127.0.0.1/_localbase/runs/" + r.id, { method: "DELETE", signal: ac.signal })
    setTimeout(() => ac.abort(), 50)
    const res = await Promise.race([
      Effect.runPromise(
        m.route.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)))
      ),
      new Promise<undefined>((res) => setTimeout(() => res(undefined), 5000))
    ])
    if (res === undefined) Deferred.doneUnsafe(r.done, Exit.void)
    expect(res).toBeDefined()
    expect(m.retained.runs.has(r.id)).toBe(true)
    expect(r.stopStatus).toBe(RUN_CANCELLED)
    expect(res?.body._tag).toBe("Empty")
  })
})
