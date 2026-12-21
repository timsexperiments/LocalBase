// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime admission_events_test.go (TestLLMSwitchRejectedEvents), stop_events_test.go and
// gate_install_test.go (the LLM half): what the LLM manager logs, and when it asks a gate to install.
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { AdmissionError } from "../../src/memory/admission.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { AUTO } from "../../src/placement/placement.ts"
import { failure } from "../../src/runtime/errors.ts"
import type { Gate } from "../../src/runtime/target.ts"
import { capture, checkRejected } from "./logs.ts"
import { controller, MODEL_A, MODEL_B, newTestLLM, run, sleep, StepHost } from "./llmtest.ts"

test("TestLLMSwitchRejectedEvents", async () => {
  const host = new StepHost(50)
  const logs = capture()
  const { m } = await newTestLLM(controller(host), { hooks: { settleMs: 300, settleStepMs: 20 } }, logs.layer)
  ;(await run(m.acquire(MODEL_A))).release()
  host.avail = 2 * GIB // refused even with A's credit
  const first = await run(Effect.result(m.acquire(MODEL_B)))
  expect(Result.isFailure(first) && first.failure).toBeInstanceOf(AdmissionError)
  expect(m.running().modelId).toBe(MODEL_A)
  host.avail = 11 * GIB // passes with A's credit, never settles
  const second = await run(Effect.result(m.acquire(MODEL_B)))
  expect(Result.isFailure(second) && second.failure).toBeInstanceOf(AdmissionError)
  const got = logs.events("runtime.memory-admission-rejected", "model.switch-rolled-back")
  expect(got.length).toBeGreaterThanOrEqual(3)
  expect(got[0]!.ann["component"]).toBe("llama-server")
  checkRejected(got[0]!, String(got[0]!.attrs["reason"]), {
    stage: "switch-preflight",
    from_model: MODEL_A,
    to_model: MODEL_B
  })
  checkRejected(got[1]!, "memory-pressure", { stage: "post-stop", from_model: MODEL_A, to_model: MODEL_B })
  expect(got[2]!.ann["event"]).toBe("model.switch-rolled-back")
  expect(got[2]!.attrs["reload"]).toBe(true)
}, 60_000)

test("TestStopEvents", async () => {
  const logs = capture()
  const { m } = await newTestLLM(controller(new StepHost(50)), {}, logs.layer)
  const acquire = async (id: string) => (await run(m.acquire(id))).release()
  await acquire(MODEL_A)
  await acquire(MODEL_B) // switch: A stops
  process.kill(m.runningPid(), "SIGKILL") // crash: B exits on its own
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await sleep(20)) {
    if (logs.records.some((r) => r.ann["reason"] === "crash")) break
  }
  await acquire(MODEL_A)
  await Effect.runPromise(m.emergencyStop(failure("critical")).pipe(Effect.provide(logs.layer))) // evicted for memory
  await acquire(MODEL_B)
  await Effect.runPromise(m.close().pipe(Effect.provide(logs.layer))) // shutdown
  const got = logs.events("runtime.stopped", "runtime.evicted").map((e) => {
    expect(e.ann["runtime"]).toBe("llm")
    expect(Number(e.ann["memory_freed_bytes"])).toBeGreaterThan(0)
    expect(e.ann["pid"]).toBeDefined()
    return [e.ann["event"], e.ann["model_id"], e.ann["reason"]]
  })
  expect(got).toEqual([
    ["runtime.stopped", MODEL_A, "switch"],
    ["runtime.stopped", MODEL_B, "crash"],
    ["runtime.evicted", MODEL_A, "memory"],
    ["runtime.stopped", MODEL_B, "shutdown"]
  ])
}, 60_000)

test("TestAdmissionRejectionNamesPoolWithNVIDIA", async () => {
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

test("TestOnlyALaunchAsksTheGateToInstall (llm)", async () => {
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
