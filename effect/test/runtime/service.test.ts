// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A media Service over the fake backend.
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Logger, Result, Scope } from "effect"
import * as fs from "node:fs"
import * as http from "node:http"
import { join } from "node:path"
import {
  isStartupFailed,
  ModelNotFoundError,
  failure,
  QueueTimeoutError,
  type RuntimeFailure,
  UnavailableError
} from "../../src/runtime/errors.ts"
import { Life } from "../../src/runtime/life.ts"
import { ProcessRegistry, type Process } from "../../src/runtime/process.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import type { Hooks } from "../../src/runtime/llm.ts"
import { sweepBackends } from "../../src/runtime/survivors.ts"
import type { Gate } from "../../src/runtime/target.ts"
import { primary } from "../../src/catalog/spec.ts"
import { GIB, observedMargin } from "../../src/memory/estimate.ts"
import { mediaShape } from "../../src/runtime/plan.ts"
import { capture } from "./logs.ts"
import { run, sleep, tempDir, withEnv, services } from "./llmtest.ts"
import { acquireLater, newTestService, tryAcquire } from "./servicetest.ts"

const waitFor = async (cond: () => boolean, ms = 5000) => {
  for (const deadline = Date.now() + ms; !cond(); await sleep(5)) {
    if (Date.now() > deadline) throw new Error("timed out")
  }
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("service switch serialize and recover", async () => {
  const { s, activated } = await newTestService()
  expect(await run(s.resolve(""))).toBe("a")
  const l = await run(s.acquire("a"))
  // One request at a time: a second acquire waits for the release.
  const second = acquireLater(s, "a")
  let gotAt = 0
  void second.result.then(() => (gotAt = Date.now()))
  await sleep(150)
  const released = Date.now()
  l.release()
  const r2 = await second.result
  expect(Result.isSuccess(r2)).toBe(true)
  expect(gotAt).toBeGreaterThanOrEqual(released)
  if (Result.isSuccess(r2)) r2.success.release()
  // Switching models replaces the backend and activates the new model.
  const lb = await run(s.acquire("b"))
  expect(s.running()).toBe("b")
  const pid = s.runningPid()
  lb.release()
  expect(activated.at(-1)).toBe("stt:b")
  // A crash clears the slot; the next request starts it again.
  process.kill(pid, "SIGKILL")
  await waitFor(() => s.running() === "")
  const again = await run(s.acquire("b"))
  expect(s.runningPid()).not.toBe(pid)
  again.release()
  const unknown = await run(Effect.result(s.resolve("nope")))
  expect(Result.isFailure(unknown) && unknown.failure instanceof ModelNotFoundError).toBe(true)
}, 30_000)

test("service close rejects queue", async () => {
  const { s } = await newTestService()
  const l = await run(s.acquire("a"))
  const queued = acquireLater(s, "a")
  await sleep(100)
  setTimeout(() => l.release(), 100)
  await run(s.close())
  const r = await queued.result
  expect(Result.isFailure(r) && r.failure instanceof UnavailableError).toBe(true)
}, 30_000)

// The request that started a load is in the load, not queueing.
test("a media load longer than the queue timeout answers the request that started it", async () => {
  await withEnv({ FAKE_STARTUP_MS: "900" }, async () => {
    const { s } = await newTestService(undefined, { queueTimeoutMs: 150 })
    const start = Date.now()
    const l = await run(s.acquire("a"))
    expect(Date.now() - start).toBeGreaterThanOrEqual(900)
    l.release()
  })
}, 30_000)

test("others waiting on a load still time out", async () => {
  await withEnv({ FAKE_STARTUP_MS: "1500" }, async () => {
    const { s } = await newTestService(undefined, { queueTimeoutMs: 150 })
    const first = acquireLater(s, "a")
    await waitFor(() => s.snapshot().state === "starting")
    const start = Date.now()
    const r = await tryAcquire(s, "a")
    expect(Result.isFailure(r) && r.failure instanceof QueueTimeoutError).toBe(true)
    expect(Date.now() - start).toBeLessThan(1000)
    expect(await first.released).toBeUndefined()
  })
}, 30_000)

test("a media load past its budget answers with the start error", async () => {
  await withEnv({ FAKE_STARTUP_MS: "30000" }, async () => {
    const { s } = await newTestService(undefined, { queueTimeoutMs: 100, startupMs: 700 })
    const start = Date.now()
    const r = await tryAcquire(s, "a")
    expect(Result.isFailure(r) && isStartupFailed(r.failure)).toBe(true)
    const took = Date.now() - start
    expect(took).toBeGreaterThanOrEqual(700)
    expect(took).toBeLessThan(15_000)
  })
}, 30_000)

test("a failed media start after the deadline is not a 429", async () => {
  const failing = join(tempDir(), "fail")
  fs.writeFileSync(failing, "x")
  await withEnv({ FAKE_STARTUP_MS: "500", FAKE_FAIL_FILE: failing }, async () => {
    const { s } = await newTestService(undefined, { queueTimeoutMs: 100 })
    const r = await tryAcquire(s, "a")
    expect(Result.isFailure(r) && isStartupFailed(r.failure)).toBe(true)
  })
}, 30_000)

test("a cancelled request leaves a load at once", async () => {
  await withEnv({ FAKE_STARTUP_MS: "2000" }, async () => {
    const { s } = await newTestService(undefined, { queueTimeoutMs: 100 })
    const start = Date.now()
    const r = await run(s.acquire("a").pipe(Effect.timeoutOption(400)))
    expect(r._tag).toBe("None")
    expect(Date.now() - start).toBeLessThan(1500)
  })
}, 30_000)

test("service claim holds requests", async () => {
  const { s } = await newTestService()
  const l = await run(s.acquire("a"))
  expect(s.claimIdle()).toBe(false)
  l.release()
  expect(s.claimIdle()).toBe(true)
  const waiting = acquireLater(s, "a")
  await run(s.stopClaimed())
  const early = await Promise.race([waiting.released.then(() => "ran"), sleep(200).then(() => "held")])
  expect(early).toBe("held")
  expect(s.running()).toBe("")
  s.unclaim()
  expect(await waiting.released).toBeUndefined()
  expect(s.running()).toBe("a")
}, 30_000)

test("service refuses occupied port", async () => {
  const { s } = await newTestService()
  const srv = http.createServer((_, res) => res.end(`{"status":"ok"}`))
  await new Promise<void>((r) => srv.listen(s.d.port, "127.0.0.1", () => r()))
  try {
    const r = await tryAcquire(s, "a")
    if (Result.isSuccess(r)) r.success.release()
    expect(Result.isFailure(r)).toBe(true)
    if (Result.isFailure(r)) expect(r.failure.message).toContain(String(s.d.port))
  } finally {
    await new Promise((r) => srv.close(r))
  }
}, 30_000)

test("emergency stop ends a starting service", async () => {
  const critical = failure("critical")
  await withEnv({ FAKE_STARTUP_MS: "1500" }, async () => {
    const { s } = await newTestService()
    const done = acquireLater(s, "a")
    await waitFor(() => s.snapshot().state === "starting")
    await sleep(200) // past the spawn, into the wait for health
    await run(s.emergencyStop(critical))
    expect(await done.released).toBe(critical)
    await sleep(2000) // past when the start would have finished
    expect(s.running()).toBe("")
  })
}, 30_000)

// A launch gives the gate a life that stopping the loads ends.
test("a stopped service launch ends the gate's work", async () => {
  const entered = Deferred.makeUnsafe<void>()
  // A question gets an unknown model at once; a launch holds until its life ends.
  const gate: Gate = (_, install) =>
    install
      ? Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.sleep(20_000)),
          Effect.andThen(Effect.fail<RuntimeFailure>(failure("the gate's work was never ended")))
        )
      : Effect.fail(new ModelNotFoundError())
  const { s } = await newTestService(undefined, { gate })
  const ended = acquireLater(s, "a")
  await Effect.runPromise(Deferred.await(entered).pipe(Effect.timeout(10_000)))
  s.stopLoads()
  const err = await Promise.race([ended.released, sleep(5000).then(() => "timeout")])
  expect(err).not.toBe("timeout")
  expect(err).toBeInstanceOf(UnavailableError)
}, 30_000)

