// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/video jobs_test.go and terminate_result_test.go: the job manager's owners, retention,
// limits, deadline, shutdown, memory pressure and the supervised stop.
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, References } from "effect"
import * as fs from "node:fs"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AdmissionError } from "../../src/memory/admission.ts"
import { ArtifactLimitError, VideoBusyError, videoError } from "../../src/video/errors.ts"
import {
  type Acquire,
  type Admission,
  type Backend,
  type BackendJob,
  type Job,
  Manager,
  type Options
} from "../../src/video/jobs.ts"

/** Completes each job with media of the requested size after one poll, unless the prompt asks it to keep generating. */
class ScriptBackend implements Backend {
  n = 0
  size = new Map<string, number>()
  slow = new Map<string, boolean>()

  submit(input: Readonly<Record<string, unknown>>): Effect.Effect<BackendJob, Error> {
    return Effect.sync(() => {
      this.n++
      const id = "job" + String.fromCharCode("a".charCodeAt(0) + this.n)
      const size = input["size"]
      this.size.set(id, typeof size === "number" ? size : 0)
      this.slow.set(id, input["prompt"] === "slow")
      return { id, status: "queued" }
    })
  }

  get(id: string): Effect.Effect<BackendJob, Error> {
    return Effect.sync(() => {
      if (this.slow.get(id) === true) return { id, status: "generating" }
      const data = new Uint8Array(this.size.get(id) ?? 0)
      return {
        id,
        status: "completed",
        media: { data, mimeType: "video/x-msvideo", format: "avi", fps: 16, frames: 33 }
      }
    })
  }
}

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)

const newTestManager = async (o: Partial<Options> = {}) => {
  const m = await run(
    Manager.make({
      backend: new ScriptBackend(),
      ...o,
      tempDir: mkdtempSync(join(tmpdir(), "lb-video-")),
      pollIntervalMs: 5
    })
  )
  const released = { n: 0 }
  return { m, released }
}

const noopAdmission = (released: { n: number }): Admission => ({
  ready: Effect.void,
  release: () => {
    released.n++
  }
})

const start = async (
  m: Manager,
  released: { n: number },
  owner: string,
  prompt: string,
  size: number,
  deadline: number
) => {
  const acquire: Acquire = Effect.succeed(noopAdmission(released))
  return run(m.start(owner, { prompt, size }, deadline, acquire, Effect.void))
}

const wait = (done: Effect.Effect<Job>) => run(done.pipe(Effect.timeout(5_000)))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test("TestJobOwnersAndRetention", async () => {
  const { m, released } = await newTestManager()
  const { job: j, terminal } = await start(m, released, "api-key:a", "ok", 100, 60_000)
  const got = await wait(terminal)
  expect(got.state).toBe("completed")
  expect(got.artifact?.bytes).toBe(100)
  expect(released.n).toBe(1)
  expect(await run(m.get("api-key:b", j.id))).toBeUndefined()
  expect(await run(m.artifact("api-key:b", j.id))).toBeUndefined()
  expect(await run(m.delete("api-key:b", j.id))).toBe(false)
  const a = await run(m.artifact("api-key:a", j.id))
  expect(a?.artifact.bytes).toBe(100)
  expect(a?.path).not.toBe("")
  expect(fs.statSync(a?.path ?? "").mode & 0o777).toBe(0o600)
  expect(fs.statSync(a?.path ?? "").size).toBe(100)
})

test("TestJobDeadlineAndShutdown", async () => {
  const { m, released } = await newTestManager()
  let s = await start(m, released, "o", "slow", 1, 50)
  let got = await wait(s.terminal)
  expect(got.state).toBe("cancelled")
  expect(got.reason).toBe("deadline")
  s = await start(m, released, "o", "slow", 1, 60_000)
  expect(await run(Effect.flip(m.start("o", {}, 60_000, Effect.succeed(undefined), Effect.void)))).toBeInstanceOf(
    VideoBusyError
  )
  await run(m.shutdown())
  got = await wait(s.terminal)
  expect(got.state).toBe("cancelled")
  expect(got.reason).toBe("shutdown")
  expect(await run(Effect.flip(m.start("o", {}, 60_000, Effect.succeed(undefined), Effect.void)))).toBeInstanceOf(
    VideoBusyError
  )
})

