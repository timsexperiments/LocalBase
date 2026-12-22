// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The LLM manager against the fake backend.
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Result } from "effect"
import * as net from "node:net"
import { AdmissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import {
  BusyError,
  failure,
  isStartupFailed,
  NotLoadedError,
  QueueFullError,
  QueueTimeoutError,
  type RuntimeFailure,
  UnavailableError
} from "../../src/runtime/errors.ts"
import { Life } from "../../src/runtime/life.ts"
import type { Lease, LLM } from "../../src/runtime/llm.ts"
import { capture } from "./logs.ts"
import { chat, controller, MODEL_A, MODEL_B, newTestLLM, run, services, sleep, StepHost, withEnv } from "./llmtest.ts"

const acquire = (m: LLM, id: string) => run(m.acquire(id))
const tryAcquire = (m: LLM, id: string) => run(Effect.result(m.acquire(id)))

/** Starts an acquire in the background; the promise resolves with its result. */
const acquireLater = (m: LLM, id: string) => {
  const fiber = Effect.runFork(Effect.result(m.acquire(id)).pipe(Effect.provide(services)))
  return {
    fiber,
    result: Effect.runPromise(Fiber.await(fiber)).then((e) =>
      Exit.isSuccess(e) ? e.value : Result.fail(failure("interrupted"))
    ),
    /** Acquire, release at once, answer the error (or undefined). */
    released: Effect.runPromise(Fiber.await(fiber)).then((e) => {
      if (!Exit.isSuccess(e)) return failure("interrupted")
      const r = e.value
      if (Result.isSuccess(r)) {
        r.success.release()
        return undefined
      }
      return r.failure
    })
  }
}

const newLLM = async (availGiB = 50, deps = {}, logs?: ReturnType<typeof capture>) => {
  const host = new StepHost(availGiB)
  const f = await newTestLLM(controller(host), deps, logs?.layer)
  return { ...f, host }
}

const waitFor = async (cond: () => boolean, ms = 5000) => {
  for (const deadline = Date.now() + ms; !cond(); await sleep(5)) {
    if (Date.now() > deadline) throw new Error("timed out")
  }
}

test("cold start and switch", async () => {
  const { m } = await newLLM()
  const l = await acquire(m, MODEL_A)
  expect(await chat(l.baseUrl)).toContain("Qwen_Qwen3.5-9B")
  // A request for B waits for A's lease (one slot) to drain, then switches.
  const b = acquireLater(m, MODEL_B)
  const early = await Promise.race([b.result.then(() => "switched"), sleep(200).then(() => "waiting")])
  expect(early).toBe("waiting")
  l.release()
  const lb = await b.result
  expect(m.running().modelId).toBe(MODEL_B)
  if (Result.isSuccess(lb)) lb.success.release()
}, 30_000)

test("FIFO across switch", async () => {
  const { m } = await newLLM()
  const l = await acquire(m, MODEL_A)
  const order: Array<string> = []
  const runs = [MODEL_B, MODEL_A].map(async (id, i) => {
    await sleep(i * 50)
    const lease = await acquire(m, id)
    order.push(id)
    lease.release()
  })
  await sleep(150)
  l.release()
  await Promise.all(runs)
  // The later request for the current model must not bypass the switch.
  expect(order).toEqual([MODEL_B, MODEL_A])
}, 30_000)

test("queue full and timeout", async () => {
  const { m } = await newLLM()
  m.d.queueTimeoutMs = 300
  const l = await acquire(m, MODEL_A)
  try {
    const r = await tryAcquire(m, MODEL_A)
    expect(Result.isFailure(r) && r.failure).toBeInstanceOf(QueueTimeoutError)
    m.d.queueCapacity = 1
    const queued = acquireLater(m, MODEL_A)
    await sleep(50)
    const full = await tryAcquire(m, MODEL_A)
    expect(Result.isFailure(full) && full.failure).toBeInstanceOf(QueueFullError)
    await queued.result
  } finally {
    l.release()
  }
}, 30_000)

test("switch failure restores previous", async () => {
  await withEnv({ FAKE_FAIL_MODEL: "Qwen3.5-4B" }, async () => {
    const { m } = await newLLM()
    ;(await acquire(m, MODEL_A)).release()
    const r = await tryAcquire(m, MODEL_B)
    expect(Result.isFailure(r) && isStartupFailed(r.failure)).toBe(true)
    expect(m.running().modelId).toBe(MODEL_A)
  })
}, 30_000)

test("preflight rejection keeps current", async () => {
  const { m, host } = await newLLM()
  ;(await acquire(m, MODEL_A)).release()
  host.avail = 4 * GIB // 4 + A credit (~8.7) - B (~5.5) is below the 9.6 GiB reserve
  const r = await tryAcquire(m, MODEL_B)
  expect(Result.isFailure(r) && r.failure).toBeInstanceOf(AdmissionError)
  expect(m.running().modelId).toBe(MODEL_A)
}, 30_000)

test("crashed backend restarts on next request", async () => {
  const { m } = await newLLM()
  ;(await acquire(m, MODEL_A)).release()
  process.kill(m.runningPid(), "SIGKILL")
  await waitFor(() => m.running().modelId === "", 3000)
  ;(await acquire(m, MODEL_A)).release()
}, 30_000)

test("LLM refuses occupied port", async () => {
  const logs = capture()
  const { m } = await newLLM(50, {}, logs)
  const port = m.config().port
  const srv = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response(`{"status":"ok"}`) })
  try {
    const r = await tryAcquire(m, MODEL_A)
    expect(Result.isFailure(r)).toBe(true)
    if (Result.isSuccess(r)) r.success.release()
    if (Result.isFailure(r)) expect(r.failure.message).toContain(String(port))
    expect(logs.events("runtime.ready")).toEqual([])
    expect(m.running().modelId).toBe("")
  } finally {
    srv.stop(true)
  }
}, 30_000)