// Only a launch may have the gate install.
test("only a launch asks the gate to install (media)", async () => {
  const calls: Array<boolean> = []
  const f = await newTestService()
  const inner = f.s.d.gate!
  f.s.d.gate = (id, install) => {
    calls.push(install)
    return inner(id, install)
  }
  const take = () => calls.splice(0)
  await run(Effect.result(f.s.resolve("not-configured")))
  expect(take()).toEqual([false])
  await run(Effect.result(f.s.previewAdmission("a", false)))
  expect(take()).toEqual([false])
  const l = await run(f.s.acquire("b"))
  l.release()
  expect(take()).toContain(true)
  await run(f.s.reloadRestored(Life.background(), "a"))
  expect(take()).toContain(true)
}, 30_000)

test("service binary download honors the switch", async () => {
  const { s } = await newTestService(undefined, { binaries: {}, runtimesDir: tempDir() })
  const life = new Life()
  const ended = failure("ended")
  life.cancel(ended)
  const t = (await run(s.d.gate!("a", false))).target!
  const r = await run(Effect.result(s.binary(life, "crispasr", t)))
  expect(Result.isFailure(r) && r.failure).toBe(ended)
})

test("service and LLM record their backends (stt)", async () => {
  const root = tempDir()
  const { s } = await newTestService(undefined, { rootDir: root })
  const l = await run(s.acquire("a"))
  l.release()
  const pid = s.runningPid()
  // The successor's view: this process is a survivor the sweep may stop.
  expect(await run(sweepBackends(root))).toBe(1)
  await waitFor(() => !pidAlive(pid), 3000)
}, 30_000)

