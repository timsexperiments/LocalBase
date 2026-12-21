// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime close_waits_test.go and close_cancels_test.go (the LLM half), gate_context_test.go
// (LLM), starting_evict_test.go TestInstallRefusesAnEndedSwitch, media_admission_test.go
// TestLLMClaimHoldsRequests, port_ownership_test.go TestPortDuringSetConfig and test_hooks_test.go.
import { expect, test } from "bun:test"
import { Deferred, Effect, Result } from "effect"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { isDecision, isEmbedding, primary } from "../../src/catalog/spec.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { footprint } from "../../src/memory/host.ts"
import { probeLlamaServer } from "../../src/runtime/capabilities.ts"
import { failure, type RuntimeFailure } from "../../src/runtime/errors.ts"
import { MEMORY_SETTLE_INTERVAL_MS, MEMORY_SETTLE_TIMEOUT_MS } from "../../src/runtime/events.ts"
import { Life } from "../../src/runtime/life.ts"
import { hookPeriod, type Hooks, hookSettleInterval, hookSettleLimit, type LLM } from "../../src/runtime/llm.ts"
import type { Gate } from "../../src/runtime/target.ts"
import * as Store from "../../src/store/store.ts"
import { capture } from "./logs.ts"
import { catalog, controller, MODEL_A, MODEL_B, newTestLLM, run, sleep, StepHost, tempDir, withEnv } from "./llmtest.ts"

const darwin = process.platform === "darwin"

test("TestTheHooksZeroValueIsProduction", async () => {
  const none: Hooks = {}
  expect([hookPeriod(none), hookSettleLimit(none), hookSettleInterval(none)]).toEqual([
    5000,
    MEMORY_SETTLE_TIMEOUT_MS,
    MEMORY_SETTLE_INTERVAL_MS
  ])
  const set: Hooks = { sample: () => Effect.succeed(42), samplePeriodMs: 1, settleMs: 2, settleStepMs: 3 }
  expect(await Effect.runPromise(set.sample!(1, Life.background()))).toBe(42)
  expect([hookPeriod(set), hookSettleLimit(set), hookSettleInterval(set)]).toEqual([1, 2, 3])
})

// In Go, port read the configuration without a lock. A JS thread cannot race; what is left is that
// the port follows the configuration it was given.
test("TestPortDuringSetConfig", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  for (const port of [1, 2, 1]) {
    m.setConfig({ ...m.config(), port })
    expect(m["port"]()).toBe(port)
  }
})

test("TestLLMClaimHoldsRequests", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  const l = await run(m.acquire(MODEL_A))
  expect(m.claimIdle()).toBe(false)
  l.release()
  expect(m.claimIdle()).toBe(true)
  const got = Effect.runPromise(Effect.result(m.acquire(MODEL_A)))
  await Effect.runPromise(m.stopClaimed())
  expect(await Promise.race([got.then(() => "ran"), sleep(200).then(() => "held")])).toBe("held")
  expect(m.running().modelId).toBe("")
  m.unclaim()
  const r = await got
  expect(Result.isSuccess(r)).toBe(true)
  if (Result.isSuccess(r)) r.success.release()
  expect(m.running().modelId).toBe(MODEL_A)
}, 30_000)

test("TestAStoppedLLMLaunchEndsTheGatesWork", async () => {
  const entered = Deferred.makeUnsafe<void>()
  // A question gets no target (as no gate); a launch holds until its life ends.
  const gate: Gate = (_, install) =>
    install
      ? Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.sleep(20_000)),
          Effect.andThen(Effect.fail<RuntimeFailure>(failure("the gate's work was never ended")))
        )
      : Effect.succeed({ target: undefined })
  const { m } = await newTestLLM(controller(new StepHost(50)), { gate })
  const ended = Effect.runPromise(Effect.result(m.acquire(MODEL_A)))
  await Effect.runPromise(Deferred.await(entered).pipe(Effect.timeout(10_000)))
  m.stopLoads()
  const r = await Promise.race([ended, sleep(5000).then(() => "timeout" as const)])
  expect(r).not.toBe("timeout")
  expect(r !== "timeout" && Result.isFailure(r)).toBe(true)
}, 30_000)

