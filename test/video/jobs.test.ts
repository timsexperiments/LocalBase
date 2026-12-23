// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Video jobs: who owns them, how they end, what is kept, and stopping a runtime that won't. */
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, References } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { AdmissionError } from "../../src/memory/admission.ts"
import { ArtifactLimitError, VideoBusyError, videoError } from "../../src/video/errors.ts"
import { type Acquire, type Backend, type Job, Manager, type Options } from "../../src/video/jobs.ts"
import { failureOf, run, sleep, waitFor } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"
import { media } from "./videotest.ts"

type Status = "queued" | "generating" | "completed" | "failed" | "cancelled"

/** A backend whose jobs are in `status` when asked, with media of the size in their input. */
const backendIn = (status: Status, answersAs?: string): Backend => {
  const sizes: Array<number> = []
  return {
    submit: (input) => Effect.sync(() => ({ id: `job${sizes.push(Number(input["size"]) || 0)}`, status: "queued" })),
    get: (id) =>
      Effect.sync(() => {
        const data = new Uint8Array(sizes[Number(id.slice(3)) - 1]!)
        return { id: answersAs ?? id, status, ...(status === "completed" && { media: media({ data }) }) }
      })
  }
}

interface StartOptions {
  readonly owner?: string
  readonly size?: number
  readonly deadlineMs?: number
  readonly acquire?: Acquire
  readonly stop?: Effect.Effect<void, Error>
}

const newManager = async (status: Status, options: Partial<Options> = {}) => {
  const defaults = { backend: backendIn(status), tempDir: tempDir(), pollIntervalMs: 5 }
  const manager = await run(Manager.make({ ...defaults, ...options }))
  const admissions = { released: 0 }
  const admitted: Acquire = Effect.succeed({ ready: Effect.void, release: () => void admissions.released++ })
  const starting = ({ owner = "o", size = 1, deadlineMs = 60_000, acquire = admitted, stop }: StartOptions = {}) =>
    manager.start(owner, { size }, deadlineMs, acquire, stop ?? Effect.void)
  const start = async (options?: StartOptions) => {
    const { job, terminal } = await run(starting(options))
    const ended = (): Promise<Job> => run(terminal.pipe(Effect.timeout(5000)))
    const state = async () => (await run(manager.get("o", job.id)))?.state
    return { id: job.id, ended, state, cancel: () => run(manager.cancel("o", job.id)) }
  }
  return { manager, admissions, starting, start }
}

test("only a job's owner can see, take or delete it", async () => {
  const { manager, admissions, start } = await newManager("completed")
  const { id, ended } = await start({ owner: "api-key:a", size: 100 })
  expect(await ended()).toMatchObject({ state: "completed", artifact: { bytes: 100 } })
  expect(admissions.released).toBe(1)
  expect(await run(manager.get("api-key:b", id))).toBeUndefined()
  expect(await run(manager.artifact("api-key:b", id))).toBeUndefined()
  expect(await run(manager.delete("api-key:b", id))).toBe(false)
  const { artifact, path } = (await run(manager.artifact("api-key:a", id)))!
  expect([artifact.bytes, fs.statSync(path).size, fs.statSync(path).mode & 0o777]).toEqual([100, 100, 0o600])
})

describe("a job ends", () => {
  test.each<[string, Partial<Options>, StartOptions, Partial<Job>]>([
    ["at its deadline", {}, { deadlineMs: 50 }, { state: "cancelled", reason: "deadline" }],
    ["when the backend cancels it", { backend: backendIn("cancelled") }, {}, { state: "cancelled", reason: "backend" }],
    [
      "when the backend fails",
      { backend: backendIn("failed") },
      {},
      { state: "failed", failure: videoError("Video backend job failed.") }
    ],
    [
      "when the backend answers for another job",
      { backend: backendIn("queued", "other") },
      {},
      { state: "failed", failure: videoError("Video backend returned a mismatched job ID.") }
    ],
    [
      "when it is not admitted",
      {},
      { acquire: Effect.succeed(undefined) },
      { state: "failed", failure: videoError("Video runtime admission is unavailable.") }
    ]
  ])("%s", async (_, options, startOptions, expected) => {
    const { manager, start } = await newManager("generating", options)
    const { failure, ...job } = await (await start(startOptions)).ended()
    const { failure: expectedFailure, ...rest } = expected
    expect(job).toMatchObject(rest)
    expect(failure?.message).toBe(expectedFailure?.message)
    expect(manager.activeJobs).toBe(0)
  })

  test("under memory pressure", async () => {
    const { manager, start } = await newManager("generating")
    const job = await start()
    await waitFor("the job to run", async () => (await job.state()) !== "queued")
    await run(manager.failActiveForMemoryPressure())
    const { state, failure } = await job.ended()
    expect(state).toBe("failed")
    expect(failure instanceof AdmissionError && failure.reason).toBe("memory-pressure")
  })

  test("at shutdown, after which none starts; and only one runs at a time", async () => {
    const { manager, start, starting } = await newManager("generating")
    const job = await start()
    expect(await failureOf(starting())).toBeInstanceOf(VideoBusyError)
    await run(manager.shutdown())
    expect(await job.ended()).toMatchObject({ state: "cancelled", reason: "shutdown" })
    expect(await failureOf(starting())).toBeInstanceOf(VideoBusyError)
  })

  test("when it is cancelled while it waits for admission", async () => {
    const { manager, admissions, start } = await newManager("generating")
    let [waiting, interrupted] = [false, false]
    const acquire: Acquire = Effect.suspend(() => ((waiting = true), Effect.never)).pipe(
      Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
    )
    const job = await start({ acquire })
    await waitFor("the admission", () => waiting)
    expect((await job.cancel())?.error).toBeUndefined()
    expect((await job.ended()).state).toBe("cancelled")
    expect([interrupted, admissions.released, manager.activeJobs]).toEqual([true, 0, 0])
  })
})

