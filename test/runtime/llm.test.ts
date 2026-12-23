// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What only the chat runtime does; the lifecycle it shares with media is in lifecycle.test.ts.
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { primary } from "../../src/catalog/spec.ts"
import { footprint } from "../../src/memory/host.ts"
import { AUTO } from "../../src/placement/placement.ts"
import { probeLlamaServer } from "../../src/runtime/capabilities.ts"
import { failure } from "../../src/runtime/errors.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { openStore, serveLocal } from "../effects.ts"
import {
  acquireLater,
  catalog,
  controller,
  failureOf,
  MODEL_A,
  newTestLLM,
  run,
  StepHost,
  use,
  withEnv
} from "./llmtest.ts"
import { capture } from "./logs.ts"

test("health names the active model until one runs, and says when a start failed or chat is off", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  const health = () => [m.snapshot().state, m.snapshot().modelId, m.snapshot().slots]
  expect(health()).toEqual(["idle", MODEL_A, 0])
  await withEnv({ GGML_FAKE_FAIL_MODEL: "Qwen3.5-9B" }, () => use(m, MODEL_A))
  expect(health()).toEqual(["failed", MODEL_A, 0])
  await use(m, MODEL_A)
  expect(health()).toEqual(["running", MODEL_A, 1])
  m.setConfig(emptyConfig())
  expect(m.snapshot().state).toBe("disabled")
}, 30_000)

test("closing cancels an install", async () => {
  const installing = Deferred.makeUnsafe<void>()
  const { m, models } = await newTestLLM(controller(new StepHost(50)), {
    install: () =>
      Effect.sync(() => Deferred.doneUnsafe(installing, Exit.void)).pipe(
        Effect.andThen(Effect.sleep(30_000)),
        Effect.andThen(Effect.fail(failure("the install was never cancelled")))
      )
  })
  fs.rmSync(join(models, primary(m.d.catalog.byId(MODEL_A)!)!.filename))
  const request = acquireLater(m, MODEL_A)
  await run(Deferred.await(installing).pipe(Effect.timeout(5000)))
  await run(m.close().pipe(Effect.timeout(2000)))
  await request.released
}, 30_000)

test("beside an NVIDIA GPU a refusal says which memory was short", async () => {
  const logs = capture()
  const { m } = await newTestLLM(controller(new StepHost(1), true), {}, logs.layer)
  expect(await use(m, MODEL_A)).toBeDefined()
  const refusals = logs.events("runtime.memory-admission-rejected").map((r) => r.attrs)
  expect(refusals).toEqual([
    expect.objectContaining({ pool: "system", nvidia_gpu_present: true, vram_admission: "separate" })
  ])
}, 30_000)

test("only a launch asks the gate to install", async () => {
  const { m } = await newTestLLM(controller(new StepHost(50)))
  m.setPlacementSource({
    request: () => Effect.succeed({ mode: AUTO }),
    device: () => Effect.succeed({ platform: "unified", gpuLayers: true, cpuMoe: true, hostAvailable: 2 ** 36 })
  })
  const calls: Array<boolean> = []
  m.d.gate = (_id, install) => Effect.sync(() => (calls.push(install), { target: undefined }))
  for (const question of [
    () => failureOf(m.resolve("not-configured")),
    () => failureOf(m.plan(MODEL_A)),
    () => failureOf(m.previewPlacement(MODEL_A, { mode: AUTO })),
    () => run(m.nextLoadBytes(MODEL_A)),
    () => run(m.fitsNow(MODEL_A, 0)),
    () => failureOf(m.previewAdmission(MODEL_A, false))
  ]) {
    await question()
    expect(new Set(calls.splice(0))).toEqual(new Set([false]))
  }
  await use(m, MODEL_A)
  expect(calls).toContain(true)
}, 30_000)

test.skipIf(process.platform !== "darwin")("reading a process's memory can be cut short", async () => {
  const began = Date.now()
  expect((await run(footprint(process.pid).pipe(Effect.timeoutOption(1))))._tag).toBe("None")
  expect(Date.now() - began).toBeLessThan(500)
})

test("capabilities that cannot be stored are not silent", async () => {
  const store = await openStore()
  const trigger = `CREATE TRIGGER planted BEFORE INSERT ON model_runtime_capabilities BEGIN SELECT RAISE(ABORT, 'planted'); END`
  await run(store.sql.unsafe(trigger))
  const { url } = serveLocal(() => Response.json({ build_info: "b", data: [] }))
  const logs = capture()
  const probe = probeLlamaServer(store, { baseUrl: url, headers: {} }, (await catalog()).byId(MODEL_A)!)
  expect(await failureOf(probe.pipe(Effect.provide(logs.layer)))).toBeDefined()
  expect(logs.events("store.runtime-capabilities-write-failed").length).toBe(1)
})