test("TestInstallRefusesAnEndedSwitch", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  ;(await run(m.acquire(MODEL_A))).release()
  const b = m["cur"]!
  m["cur"] = undefined
  const critical = failure("critical")
  const life = new Life()
  life.cancel(critical)
  const r = await run(Effect.result(m["install"](life, b)))
  expect(Result.isFailure(r) && r.failure).toBe(critical)
  expect(m.running().modelId).toBe("")
  await Effect.runPromise(Deferred.await(b.proc.done).pipe(Effect.timeout(5000)))
}, 30_000)

test("TestCloseDoesNotWaitOutAnLLMSettle", async () => {
  const host = new StepHost(50)
  const { m } = await newTestLLM(controller(host), { hooks: { settleMs: 5000, settleStepMs: 20 } })
  ;(await run(m.acquire(MODEL_A))).release()
  host.avail = 11 * GIB // passes with A's credit, never settles
  const switched = Effect.runPromise(Effect.result(m.acquire(MODEL_B)))
  await sleep(500) // A has stopped and the settle is under way
  const began = Date.now()
  await Effect.runPromise(m.close())
  expect(Date.now() - began).toBeLessThan(1500)
  const r = await Promise.race([switched, sleep(10_000).then(() => "timeout" as const)])
  expect(r !== "timeout" && Result.isFailure(r)).toBe(true)
  expect(m.running().modelId).toBe("")
}, 30_000)

/** A sample that waits for release; honorCancel ends it with the backend too. */
const holdSample = (honorCancel: boolean) => {
  const reached = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const hooks: Hooks = {
    sample: (_, sampling) => {
      Deferred.doneUnsafe(reached, Effect.void)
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

const startLLM = async (hooks: Hooks): Promise<LLM> => {
  const { m } = await newTestLLM(controller(new StepHost(50)), { hooks })
  ;(await run(m.acquire(MODEL_A))).release()
  return m
}

test.skipIf(!darwin)(
  "TestLLMCloseWaitsForMemorySample",
  async () => {
    const { hooks, reached, release } = holdSample(false)
    const m = await startLLM(hooks)
    await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout(5000)))
    let closed = false
    const closing = Effect.runPromise(m.close()).then(() => (closed = true))
    await sleep(300)
    expect(closed).toBe(false)
    Deferred.doneUnsafe(release, Effect.void)
    await closing
  },
  30_000
)

test.skipIf(!darwin)(
  "TestLLMClosePromptDuringMemorySample",
  async () => {
    const { hooks, reached } = holdSample(true)
    const m = await startLLM(hooks)
    await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout(5000)))
    const began = Date.now()
    await Effect.runPromise(m.close())
    expect(Date.now() - began).toBeLessThan(500)
  },
  30_000
)

// The real sampler stops when asked: it kills the tool it runs.
test.skipIf(!darwin)("TestFootprintHonorsCancel", async () => {
  const began = Date.now()
  const r = await run(footprint(process.pid).pipe(Effect.timeoutOption(1)))
  expect(r._tag).toBe("None")
  expect(Date.now() - began).toBeLessThan(500)
})

// What a runtime reports about itself that can't be stored is said at a level anyone sees.
test("TestCapabilitiesThatCannotBeStoredAreNotSilent", async () => {
  const st = await Effect.runPromise(Store.open(join(tempDir(), "local-base.db")))
  try {
    await Effect.runPromise(
      Effect.asVoid(
        st.sql.unsafe(
          "CREATE TRIGGER planted BEFORE INSERT ON model_runtime_capabilities BEGIN SELECT RAISE(ABORT, 'planted'); END"
        )
      )
    )
    const cat = await catalog()
    const spec = cat
      .all()
      .find((c) => c.kind === "llm" && (primary(c)?.sha256 ?? "") !== "" && !isEmbedding(c) && !isDecision(c))
    expect(spec).toBeDefined()
    const srv = http.createServer((_, res) => res.end(`{"build_info":"b","data":[]}`))
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()))
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
      const logs = capture()
      // The probe uses fetch, and Bun keeps a proxy an earlier test set (and removed) in
      // HTTP_PROXY: loopback goes direct, as it does for a gateway.
      const r = await withEnv({ NO_PROXY: "127.0.0.1,localhost" }, () =>
        Effect.runPromise(Effect.result(probeLlamaServer(st, url, spec!)).pipe(Effect.provide(logs.layer)))
      )
      expect(Result.isFailure(r)).toBe(true)
      expect(logs.events("store.runtime-capabilities-write-failed").length).toBe(1)
    } finally {
      await new Promise((r) => srv.close(r))
    }
  } finally {
    await Effect.runPromise(st.close)
  }
})