describe("what is kept", () => {
  test("is bounded for each job and for all of them, the oldest going first", async () => {
    const limits = { maxArtifactBytes: 1000, maxArtifactBytesTotal: 2500, maxTerminalJobs: 10 }
    const { manager, start } = await newManager("completed", limits)
    const { state, failure } = await (await start({ size: 1001 })).ended()
    expect([state, failure?.message]).toEqual(["failed", "video artifact exceeds its limit: per job"])
    expect(failure).toBeInstanceOf(ArtifactLimitError)
    const kept: Array<boolean> = []
    const jobs = []
    for (let i = 0; i < 3; i++) {
      jobs.push(await start({ size: 1000 }))
      await jobs[i]!.ended()
    }
    for (const { id } of jobs) kept.push((await run(manager.artifact("o", id))) !== undefined)
    expect(kept).toEqual([false, true, true])
  })

  test("goes after a quarter of an hour, or when a finished job is deleted", async () => {
    let now = 1_760_000_000_000
    const { manager, start } = await newManager("completed", { now: () => now })
    const expiring = await start()
    await expiring.ended()
    now += 15 * 60_000 - 1000
    expect(await expiring.state()).toBe("completed")
    now += 1000
    expect(await expiring.state()).toBeUndefined()
    const other = await start()
    await other.ended()
    expect(await run(manager.delete("o", other.id))).toBe(true)
    expect(await other.state()).toBeUndefined()
  })

  test("is never deleted from under a running job", async () => {
    const { manager, start } = await newManager("generating")
    const job = await start()
    expect([await run(manager.delete("o", job.id)), manager.activeJobs]).toEqual([false, 1])
    await run(manager.cancelActive())
    expect((await job.ended()).reason).toBe("cancelled")
    expect(await run(manager.delete("o", job.id))).toBe(true)
  })

  test("is what the converter made of it", async () => {
    const converted = media({ data: new Uint8Array(7), mimeType: "video/mp4", format: "mp4" })
    const { start } = await newManager("completed", { prepare: () => Effect.succeed(converted) })
    const { artifact } = await (await start({ size: 100 })).ended()
    expect(artifact).toEqual({ bytes: 7, mimeType: "video/mp4", format: "mp4", fps: 16, frames: 33 })
  })

  test("from an earlier run is removed", async () => {
    const dir = tempDir()
    fs.mkdirSync(join(dir, "video-jobs", "old"), { recursive: true })
    await newManager("completed", { tempDir: dir })
    expect(fs.existsSync(join(dir, "video-jobs"))).toBe(false)
  })
})

describe("a runtime that does not stop", () => {
  /** A stop that fails until `works` is set. */
  const stubborn = () => {
    const stop = { works: false, calls: 0 }
    const effect = Effect.suspend(() => {
      stop.calls++
      return stop.works ? Effect.void : Effect.fail(videoError("still running"))
    })
    return { stop, effect }
  }

  test("leaves its job running, to be cancelled again", async () => {
    const { start } = await newManager("generating")
    const { stop, effect } = stubborn()
    const job = await start({ stop: effect })
    await waitFor("the job to run", async () => (await job.state()) !== "queued")
    expect((await job.cancel())?.error).toBeDefined()
    expect(await job.state()).not.toBe("cancelled")
    stop.works = true
    expect((await job.cancel())?.error).toBeUndefined()
    expect((await job.ended()).state).toBe("cancelled")
  })

  test("tells everyone who cancels at once, and is stopped once for them", async () => {
    const { start } = await newManager("generating")
    const { stop, effect } = stubborn()
    const [entered, release] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()]
    const held = Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(effect)
    )
    const job = await start({ stop: held })
    const first = job.cancel()
    await run(Deferred.await(entered))
    let answered = false
    const second = job.cancel().finally(() => (answered = true))
    await sleep(100)
    expect(answered).toBe(false)
    await run(Deferred.succeed(release, undefined))
    expect([(await first)?.error, (await second)?.error, stop.calls]).toEqual([
      ...[expect.anything(), expect.anything(), 1]
    ])
    expect(await job.state()).not.toBe("cancelled")
    stop.works = true
    await job.cancel()
    expect((await job.ended()).state).toBe("cancelled")
  })

  test("at a job's deadline is reported, with what its caller was doing", async () => {
    const reports: Array<string> = []
    const { manager, starting } = await newManager("generating", {
      onContainmentFailure: (_, source, error) =>
        Effect.gen(function* () {
          const { request } = yield* References.CurrentLogAnnotations
          reports.push(`${source}: ${error.message} (${String(request)})`)
        })
    })
    const { stop, effect } = stubborn()
    const { job, terminal } = await run(
      starting({ deadlineMs: 20, stop: effect }).pipe(Effect.annotateLogs({ request: "r1" }))
    )
    await waitFor("the report", () => reports.length > 0)
    expect(reports).toEqual(["deadline: still running (r1)"])
    stop.works = true
    await run(manager.cancel("o", job.id))
    expect((await run(terminal)).state).toBe("cancelled")
  })
})