test("TestJobArtifactLimits", async () => {
  const { m, released } = await newTestManager({
    maxArtifactBytes: 1000,
    maxArtifactBytesTotal: 2500,
    maxTerminalJobs: 10
  })
  const first = await start(m, released, "o", "ok", 1001, 60_000)
  const got = await wait(first.terminal)
  expect(got.state).toBe("failed")
  expect(got.failure).toBeInstanceOf(ArtifactLimitError)
  expect(got.failure?.message).toBe("video artifact exceeds its limit: per job")
  const ids: Array<string> = []
  for (let i = 0; i < 3; i++) {
    const s = await start(m, released, "o", "ok", 1000, 60_000)
    await wait(s.terminal)
    ids.push(s.job.id)
  }
  // 3 x 1000 exceeds 2500: the oldest artifact was evicted for the third.
  expect(await run(m.artifact("o", ids[0] ?? ""))).toBeUndefined()
  for (const id of ids.slice(1)) expect(await run(m.artifact("o", id))).toBeDefined()
})

test("TestJobTTL", async () => {
  let now = 1_760_000_000_000
  const { m, released } = await newTestManager({ now: () => now })
  const s = await start(m, released, "o", "ok", 10, 60_000)
  await wait(s.terminal)
  now += 15 * 60_000 - 1_000
  expect(await run(m.get("o", s.job.id))).toBeDefined()
  now += 1_000
  expect(await run(m.get("o", s.job.id))).toBeUndefined()
})

test("TestPressureFailsActiveJob", async () => {
  const { m, released } = await newTestManager()
  const s = await start(m, released, "o", "slow", 1, 60_000)
  await sleep(30)
  await run(m.failActiveForMemoryPressure())
  const got = await wait(s.terminal)
  expect(got.state).toBe("failed")
  expect(got.failure).toBeInstanceOf(AdmissionError)
  expect(got.failure instanceof AdmissionError && got.failure.reason).toBe("memory-pressure")
})

// A supervised stop that fails leaves the job running; a later cancel retries it (TS contain
// resets the termination).
test("TestFailedStopRetries", async () => {
  const { m, released } = await newTestManager()
  let fail = true
  const stop = Effect.suspend(() => (fail ? Effect.fail(videoError("still running")) : Effect.void))
  const s = await run(m.start("o", { prompt: "slow" }, 60_000, Effect.succeed(noopAdmission(released)), stop))
  await sleep(20)
  const first = await run(m.cancel("o", s.job.id))
  expect(first?.error).toBeDefined()
  expect((await run(m.get("o", s.job.id)))?.state).not.toBe("cancelled")
  fail = false
  const second = await run(m.cancel("o", s.job.id))
  expect(second?.error).toBeUndefined()
  expect((await wait(s.terminal)).state).toBe("cancelled")
})

// Two cancels at once: the second waits for the first's stop and hears how it went. A stop that
// failed leaves the runtime possibly running, so neither cancel may report it stopped.
test("TestASecondCancelHearsHowTheStopWent", async () => {
  const { m, released } = await newTestManager()
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let calls = 0
  const stop = Effect.suspend(() => {
    if (++calls > 1) return Effect.void
    return Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(Effect.fail(videoError("still running")))
    )
  })
  const s = await run(m.start("o", { prompt: "slow" }, 60_000, Effect.succeed(noopAdmission(released)), stop))
  const first = Effect.runFork(m.cancel("o", s.job.id))
  await run(Deferred.await(entered))
  const second = Effect.runFork(m.cancel("o", s.job.id))
  await sleep(100)
  expect(second.pollUnsafe()).toBeUndefined() // the second cancel returned while the stop was still running
  await run(Deferred.succeed(release, undefined))
  expect((await run(Fiber.join(first)))?.error).toBeDefined()
  expect((await run(Fiber.join(second)))?.error).toBeDefined()
  expect(calls).toBe(1) // the second cancel stopped the runtime itself, not waiting for the first
  expect((await run(m.get("o", s.job.id)))?.state).not.toBe("cancelled")
  expect((await run(m.cancel("o", s.job.id)))?.error).toBeUndefined()
  expect((await wait(s.terminal)).state).toBe("cancelled")
})

test("a new manager removes an earlier run's job files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-video-"))
  fs.mkdirSync(join(dir, "video-jobs", "old"), { recursive: true })
  fs.writeFileSync(join(dir, "video-jobs", "old", "artifact"), "x")
  await run(Manager.make({ backend: new ScriptBackend(), tempDir: dir }))
  expect(fs.existsSync(join(dir, "video-jobs"))).toBe(false)
})

