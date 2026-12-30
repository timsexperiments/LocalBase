// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The lifecycle the chat and media runtimes share, over the fake backend.
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Result, Scope } from "effect"
import * as fs from "node:fs"
import * as http from "node:http"
import { join } from "node:path"
import { AdmissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import {
  BusyError,
  failure,
  isStartupFailed,
  ModelNotFoundError,
  NotLoadedError,
  QueueFullError,
  QueueTimeoutError,
  type RuntimeFailure,
  UnavailableError,
  UnloadingError
} from "../../src/runtime/errors.ts"
import type { Endpoint } from "../../src/runtime/access.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import { sweepBackends } from "../../src/runtime/survivors.ts"
import type { LoadDetails, Supervisor } from "../../src/runtime/supervisor.ts"
import type { Gate } from "../../src/runtime/target.ts"
import { noticeExitsLate } from "../effects.ts"
import { holdSample, KINDS, type RuntimeFixture } from "./lifecycletest.ts"
import { acquireLater, run, sleep, tempDir, use, waitFor, withEnv } from "./llmtest.ts"
import { checkRejected } from "./logs.ts"

const darwin = process.platform === "darwin"
const critical = failure("critical")
/** Admits either kind's second model while the first is credited, and refuses it once the first has stopped. */
const FITS_ONLY_WITH_CREDIT = 11.5 * GIB

const starting = (f: RuntimeFixture, id: string) =>
  waitFor("the backend process", () => f.runtime.loading(id) && f.processes.size > 0)

/** Whether something listens where the lease points. */
const answers = ({ baseUrl, headers }: Endpoint) =>
  fetch(`${baseUrl}/health`, { headers }).then(
    () => true,
    () => false
  )

const within = <A>(ms: number, promise: Promise<A>) =>
  Promise.race([
    promise,
    sleep(ms).then((): never => {
      throw new Error(`not done within ${ms} ms`)
    })
  ])

/** A step that says when it is reached and then waits to be let go. */
const heldStep = () => {
  const reached = Deferred.makeUnsafe<void>()
  const open = Deferred.makeUnsafe<void>()
  return {
    reached: () => within(10_000, Effect.runPromise(Deferred.await(reached))),
    open: () => Deferred.doneUnsafe(open, Exit.void),
    wait: Effect.suspend(() => {
      Deferred.doneUnsafe(reached, Exit.void)
      return Deferred.await(open)
    })
  }
}

/** The ways a runtime is told to give up a load, and what the waiting request is told. */
const ENDINGS = [
  {
    how: "stopLoads",
    end: (r: Supervisor<LoadDetails>) => Effect.sync(r.stopLoads),
    answer: new UnavailableError({ emergency: false })
  },
  { how: "close", end: (r: Supervisor<LoadDetails>) => r.close(), answer: new UnavailableError({ emergency: false }) },
  { how: "emergencyStop", end: (r: Supervisor<LoadDetails>) => r.emergencyStop(critical), answer: critical }
]

describe.each(KINDS.map((kind) => [kind.name, kind] as const))("%s runtime", (_, kind) => {
  test("a switch waits for the current request, and later requests wait behind it", async () => {
    const f = await kind.make()
    const held = await run(f.runtime.acquire(f.first))
    const order: Array<string> = []
    const later = [f.second, f.first].map(async (id) => {
      const lease = await run(f.runtime.acquire(id))
      order.push(id)
      expect(f.runningModel()).toBe(id)
      lease.release()
    })
    await sleep(200)
    expect(order).toEqual([])
    expect(f.runtime.activity()).toEqual({ inFlight: 1, queued: 2 })
    held.release()
    await Promise.all(later)
    expect(order).toEqual([f.second, f.first])
    expect(f.processes.size).toBe(1)
  }, 30_000)

  test("a model whose backend was chosen anew is started again with it", async () => {
    let chosen = "one"
    const f = await kind.make({ selectionKey: () => Effect.sync(() => chosen) })
    const pidOf = async () => {
      expect(await use(f.runtime, f.first)).toBeUndefined()
      return [...f.processes].map((p) => p.pid)
    }
    const before = await pidOf()
    expect(await pidOf()).toEqual(before)
    chosen = "another"
    expect(await pidOf()).not.toEqual(before)
  }, 30_000)

  test("a full queue refuses, and a request waiting too long gives up", async () => {
    const f = await kind.make({ queueCapacity: 1, queueTimeoutMs: 300 })
    const held = await run(f.runtime.acquire(f.first))
    const waiting = acquireLater(f.runtime, f.first)
    await sleep(50)
    expect(await use(f.runtime, f.first)).toBeInstanceOf(QueueFullError)
    expect(await waiting.released).toBeInstanceOf(QueueTimeoutError)
    held.release()
  }, 30_000)

  test("the queue deadline spares the request that starts a load, not the ones behind it", async () => {
    await withEnv({ GGML_FAKE_STARTUP_MS: "1500" }, async () => {
      const f = await kind.make({ queueTimeoutMs: 150 })
      const first = acquireLater(f.runtime, f.first)
      await starting(f, f.first)
      const ended: Array<string> = []
      const loaded = first.released.finally(() => ended.push("the load"))
      expect(await use(f.runtime, f.first)).toBeInstanceOf(QueueTimeoutError)
      expect(ended).toEqual([])
      expect(await loaded).toBeUndefined()
    })
  }, 30_000)

  test("a request cancelled in the queue leaves it", async () => {
    const f = await kind.make()
    const held = await run(f.runtime.acquire(f.first))
    const waiting = acquireLater(f.runtime, f.first)
    await waitFor("the queue", () => f.runtime.activity().queued === 1)
    await run(Fiber.interrupt(waiting.fiber))
    expect(f.runtime.activity()).toEqual({ inFlight: 1, queued: 0 })
    held.release()
    expect(f.runtime.activity()).toEqual({ inFlight: 0, queued: 0 })
  }, 30_000)

  test("a request cancelled during its load leaves at once, and the load goes on", async () => {
    await withEnv({ GGML_FAKE_STARTUP_MS: "1000" }, async () => {
      const f = await kind.make()
      const cancelled = acquireLater(f.runtime, f.first)
      await starting(f, f.first)
      await within(500, run(Fiber.interrupt(cancelled.fiber)))
      expect(f.runtime.loading(f.first)).toBe(true)
      await waitFor("the load", () => f.runningModel() === f.first)
      expect(f.runtime.activity()).toEqual({ inFlight: 0, queued: 0 })
    })
  }, 30_000)

  test.each(["exits by itself", "is killed"])(
    "a backend that %s while starting fails its request",
    async (how) => {
      const failing = join(tempDir(), "fail")
      const f = await kind.make({ queueTimeoutMs: 100 })
      if (how === "is killed") {
        await withEnv({ GGML_FAKE_STARTUP_MS: "30000" }, async () => {
          const request = acquireLater(f.runtime, f.first)
          await starting(f, f.first)
          for (const backend of f.processes) process.kill(backend.pid, "SIGKILL")
          expect(isStartupFailed(await within(5000, request.released))).toBe(true)
        })
      } else {
        fs.writeFileSync(failing, "x")
        await withEnv({ GGML_FAKE_STARTUP_MS: "300", GGML_FAKE_FAIL_FILE: failing }, async () => {
          expect(isStartupFailed(await use(f.runtime, f.first))).toBe(true)
        })
      }
      expect([f.processes.size, f.memory.reserved().size]).toEqual([0, 0])
      await use(f.runtime, f.first)
    },
    30_000
  )

  test("what runs after a switch to a model that does not start", async () => {
    const f = await kind.make()
    await use(f.runtime, f.first)
    const failing = join(tempDir(), "fail")
    fs.writeFileSync(failing, "x")
    // The failing model fails only once: the one it replaced may then start again.
    f.logs.onRecord = (r) => {
      if (r.ann["event"] === "backend.start-failed") fs.rmSync(failing, { force: true })
    }
    await withEnv({ GGML_FAKE_FAIL_FILE: failing }, async () => {
      expect(isStartupFailed(await use(f.runtime, f.second))).toBe(true)
    })
    expect(f.runningModel()).toBe(kind.afterFailedSwitch === "first" ? f.first : undefined)
  }, 30_000)

  test("every stop is logged once with its reason, and the next request starts the model again", async () => {
    const f = await kind.make()
    await use(f.runtime, f.first)
    await use(f.runtime, f.second)
    const pid = f.runtime.runningPid()
    process.kill(pid, "SIGKILL")
    await waitFor("the crash", () => f.stopsOf(f.second).length > 0)
    expect(f.runningModel()).toBeUndefined()
    await use(f.runtime, f.second)
    expect(f.runtime.runningPid()).not.toBe(pid)
    await f.run(f.runtime.emergencyStop(critical))
    await use(f.runtime, f.first)
    await f.run(f.runtime.close())
    const stops = f.logs.events("runtime.stopped", "runtime.evicted").map((e) => {
      expect(e.ann["runtime"]).toBe(kind.id)
      expect(Number(e.ann["memory_freed_bytes"])).toBeGreaterThan(0)
      expect(e.ann["pid"]).toBeDefined()
      return [e.ann["event"], e.ann["model_id"], e.ann["reason"]]
    })
    expect(stops).toEqual([
      ["runtime.stopped", f.first, "switch"],
      ["runtime.stopped", f.second, "crash"],
      ["runtime.evicted", f.second, "memory"],
      ["runtime.stopped", f.first, "shutdown"]
    ])
    expect(f.processes.size).toBe(0)
  }, 60_000)

  test("a backend whose call broke gets no request until its end is known", async () => {
    noticeExitsLate(300)
    const f = await kind.make()
    const lease = await run(f.runtime.acquire(f.first))
    const pid = f.runtime.runningPid()
    const next = f.run(f.runtime.acquire(f.first))
    process.kill(pid, "SIGKILL")
    lease.broken()
    lease.release()
    const later = await next
    expect(f.runtime.runningPid()).not.toBe(pid)
    expect(await answers(later)).toBe(true)
    later.release()
    expect(f.stopsOf(f.first)).toEqual(["crash"])
  }, 30_000)

  test("a backend known to have exited gets no request while its output is still read", async () => {
    const f = await kind.make()
    await use(f.runtime, f.first)
    const pid = f.runtime.runningPid()
    f.runtime.resident()!.proc.exited = true
    const next = f.run(f.runtime.acquire(f.first))
    await sleep(50)
    expect(f.runtime.activity()).toEqual({ inFlight: 0, queued: 1 })
    process.kill(pid, "SIGKILL")
    ;(await next).release()
    expect(f.runtime.runningPid()).not.toBe(pid)
  }, 30_000)

  test("a backend that outlives a broken call serves on", async () => {
    const f = await kind.make()
    const lease = await run(f.runtime.acquire(f.first))
    const pid = f.runtime.runningPid()
    lease.broken()
    lease.release()
    ;(await run(f.runtime.acquire(f.first))).release()
    expect([f.runtime.runningPid(), f.stopsOf(f.first)]).toEqual([pid, []])
  }, 30_000)

  test.each(["start", "switch"])(
    "a %s that cannot fit is refused and logged, and keeps what runs",
    async (what) => {
      const f = await kind.make()
      if (what === "switch") await use(f.runtime, f.first)
      f.host.avail = 2 * GIB
      expect(await use(f.runtime, what === "switch" ? f.second : f.first)).toBeInstanceOf(AdmissionError)
      expect(f.runningModel()).toBe(what === "switch" ? f.first : undefined)
      const [rejected, ...others] = f.logs.events("runtime.memory-admission-rejected")
      expect(others).toEqual([])
      expect([rejected!.ann["component"], rejected!.ann["runtime"]]).toEqual([kind.component, kind.id])
      const context = { stage: "switch-preflight", from_model: f.first, to_model: f.second }
      checkRejected(rejected!, String(rejected!.attrs["reason"]), what === "switch" ? context : {})
    },
    30_000
  )

  test("a switch whose memory never comes free is undone, and closing ends the reload", async () => {
    const f = await kind.make({ hooks: { settleMs: 300, settleStepMs: 20 } })
    await use(f.runtime, f.first)
    f.host.avail = FITS_ONLY_WITH_CREDIT
    expect(await use(f.runtime, f.second)).toBeInstanceOf(AdmissionError)
    const [rejected, undone] = f.logs.events("runtime.memory-admission-rejected", "model.switch-rolled-back")
    checkRejected(rejected!, "memory-pressure", { stage: "post-stop", from_model: f.first, to_model: f.second })
    expect(undone!.ann["component"]).toBe(kind.component)
    expect(undone!.attrs).toEqual({ from_model: f.first, to_model: f.second, reload: true })
    await f.run(f.runtime.close())
    f.logs.clear()
    await sleep(700)
    expect(f.logs.records).toEqual([])
  }, 30_000)

  // A starting model has not shown up in the host's free memory yet, so its demand must still count.
  test("a starting backend's memory counts until it is ready", async () => {
    await withEnv({ GGML_FAKE_STARTUP_MS: "1000" }, async () => {
      const f = await kind.make()
      const big = { unifiedBytes: 40 * GIB, hostBytes: 40 * GIB, acceleratorBytes: 0, confidence: "derived" }
      const reserve = () => run(Effect.result(f.memory.reserve("peer", big)))
      const load = acquireLater(f.runtime, f.first)
      await starting(f, f.first)
      const during = await reserve()
      expect(Result.isFailure(during) && during.failure).toBeInstanceOf(AdmissionError)
      expect(await load.released).toBeUndefined()
      expect(Result.isSuccess(await reserve())).toBe(true)
    })
  }, 30_000)

  test("a backend answers only the gateway, with a secret that is new at each launch and kept nowhere", async () => {
    const f = await kind.make()
    const visit = async () => {
      await use(f.runtime, f.first)
      const { baseUrl, headers, proc } = f.runtime.resident()!
      const status = async (base: string, given = {}) => (await fetch(`${base}/unknown`, { headers: given })).status
      expect(await status(baseUrl, headers)).toBe(404)
      expect(await status(new URL(baseUrl).origin)).toBe(401)
      const secret = /[0-9a-f]{64}/.exec(baseUrl + JSON.stringify(headers))![0]
      const records = join(f.root, "runtime", "backends")
      const saved = fs.readdirSync(records).map((name) => fs.readFileSync(join(records, name), "utf8"))
      expect(saved.length).toBe(1)
      expect(saved.join() + JSON.stringify(f.logs.records)).not.toContain(secret)
      if (kind.id === "llm") {
        const { stdout } = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(proc.pid)])
        expect(stdout.toString()).toContain("--port")
        expect(stdout.toString()).not.toContain(secret)
      }
      return secret
    }
    const first = await visit()
    await f.run(f.runtime.emergencyStop(critical))
    expect(await visit()).not.toBe(first)
  }, 30_000)

  test("an occupied port refuses the load", async () => {
    const f = await kind.make()
    await use(f.runtime, f.first)
    const port = Number(new URL(f.runtime.resident()!.baseUrl).port)
    await f.run(f.runtime.emergencyStop(critical))
    f.logs.clear()
    const other = http.createServer((_req, res) => res.end(`{"status":"ok"}`))
    await new Promise<void>((listening) => other.listen(port, "127.0.0.1", listening))
    try {
      expect((await use(f.runtime, f.first))?.message).toContain(String(port))
      expect(f.logs.events("runtime.ready")).toEqual([])
      expect(f.runningModel()).toBeUndefined()
    } finally {
      await new Promise((closed) => other.close(closed))
    }
  }, 30_000)

  describe.each(ENDINGS)("$how", ({ how, end, answer }) => {
    const expectEnded = async (f: RuntimeFixture) => {
      await waitFor("the backend to end", () => f.processes.size === 0 && f.memory.reserved().size === 0, 3000)
      expect(f.runningModel()).toBeUndefined()
      expect(f.runtime.snapshot().state).not.toBe("failed")
      if (how === "emergencyStop") await use(f.runtime, f.first)
      else expect(await use(f.runtime, f.first)).toBeInstanceOf(UnavailableError)
    }

    test("ends the gate's work", async () => {
      const gate = heldStep()
      const blocked: Gate = () => Effect.andThen(gate.wait, Effect.fail<RuntimeFailure>(new ModelNotFoundError()))
      const f = await kind.make({ gate: blocked })
      const request = acquireLater(f.runtime, f.first)
      await gate.reached()
      await within(2000, f.run(end(f.runtime)))
      expect(await within(2000, request.released)).toEqual(answer)
    }, 30_000)

    test("ends a backend that is starting", async () => {
      const f = await kind.make()
      await withEnv({ GGML_FAKE_STARTUP_MS: "60000" }, async () => {
        const request = acquireLater(f.runtime, f.first)
        await starting(f, f.first)
        await within(3000, f.run(end(f.runtime)))
        expect(await within(3000, request.released)).toEqual(answer)
      })
      await expectEnded(f)
    }, 30_000)

    test("stops a backend that has just become ready", async () => {
      const f = await kind.make()
      let ended: Promise<void> | undefined
      f.logs.onRecord = (r) => {
        if (r.ann["event"] === "runtime.ready") ended ??= f.run(end(f.runtime))
      }
      expect(await use(f.runtime, f.first)).toEqual(answer)
      await ended
      await waitFor("the stop", () => f.stopsOf(f.first).length > 0)
      expect(f.stopsOf(f.first)).toEqual([how === "close" ? "shutdown" : "memory"])
      await expectEnded(f)
    }, 30_000)

    test("does not wait out memory settling", async () => {
      const f = await kind.make({ hooks: { settleMs: 20_000, settleStepMs: 20 } })
      await use(f.runtime, f.first)
      f.host.avail = FITS_ONLY_WITH_CREDIT
      const request = acquireLater(f.runtime, f.second)
      await waitFor("the first model to stop", () => f.stopsOf(f.first).length > 0)
      await within(1500, f.run(end(f.runtime)))
      expect(await within(1500, request.released)).toEqual(answer)
      f.host.avail = 50 * GIB
      await expectEnded(f)
    }, 30_000)
  })

  test("a switch and an emergency stop end the same backend once", async () => {
    const f = await kind.make()
    await use(f.runtime, f.first)
    const sample = heldStep()
    f.host.gate = sample.wait
    const switching = acquireLater(f.runtime, f.second)
    await sample.reached()
    const evicted = f.run(f.runtime.emergencyStop(critical))
    sample.open()
    await evicted
    expect(await switching.released).toBe(critical)
    expect(f.stopsOf(f.first)).toEqual(["memory"])
  }, 30_000)

  test("closing refuses queued requests and stops a backend in use", async () => {
    const f = await kind.make()
    const held = await run(f.runtime.acquire(f.first))
    const queued = acquireLater(f.runtime, f.first)
    await waitFor("the queue", () => f.runtime.activity().queued === 1)
    await f.run(f.runtime.close())
    expect(await queued.released).toBeInstanceOf(UnavailableError)
    expect(f.processes.size).toBe(0)
    held.release()
  }, 30_000)

  test.each(["running", "starting"])(
    "closing the owning scope stops a %s backend",
    async (stage) => {
      const scope = Scope.makeUnsafe()
      const f = await kind.make({}, Layer.succeed(Scope.Scope, scope))
      await withEnv(stage === "starting" ? { GGML_FAKE_STARTUP_MS: "60000" } : {}, async () => {
        const request = acquireLater(f.runtime, f.first)
        if (stage === "starting") await starting(f, f.first)
        else await request.released
        expect(f.processes.size).toBe(1)
        await within(5000, f.run(Scope.close(scope, Exit.void)))
      })
      expect(f.runningModel()).toBeUndefined()
      expect(f.runtime.snapshot().state).toBe("stopping")
      expect(f.processes.size).toBe(0)
    },
    30_000
  )

  test("idle recovery claims only an idle runtime and holds its requests", async () => {
    const f = await kind.make()
    const held = await run(f.runtime.acquire(f.first))
    expect(f.runtime.claimIdle()).toBe(false)
    held.release()
    expect(f.runtime.claimIdle()).toBe(true)
    const waiting = acquireLater(f.runtime, f.first)
    await f.run(f.runtime.stopClaimed())
    await sleep(200)
    expect([f.runningModel(), f.runtime.activity().queued]).toEqual([undefined, 1])
    f.runtime.unclaim()
    expect(await waiting.released).toBeUndefined()
    expect(f.runningModel()).toBe(f.first)
  }, 30_000)

  test("an unload waits for the request in flight and refuses the rest", async () => {
    const f = await kind.make()
    const held = await run(f.runtime.acquire(f.first))
    const unload = (waitMs: number) => f.run(Effect.result(f.runtime.unload(f.first, waitMs)))
    expect(await unload(0)).toEqual(Result.fail(new BusyError({ modelId: f.first, inFlight: 1 })))
    const queued = acquireLater(f.runtime, f.first)
    await waitFor("the queue", () => f.runtime.activity().queued === 1)
    const unloading = unload(5000)
    expect(await queued.released).toBeInstanceOf(UnloadingError)
    expect(await use(f.runtime, f.first)).toBeInstanceOf(UnloadingError)
    held.release()
    expect(Result.getOrThrow(await unloading)).toBeGreaterThan(0)
    expect(f.stopsOf(f.first)).toEqual(["unload"])
    expect(await unload(0)).toEqual(Result.fail(new NotLoadedError()))
    await use(f.runtime, f.first)
  }, 30_000)

  test.each([
    ["unload", (f: RuntimeFixture) => Effect.asVoid(f.runtime.unload(f.first, 5000))],
    [
      "eviction",
      (f: RuntimeFixture) => {
        const recovery = new IdleRecovery(undefined)
        recovery.add(f.runtime)
        return Effect.asVoid(recovery.evictIdle())
      }
    ]
  ])(
    "an %s abandoned while the backend stops leaves the runtime usable",
    async (_how, stop) => {
      const f = await kind.make({ queueTimeoutMs: 2000 })
      await use(f.runtime, f.first)
      const stopping = Effect.runFork(stop(f))
      await run(Fiber.interrupt(stopping))
      await use(f.runtime, f.first)
      expect(f.runningModel()).toBe(f.first)
    },
    30_000
  )

  test("a switch that dies fails its request and leaves the queue working", async () => {
    let dies = true
    const gate: Gate = () => (dies ? Effect.die(new Error("the gate broke")) : Effect.fail(new ModelNotFoundError()))
    const f = await kind.make({ gate, queueTimeoutMs: 2000 })
    expect(await use(f.runtime, f.first)).toMatchObject({ message: "the gate broke" })
    dies = false
    expect(await use(f.runtime, f.first)).toBeInstanceOf(ModelNotFoundError)
  }, 30_000)

  test("a later gateway can find and stop the backend", async () => {
    const f = await kind.make()
    await use(f.runtime, f.first)
    expect(await f.run(sweepBackends(f.root))).toBe(1)
    await waitFor("the backend to end", () => f.processes.size === 0)
  }, 30_000)

  // Samples are macOS only.
  test.skipIf(!darwin)(
    "closing waits for a memory sample and records nothing after the stop",
    async () => {
      const { hooks, reached, release } = holdSample(false)
      const { runtime, observedPeaks } = await kind.makeSampled(hooks)
      await within(5000, run(Deferred.await(reached)))
      let closed = false
      const closing = run(runtime.close()).then(() => (closed = true))
      await sleep(300)
      expect(closed).toBe(false)
      Deferred.doneUnsafe(release, Exit.void)
      await closing
      expect(await run(observedPeaks())).toEqual([])
    },
    30_000
  )

  test.skipIf(!darwin)(
    "closing ends a memory sample that can be ended",
    async () => {
      const { hooks, reached } = holdSample(true)
      const { runtime } = await kind.makeSampled(hooks)
      await within(5000, run(Deferred.await(reached)))
      await within(500, run(runtime.close()))
    },
    30_000
  )
})
