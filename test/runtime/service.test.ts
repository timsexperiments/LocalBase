// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What only a media runtime does; the lifecycle it shares with chat is in lifecycle.test.ts.
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { primary } from "../../src/catalog/spec.ts"
import { GIB, observedMargin } from "../../src/memory/estimate.ts"
import { failure, isStartupFailed, ModelNotFoundError } from "../../src/runtime/errors.ts"
import { Life } from "../../src/runtime/life.ts"
import { mediaShape } from "../../src/runtime/plan.ts"
import { mediaBinary } from "../../src/runtime/service.ts"
import { startSampledService } from "./lifecycletest.ts"
import { run, StepHost, tempDir, tryAcquire, waitFor, withEnv } from "./llmtest.ts"
import { capture } from "./logs.ts"
import { newLoggedService, newTestService } from "./servicetest.ts"

test("the model a request switches to becomes the active one", async () => {
  const { s } = await newLoggedService(new StepHost(50), {})
  expect(await run(s.resolve(""))).toBe("a")
  ;(await run(s.acquire("b"))).release()
  expect(await run(s.resolve(""))).toBe("b")
  expect(await run(Effect.flip(s.resolve("nope")))).toBeInstanceOf(ModelNotFoundError)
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

test("only a launch asks the gate to install", async () => {
  const calls: Array<boolean> = []
  const { s } = await newTestService()
  const inner = s.d.gate!
  s.d.gate = (id, install) => {
    calls.push(install)
    return inner(id, install)
  }
  await run(Effect.result(s.resolve("not-configured")))
  await run(Effect.result(s.previewAdmission("a", false)))
  expect(calls.splice(0)).toEqual([false, false])
  ;(await run(s.acquire("b"))).release()
  expect(calls).toEqual([true])
}, 30_000)

test("an ended switch downloads no backend", async () => {
  const { s } = await newTestService(undefined, { binaries: {}, runtimesDir: tempDir() })
  const life = new Life()
  const ended = failure("ended")
  life.cancel(ended)
  const { target } = await run(s.d.gate!("a", false))
  expect(await run(Effect.flip(mediaBinary(s.d, life, "crispasr", target!)))).toBe(ended)
})

// Samples are macOS only.
const darwin = process.platform === "darwin"

test.skipIf(!darwin)(
  "a peak that cannot be written comes round again",
  async () => {
    let bytes = GIB
    const logs = capture()
    const { store, spec } = await startSampledService(
      { sample: () => Effect.sync(() => bytes), samplePeriodMs: 20 },
      logs
    )
    const sha = primary(spec)!.sha256
    const highest = async () =>
      Math.max(0, ...(await Effect.runPromise(store.observedPeaks(spec.modelId, sha))).map((r) => r.peakBytes))
    await waitFor("the first peak", async () => (await highest()) === GIB)
    const exec = (q: string) => Effect.runPromise(Effect.asVoid(store.sql.unsafe(q)))
    for (const op of ["INSERT", "UPDATE"]) {
      await exec(
        `CREATE TRIGGER planted_${op} BEFORE ${op} ON model_observed_memory BEGIN SELECT RAISE(ABORT, 'planted'); END`
      )
    }
    bytes = 2 * GIB
    await waitFor("word of the failed write", () => logs.events("store.observed-peak-write-failed").length > 0)
    for (const op of ["INSERT", "UPDATE"]) await exec(`DROP TRIGGER planted_${op}`)
    await waitFor("the peak to be written", async () => (await highest()) === 2 * GIB)
  },
  30_000
)

// A peak is kept under the backend that ran it, which is what admission looks for.
test.skipIf(!darwin)(
  "a media peak is recorded for its backend",
  async () => {
    const { s, store, spec } = await startSampledService({ sample: () => Effect.succeed(7 * GIB) })
    const target = (await run(s.d.gate!(spec.modelId, false))).target!
    const sha = primary(spec)!.sha256
    const peaks = () => run(store.observedPeaks(spec.modelId, sha))
    await waitFor("a peak", async () => (await peaks()).length > 0)
    const [peak] = await peaks()
    expect([peak!.launchShape, peak!.peakBytes]).toEqual([mediaShape(target.backend.id), 7 * GIB])
    const got = (await Effect.runPromise(s.demand(target))).unifiedBytes
    expect(got).toBeGreaterThanOrEqual(7 * GIB + observedMargin(7 * GIB))
  },
  30_000
)