test("a backend failure fails the job; a backend cancel cancels it", async () => {
  const backend: Backend = {
    submit: () => Effect.succeed({ id: "b1", status: "generating" }),
    get: (id) => Effect.succeed({ id, status: "failed" })
  }
  const { m, released } = await newTestManager({ backend })
  const s = await start(m, released, "o", "ok", 1, 60_000)
  const got = await wait(s.terminal)
  expect(got.state).toBe("failed")
  expect(got.failure?.message).toBe("Video backend job failed.")
  expect(m.activeJobs).toBe(0)

  const cancelling: Backend = { submit: backend.submit, get: (id) => Effect.succeed({ id, status: "cancelled" }) }
  const c = await newTestManager({ backend: cancelling })
  const t = await start(c.m, c.released, "o", "ok", 1, 60_000)
  const j = await wait(t.terminal)
  expect(j.state).toBe("cancelled")
  expect(j.reason).toBe("backend")
})

test("a mismatched backend job ID fails the job; an unavailable admission fails it", async () => {
  const backend: Backend = {
    submit: () => Effect.succeed({ id: "b1", status: "queued" }),
    get: () => Effect.succeed({ id: "b2", status: "queued" })
  }
  const { m, released } = await newTestManager({ backend })
  const s = await start(m, released, "o", "ok", 1, 60_000)
  expect((await wait(s.terminal)).failure?.message).toBe("Video backend returned a mismatched job ID.")

  const u = await run(m.start("o", {}, 60_000, Effect.succeed(undefined), Effect.void))
  expect((await wait(u.terminal)).failure?.message).toBe("Video runtime admission is unavailable.")
})

test("prepare converts the artifact before it is kept", async () => {
  const { m, released } = await newTestManager({
    prepare: (media) =>
      Effect.succeed({ data: new Uint8Array(7), mimeType: "video/mp4", format: "mp4", fps: media.fps, frames: 33 })
  })
  const s = await start(m, released, "o", "ok", 100, 60_000)
  const got = await wait(s.terminal)
  expect(got.artifact).toEqual({ bytes: 7, mimeType: "video/mp4", format: "mp4", fps: 16, frames: 33 })
})

test("delete removes only a finished job", async () => {
  const { m, released } = await newTestManager()
  const s = await start(m, released, "o", "slow", 1, 60_000)
  expect(await run(m.delete("o", s.job.id))).toBe(false)
  expect(m.activeJobs).toBe(1)
  await run(m.cancelActive())
  expect((await wait(s.terminal)).reason).toBe("cancelled")
  expect(m.activeJobs).toBe(0)
  expect(await run(m.delete("o", s.job.id))).toBe(true)
  expect(await run(m.get("o", s.job.id))).toBeUndefined()
})

test("a failed deadline stop is reported as a containment failure", async () => {
  const reports: Array<string> = []
  const { m, released } = await newTestManager({
    onContainmentFailure: (_id, source, err) => Effect.sync(() => reports.push(`${source}: ${err.message}`))
  })
  let fail = true
  const stop = Effect.suspend(() => (fail ? Effect.fail(videoError("still running")) : Effect.void))
  const s = await run(m.start("o", { prompt: "slow" }, 20, Effect.succeed(noopAdmission(released)), stop))
  await sleep(80)
  expect(reports).toEqual(["deadline: still running"])
  fail = false
  await run(m.cancel("o", s.job.id))
  expect((await wait(s.terminal)).state).toBe("cancelled")
})

test("the runner and the deadline keep the start caller's services", async () => {
  const reports: Array<string> = []
  const { m, released } = await newTestManager({
    onContainmentFailure: (_id, source) =>
      Effect.gen(function* () {
        const annotations = yield* References.CurrentLogAnnotations
        reports.push(`${source}: ${String(annotations["request"])}`)
      })
  })
  let fail = true
  const stop = Effect.suspend(() => (fail ? Effect.fail(videoError("still running")) : Effect.void))
  const s = await run(
    m
      .start("o", { prompt: "slow" }, 20, Effect.succeed(noopAdmission(released)), stop)
      .pipe(Effect.annotateLogs({ request: "r1" }))
  )
  await sleep(80)
  expect(reports).toEqual(["deadline: r1"])
  fail = false
  await run(m.cancel("o", s.job.id))
  expect((await wait(s.terminal)).state).toBe("cancelled")
})

test("a job cancelled while it waits for admission interrupts acquire and settles admission", async () => {
  const { m, released } = await newTestManager()
  const started = Deferred.makeUnsafe<void>()
  let interrupted = false
  const acquire: Acquire = Deferred.succeed(started, undefined).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
  )
  const s = await run(m.start("o", { prompt: "slow" }, 60_000, acquire, Effect.void))
  await run(Deferred.await(started))
  const c = await run(m.cancel("o", s.job.id))
  expect(c?.error).toBeUndefined()
  expect((await wait(s.terminal)).state).toBe("cancelled")
  expect(interrupted).toBe(true)
  expect(released.n).toBe(0)
  expect(m.activeJobs).toBe(0)
})