test("unload drains and stops the service's model", async () => {
  const { s } = await newTestService()
  const l = await run(s.acquire("a"))
  const busy = await run(Effect.result(s.unload("a", 0)))
  expect(Result.isFailure(busy) && busy.failure._tag).toBe("BusyError")
  const unloading = Effect.runPromise(s.unload("a", 5000))
  await sleep(50)
  l.release()
  expect(await unloading).toBeGreaterThan(0)
  expect(s.running()).toBe("")
  const again = await run(Effect.result(s.unload("a", 0)))
  expect(Result.isFailure(again) && again.failure._tag).toBe("NotLoadedError")
}, 30_000)

// Samples are macOS only.
const darwin = process.platform === "darwin"

/** startService: the fake served under a catalog stt model's id, so its memory is sampled. */
const startService = async (hooks: Hooks, logs?: ReturnType<typeof capture>) => {
  const f = await newTestService(undefined, { hooks }, logs?.layer)
  const cat = f.s.d.catalog
  const spec = cat.all().find((c) => c.kind === "stt" && (primary(c)?.sha256 ?? "") !== "")
  if (spec === undefined) throw new Error("no catalog speech model with a checksum")
  const gate = f.s.d.gate!
  f.s.d.gate = (_, install) =>
    Effect.map(gate("a", install), (a) => ({ ...a, target: a.target && { ...a.target, modelId: spec.modelId } }))
  const l = await run(f.s.acquire(spec.modelId))
  l.release()
  return { ...f, spec }
}

/** A sample that waits for release; honorCancel ends it with the backend too. */
const holdSample = (honorCancel: boolean) => {
  const reached = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  let first = true
  const hooks: Hooks = {
    sample: (_, sampling) => {
      if (first) {
        first = false
        Deferred.doneUnsafe(reached, Effect.void)
      }
      const wait = honorCancel
        ? Effect.raceFirst(
            Deferred.await(release).pipe(Effect.as(true)),
            Deferred.await(sampling.ended).pipe(Effect.as(false))
          )
        : Deferred.await(release).pipe(Effect.as(true))
      return Effect.map(wait, (ok) => (ok ? GIB : undefined))
    }
  }
  return { hooks, reached, release }
}

test.skipIf(!darwin)(
  "service close waits for memory sample",
  async () => {
    const { hooks, reached, release } = holdSample(false)
    const { s, store, spec } = await startService(hooks)
    await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout(5000)))
    let closed = false
    const closing = Effect.runPromise(s.close()).then(() => (closed = true))
    await sleep(300)
    expect(closed).toBe(false)
    Deferred.doneUnsafe(release, Effect.void)
    await closing
    // The sample came back after the stop: nothing is written.
    const rows = await Effect.runPromise(store.observedPeaks(spec.modelId, primary(spec)!.sha256))
    expect(rows).toEqual([])
  },
  30_000
)

test.skipIf(!darwin)(
  "service close prompt during memory sample",
  async () => {
    const { hooks, reached } = holdSample(true)
    const { s } = await startService(hooks)
    await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout(5000)))
    const began = Date.now()
    await Effect.runPromise(s.close())
    expect(Date.now() - began).toBeLessThan(500)
  },
  30_000
)

