// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** review03_lab_test.go: the web review's lab findings (03-M1, M5, M6). */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import type { Principal } from "../../src/auth/auth.ts"
import type { APIResult } from "../../src/web/core.ts"
import { Req } from "../../src/web/http.ts"
import { RESULT_BYTES, RESULT_BYTES_EACH, RESULT_LIMIT, RESULT_TTL, ResultStore, ownerOf } from "../../src/web/lab.ts"
import type { ImageRequest } from "../../src/web/labimage.ts"
import { LabNotes, NOTE_LIMIT, type LabRun, labItem, notesOf } from "../../src/web/labruns.ts"
import { answer, plainUI, send, wrap } from "./harness.ts"

const MIB = 1 << 20

const imageRun = (id: string): LabRun => ({
  ID: id,
  Target: "/v1/images/generations",
  Status: "completed",
  Reason: "",
  Model: "",
  Error: undefined,
  CreatedAt: 0
})

const imageRequest = (n: number): ImageRequest => ({
  Prompt: "a boat",
  Avoid: "",
  Size: "",
  Model: "",
  Look: "",
  Seed: -1,
  N: n,
  Steps: "",
  Source: "",
  Change: ""
})

const request = () => new Req({ method: "GET", url: "/", host: "127.0.0.1:2273", headers: new Headers() })

const pictureReply = () => answer(200, `{"data":[{"b64_json":"${Buffer.from("png").toString("base64")}"}]}`)

describe("review 03 lab", () => {
  test("TestResultStoreBudgets", () => {
    const s = new ResultStore()
    const other = s.put("b", "audio/wav", new Uint8Array(50 * MIB))
    const first = s.put("a", "audio/wav", new Uint8Array(50 * MIB))
    s.put("a", "audio/wav", new Uint8Array(50 * MIB))
    s.put("a", "audio/wav", new Uint8Array(50 * MIB)) // a now holds 150 MiB: over its 128 MiB share
    expect(s.get("a", first)).toBeUndefined()
    expect(s.get("b", other)).toBeDefined()
    expect(s.each.get("a") ?? 0).toBeLessThanOrEqual(RESULT_BYTES_EACH)
    expect(s.bytes).toBeLessThanOrEqual(RESULT_BYTES)
    // Over the whole budget, the oldest goes, whoever's it is.
    s.put("c", "audio/wav", new Uint8Array(100 * MIB))
    expect(s.bytes).toBeLessThanOrEqual(RESULT_BYTES)
    // Expired results go when something new comes in, not only when they're asked for.
    const e = new ResultStore()
    const old = e.put("a", "image/png", new Uint8Array(MIB))
    const item = e.items.get(old)
    if (item === undefined) throw new Error("no result")
    e.items.set(old, { ...item, at: Date.now() - RESULT_TTL - 60_000 })
    e.put("a", "image/png", new TextEncoder().encode("x"))
    expect(e.items.has(old)).toBe(false)
    expect(e.bytes).toBe(1)
    // The count cap still holds.
    const c = new ResultStore()
    for (let i = 0; i < RESULT_LIMIT + 5; i++) c.put("a", "image/png", new TextEncoder().encode("x"))
    expect([c.items.size, c.order.length]).toEqual([RESULT_LIMIT, RESULT_LIMIT])
  })

  test("TestLabNotesAreCapped", () => {
    const n = new LabNotes()
    for (let i = 0; i < NOTE_LIMIT + 40; i++) n.put("a", `run${i}`, "words")
    expect(n.items.size).toBeLessThanOrEqual(NOTE_LIMIT)
    expect(n.get("a", `run${NOTE_LIMIT + 39}`)).toBeDefined()
  })

  test("TestLabNoteConcurrentReadsAndWrites", async () => {
    const web = plainUI({ noAuth: true, call: wrap(pictureReply) })
    const u = web.ui
    const r = request()
    r.principal = await Effect.runPromise(u.principal(r))
    const owner = ownerOf(u, r)
    notesOf(u).put(owner, "run1", "a boat")
    const run = imageRun("run1")
    const work: Array<Effect.Effect<unknown>> = []
    for (let i = 0; i < 8; i++) {
      work.push(Effect.sync(() => notesOf(u).setImage(owner, "run1", imageRequest(1 + (i % 2)))))
      work.push(labItem(u, r, run))
    }
    await Effect.runPromise(Effect.all(work, { concurrency: "unbounded" }))
    const v = await Effect.runPromise(labItem(u, r, run))
    expect(v.Pictures?.length ?? 0).toBe(1)
  })

  test("TestSlowCollectDoesNotBlockOthers", async () => {
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    const web = plainUI({
      noAuth: true,
      call: (_p, _m, path) =>
        path.includes("/slow/")
          ? Effect.promise(() => released).pipe(Effect.map(pictureReply))
          : Effect.sync(pictureReply)
    })
    const u = web.ui
    const as = (id: string) => {
      const r = request()
      const p: Principal = { kind: "browser-session", id, name: "", permissions: [] }
      r.principal = p
      return r
    }
    const slow = as("a")
    const fast = as("b")
    notesOf(u).put(ownerOf(u, slow), "slow", "x")
    notesOf(u).put(ownerOf(u, fast), "fast", "y")
    const slowFiber = Effect.runFork(labItem(u, slow, imageRun("slow")))
    await Bun.sleep(50)
    const v = await Effect.runPromise(
      labItem(u, fast, imageRun("fast")).pipe(Effect.timeout("2 seconds"), Effect.option)
    )
    expect(v._tag).toBe("Some")
    if (v._tag === "Some") expect(v.value.Pictures?.length ?? 0).toBe(1)
    release()
    await Effect.runPromise(Fiber.join(slowFiber))
  })

  test("TestVideoRangeRequestsFetchOnce", async () => {
    const video = new TextEncoder().encode("0123456789".repeat(1000))
    let calls = 0
    const web = plainUI({
      noAuth: true,
      call: (_p, _m, path) =>
        Effect.sync((): APIResult => {
          if (path.endsWith("/content")) {
            calls++
            return { status: 200, headers: new Headers({ "Content-Type": "video/mp4" }), body: video }
          }
          return { status: 404, body: new Uint8Array() }
        })
    })
    for (let i = 0; i < 5; i++) {
      const w = await send(web, "GET", "/app/lab/video/job1/content", {
        Range: `bytes=${i * 100}-${i * 100 + 99}`
      })
      expect(w.status).toBe(206)
      expect(w.body).toBe(new TextDecoder().decode(video.slice(i * 100, i * 100 + 100)))
    }
    expect(calls).toBe(1)
  })
})