// A starting model has not shown up in the host's free memory yet, so its demand must still count.
test("starting backend still counts as pending", async () => {
  await withEnv({ FAKE_STARTUP_MS: "1500" }, async () => {
    const { m } = await newLLM()
    const done = acquireLater(m, MODEL_A)
    await waitFor(() => m.loading(MODEL_A), 3000)
    await sleep(300) // the process spawned, inside its 1.5 s startup
    const big = { unifiedBytes: 36 * GIB, hostBytes: 36 * GIB, acceleratorBytes: 0, confidence: "derived" }
    const first = await Effect.runPromise(Effect.result(m.d.memory.reserve("peer", big)))
    if (Result.isSuccess(first)) first.success.release()
    expect(Result.isFailure(first) && first.failure).toBeInstanceOf(AdmissionError)
    expect(await done.released).toBeUndefined()
    // Ready, and a fresh sample: the same request now judges the sample alone.
    const again = await Effect.runPromise(Effect.result(m.d.memory.reserve("peer", big)))
    expect(Result.isSuccess(again)).toBe(true)
    if (Result.isSuccess(again)) again.success.release()
  })
}, 30_000)

const stopsOf = (logs: ReturnType<typeof capture>, model: string) =>
  logs
    .events("runtime.stopped", "runtime.evicted")
    .filter((r) => r.ann["model_id"] === model)
    .map((r) => String(r.ann["reason"]))
    .join(",")

const critical = (): RuntimeFailure => failure("critical")

test("switch and emergency stop same backend", async () => {
  const logs = capture()
  const { m, host } = await newLLM(50, {}, logs)
  const inLogs = <A, E>(e: Effect.Effect<A, E, never>) => Effect.runPromise(e.pipe(Effect.provide(logs.layer)))
  ;(await run(m.acquire(MODEL_A).pipe(Effect.provide(logs.layer)))).release()
  const reached = Deferred.makeUnsafe<void>()
  const open = Deferred.makeUnsafe<void>()
  let armed = true
  host.gate = Effect.suspend(() => {
    if (!armed) return Effect.void
    armed = false
    Deferred.doneUnsafe(reached, Exit.void)
    return Deferred.await(open)
  })
  const switched = Effect.runPromise(
    Effect.result(m.acquire(MODEL_B)).pipe(Effect.provide(logs.layer), Effect.provide(services))
  )
  await inLogs(Deferred.await(reached).pipe(Effect.timeout(5000)))
  // The switch holds the backend for model A. The eviction takes it too.
  const evicted = inLogs(m.emergencyStop(critical()))
  await sleep(50)
  Deferred.doneUnsafe(open, Exit.void)
  await evicted
  const r = await switched
  if (Result.isSuccess(r)) r.success.release()
  else expect(r.failure.message).toBe("critical")
  expect(stopsOf(logs, MODEL_A)).toBe("memory")
}, 30_000)