test.skipIf(!darwin)(
  "a peak that cannot be written comes round again",
  async () => {
    let bytes = GIB
    const logs = capture()
    const { store, spec } = await startService({ sample: () => Effect.sync(() => bytes), samplePeriodMs: 20 }, logs)
    const sha = primary(spec)!.sha256
    const highest = async () =>
      Math.max(0, ...(await Effect.runPromise(store.observedPeaks(spec.modelId, sha))).map((r) => r.peakBytes))
    const until = async (what: string, done: () => Promise<boolean> | boolean) => {
      for (const deadline = Date.now() + 10_000; !(await done()); await sleep(10)) {
        if (Date.now() > deadline) throw new Error(what)
      }
    }
    await until("the first peak", async () => (await highest()) === GIB)
    const exec = (q: string) => Effect.runPromise(Effect.asVoid(store.sql.unsafe(q)))
    for (const op of ["INSERT", "UPDATE"]) {
      await exec(
        `CREATE TRIGGER planted_${op} BEFORE ${op} ON model_observed_memory BEGIN SELECT RAISE(ABORT, 'planted'); END`
      )
    }
    bytes = 2 * GIB
    await until("no word of the failed write", () => logs.events("store.observed-peak-write-failed").length > 0)
    for (const op of ["INSERT", "UPDATE"]) await exec(`DROP TRIGGER planted_${op}`)
    await until("the peak never got written", async () => (await highest()) === 2 * GIB)
  },
  30_000
)

// A peak is kept under the backend that ran it, which is what admission looks for.
test.skipIf(!darwin)(
  "a media peak is recorded for its backend",
  async () => {
    const { s, store, spec } = await startService({ sample: () => Effect.succeed(7 * GIB) })
    const target = (await run(s.d.gate!(spec.modelId, false))).target!
    const sha = primary(spec)!.sha256
    for (const deadline = Date.now() + 5000; ; await sleep(10)) {
      const peaks = await Effect.runPromise(store.observedPeaks(spec.modelId, sha))
      if (peaks.length > 0) {
        expect([peaks[0]!.launchShape, peaks[0]!.peakBytes]).toEqual([mediaShape(target.backend.id), 7 * GIB])
        break
      }
      if (Date.now() > deadline) throw new Error("no peak was recorded")
    }
    const got = (await Effect.runPromise(s.demand(target))).unifiedBytes
    expect(got).toBeGreaterThanOrEqual(7 * GIB + observedMargin(7 * GIB))
  },
  30_000
)

test("an eviction interrupted while the backend stops still lets the next request run", async () => {
  const { s } = await newTestService(undefined, { queueTimeoutMs: 2000 })
  const first = await run(s.acquire("a"))
  first.release()
  const recovery = new IdleRecovery(undefined)
  recovery.add(s)
  const eviction = Effect.runFork(recovery.evictIdle())
  await run(Fiber.interrupt(eviction))
  const next = await run(s.acquire("a"))
  next.release()
}, 30_000)

test.each([
  ["a running backend", false],
  ["a backend still starting", true]
])(
  "closing the owning scope stops %s",
  async (_, whileStarting) => {
    const scope = Scope.makeUnsafe()
    const running = new Set<Process>()
    const { s } = await newTestService(
      undefined,
      {},
      Layer.mergeAll(Layer.succeed(Scope.Scope, scope), Logger.layer([]))
    )
    const acquired = Effect.runFork(
      s.acquire("a").pipe(Effect.provideService(ProcessRegistry, running), Effect.provide(services))
    )
    if (whileStarting) await waitFor(() => s.snapshot().state === "starting")
    else (await run(Fiber.join(acquired))).release()
    await run(Scope.close(scope, Exit.void))
    expect(s.running()).toBe("")
    expect(s.snapshot().state).toBe("stopping")
    expect(running.size).toBe(0)
  },
  30_000
)

test("a switch that dies fails its request and leaves the queue working", async () => {
  let dies = true
  const gate: Gate = () => (dies ? Effect.die(new Error("the gate broke")) : Effect.fail(new ModelNotFoundError()))
  const { s } = await newTestService(undefined, { gate, queueTimeoutMs: 2000 })
  expect(await run(Effect.flip(s.acquire("a")))).toMatchObject({ message: "the gate broke" })
  dies = false
  expect(await run(Effect.flip(s.acquire("a")))).toBeInstanceOf(ModelNotFoundError)
})
