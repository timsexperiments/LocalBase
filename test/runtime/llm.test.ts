// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What only the chat runtime does; the lifecycle it shares with media is in lifecycle.test.ts.
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Result } from "effect"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { isDecision, isEmbedding, primary } from "../../src/catalog/spec.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { footprint } from "../../src/memory/host.ts"
import { AUTO } from "../../src/placement/placement.ts"
import { probeLlamaServer } from "../../src/runtime/capabilities.ts"
import { failure } from "../../src/runtime/errors.ts"
import type { Gate } from "../../src/runtime/target.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import {
  acquireLater,
  catalog,
  controller,
  MODEL_A,
  newTestLLM,
  run,
  StepHost,
  tempDir,
  tryAcquire,
  withEnv
} from "./llmtest.ts"
import { capture } from "./logs.ts"

test("health names the active model until one runs, and says when a start failed or chat is off", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  const health = () => [m.snapshot().state, m.snapshot().modelId, m.snapshot().slots]
  expect(health()).toEqual(["idle", MODEL_A, 0])
  await withEnv({ FAKE_FAIL_MODEL: "Qwen3.5-9B" }, () => tryAcquire(m, MODEL_A))
  expect(health()).toEqual(["failed", MODEL_A, 0])
  ;(await run(m.acquire(MODEL_A))).release()
  expect(health()).toEqual(["running", MODEL_A, 1])
  m.setConfig(emptyConfig())
  expect(m.snapshot().state).toBe("disabled")
}, 30_000)

test("close cancels an install", async () => {
  const installing = Deferred.makeUnsafe<void>()
  const { m, models } = await newTestLLM(controller(new StepHost(50)), {
    install: () =>
      Effect.sync(() => Deferred.doneUnsafe(installing, Exit.void)).pipe(
        Effect.andThen(Effect.sleep(30_000)),
        Effect.andThen(Effect.fail(failure("the install was never cancelled")))
      )
  })
  const spec = m.d.catalog.byId(MODEL_A)!
  fs.rmSync(`${models}/${spec.artifacts[0]!.filename}`)
  const done = acquireLater(m, MODEL_A)
  await Effect.runPromise(Deferred.await(installing).pipe(Effect.timeout(5000)))
  const began = Date.now()
  await Effect.runPromise(m.close())
  expect(Date.now() - began).toBeLessThan(2000)
  await done.result
}, 30_000)

test("admission rejection names pool with NVIDIA", async () => {
  const host = new StepHost(1)
  const mem = new Controller({
    host,
    system: { percent: 15, minimumGB: 8 },
    bypass: false,
    sampler: () => Effect.succeed(undefined),
    nvidia: () => true
  })
  const logs = capture()
  const { m } = await newTestLLM(mem, {}, logs.layer)
  expect(Result.isFailure(await run(Effect.result(m.acquire(MODEL_A))))).toBe(true)
  const e = logs.events("runtime.memory-admission-rejected")
  expect(e.length).toBeGreaterThan(0)
  for (const r of e) {
    expect(r.attrs["pool"]).toBe("system")
    expect(r.attrs["nvidia_gpu_present"]).toBe(true)
    expect(r.attrs["vram_admission"]).toBe("gpu:0")
  }
}, 30_000)

test("only a launch asks the gate to install", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  m.setPlacementSource({
    request: () => Effect.succeed({ mode: AUTO }),
    device: () => Effect.succeed({ platform: "unified", gpuLayers: true, cpuMoe: true, hostAvailable: 64 * GIB })
  })
  let calls: Array<boolean> = []
  const gate: Gate = (_id, install) => Effect.sync(() => (calls.push(install), { target: undefined }))
  m.d.gate = gate
  const take = () => {
    const got = calls
    calls = []
    return got
  }
  const questions: Record<string, () => Promise<unknown>> = {
    resolve: () => run(Effect.result(m.resolve("not-configured"))),
    plan: () => run(Effect.result(m.plan(MODEL_A))),
    previewPlacement: () => run(Effect.result(m.previewPlacement(MODEL_A, { mode: AUTO }))),
    nextLoadBytes: () => run(m.nextLoadBytes(MODEL_A)),
    fitsNow: () => run(m.fitsNow(MODEL_A, 0)),
    previewAdmission: () => run(Effect.result(m.previewAdmission(MODEL_A, false)))
  }
  for (const [name, ask] of Object.entries(questions)) {
    await ask()
    const got = take()
    expect([name, got.length > 0 && !got.includes(true)]).toEqual([name, true])
  }
  ;(await run(m.acquire(MODEL_A))).release()
  expect(take()).toContain(true)
}, 30_000)

// The real sampler stops when asked: it kills the tool it runs.
test.skipIf(process.platform !== "darwin")("footprint honors cancel", async () => {
  const began = Date.now()
  const r = await run(footprint(process.pid).pipe(Effect.timeoutOption(1)))
  expect(r._tag).toBe("None")
  expect(Date.now() - began).toBeLessThan(500)
})

// What a runtime reports about itself that can't be stored is said at a level anyone sees.
test("capabilities that cannot be stored are not silent", async () => {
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