test("stop after crash reports once", async () => {
  const logs = capture()
  const { m } = await newLLM(50, {}, logs)
  ;(await run(m.acquire(MODEL_A).pipe(Effect.provide(logs.layer)))).release()
  process.kill(m.runningPid(), "SIGKILL")
  await waitFor(() => stopsOf(logs, MODEL_A) !== "", 5000)
  expect(stopsOf(logs, MODEL_A)).toBe("crash")
}, 30_000)

test("emergency stop ends a starting LLM", async () => {
  const { m } = await newLLM()
  await withEnv({ FAKE_STARTUP_MS: "1500" }, async () => {
    const done = acquireLater(m, MODEL_A)
    await waitFor(() => m.loading(MODEL_A))
    await sleep(200)
    await Effect.runPromise(m.emergencyStop(critical()))
    const err = await done.released
    expect(err?.message).toBe("critical")
  })
  await sleep(2000) // past when the start would have finished
  expect(m.running().modelId).toBe("")
  expect(m.snapshot().state).not.toBe("failed")
  // The eviction leaves nothing stuck: the next request starts it.
  expect(await acquireLater(m, MODEL_A).released).toBeUndefined()
}, 30_000)

test("close cancels a start", async () => {
  const { m } = await newLLM()
  await withEnv({ FAKE_STARTUP_MS: "60000" }, async () => {
    const done = acquireLater(m, MODEL_A)
    await waitFor(() => m.loading(MODEL_A))
    await sleep(200)
    const began = Date.now()
    await Effect.runPromise(m.close())
    expect(Date.now() - began).toBeLessThan(3000)
    expect(await done.released).toBeInstanceOf(UnavailableError)
  })
}, 30_000)

test("close cancels an install", async () => {
  const installing = Deferred.makeUnsafe<void>()
  const { m, models } = await newLLM(50, {
    install: () =>
      Effect.sync(() => Deferred.doneUnsafe(installing, Exit.void)).pipe(
        Effect.andThen(Effect.sleep(30_000)),
        Effect.andThen(Effect.fail(failure("the install was never cancelled")))
      )
  })
  const fs = await import("node:fs")
  const spec = m.d.catalog.byId(MODEL_A)!
  fs.rmSync(`${models}/${spec.artifacts[0]!.filename}`)
  const done = acquireLater(m, MODEL_A)
  await Effect.runPromise(Deferred.await(installing).pipe(Effect.timeout(5000)))
  const began = Date.now()
  await Effect.runPromise(m.close())
  expect(Date.now() - began).toBeLessThan(2000)
  await done.result
}, 30_000)

test("unload drains and stops the model; a second unload finds nothing loaded", async () => {
  const { m } = await newLLM()
  const l = await acquire(m, MODEL_A)
  const busy = await run(Effect.result(m.unload(MODEL_A, 0)))
  expect(Result.isFailure(busy) && busy.failure).toBeInstanceOf(BusyError)
  const unloading = run(m.unload(MODEL_A, 5000))
  await sleep(50)
  l.release()
  expect(await unloading).toBeGreaterThan(0)
  expect(m.running().modelId).toBe("")
  const again = await run(Effect.result(m.unload(MODEL_A, 0)))
  expect(Result.isFailure(again) && again.failure).toBeInstanceOf(NotLoadedError)
}, 30_000)

test("a cancelled request leaves the queue and gives back nothing it was not granted", async () => {
  const { m } = await newLLM()
  const l: Lease = await acquire(m, MODEL_A)
  const waiting = acquireLater(m, MODEL_A)
  await sleep(50)
  expect(m.activity()).toEqual({ inFlight: 1, queued: 1 })
  await Effect.runPromise(Fiber.interrupt(waiting.fiber))
  expect(m.activity()).toEqual({ inFlight: 1, queued: 0 })
  l.release()
  expect(m.activity()).toEqual({ inFlight: 0, queued: 0 })
}, 30_000)

test("Life.bound ends work with the cause", async () => {
  const life = new Life()
  setTimeout(() => life.cancel(critical()), 20)
  const r = await Effect.runPromise(Effect.result(life.bound(Effect.never)))
  expect(Result.isFailure(r) && r.failure.message).toBe("critical")
})

void net

test("an unload abandoned while the backend stops leaves the runtime usable", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  ;(await run(m.acquire(MODEL_A))).release()
  const unloading = Effect.runFork(m.unload(MODEL_A, 5000))
  await Effect.runPromise(Fiber.interrupt(unloading))
  ;(await run(m.acquire(MODEL_A))).release()
  expect(m.running().modelId).toBe(MODEL_A)
}, 30_000)
