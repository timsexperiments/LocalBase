// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime/pressure_test.go: TestMemoryPressureGolden (the TS sample sequences) and
// TestPressureStopsRuntimes (a real LLM and STT runtime under the monitor).
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { AdmissionError } from "../../src/memory/admission.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import { type RuntimeFailure, UnavailableError } from "../../src/runtime/errors.ts"
import { PressureMonitor, type PressureTarget } from "../../src/runtime/pressure.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import { REPO } from "../fixture.ts"
import { capture } from "./logs.ts"
import { chat, controller, MODEL_A, newTestLLM, run, services, sleep, StepHost } from "./llmtest.ts"
import { newTestService, tryAcquire } from "./servicetest.ts"

interface Step {
  readonly availableGiB?: number | null
  readonly pressure?: string
  readonly idle?: number
  readonly grace?: boolean
}
interface Want {
  readonly step: Step
  readonly state: string
  readonly normalSamples: number
  readonly action: string
  readonly actions: ReadonlyArray<string>
  readonly events: ReadonlyArray<{ severity: string; event: string; attributes: Record<string, string> }>
}

const golden = JSON.parse(fs.readFileSync(join(REPO, "internal/runtime/testdata/memory-pressure.json"), "utf8")) as {
  sequences: Record<string, ReadonlyArray<Want>>
}

const LEVEL: Record<string, string> = { Info: "info", Warn: "warn", Error: "error", Debug: "debug" }

for (const [name, steps] of Object.entries(golden.sequences)) {
  test(`TestMemoryPressureGolden/${name}`, async () => {
    let step: Step = {}
    const host: HostProvider = {
      topology: () => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }),
      snapshot: Effect.sync(() =>
        step.availableGiB === undefined || step.availableGiB === null
          ? { available: -1, pressure: "unknown" }
          : { available: Math.round(step.availableGiB * GIB), pressure: step.pressure || "normal" }
      ),
      footprint: () => Effect.succeed(undefined)
    }
    const mem = new Controller({
      host,
      system: { percent: 15, minimumGB: 8 },
      bypass: false,
      sampler: () => Effect.succeed(undefined),
      nvidia: () => false
    })
    let actions: Array<string> = []
    let reason: RuntimeFailure | undefined
    const target: PressureTarget = {
      evictIdle: () => Effect.sync(() => (actions.push("evict-idle"), step.idle ?? 0)),
      evictAll: (r) => Effect.sync(() => (actions.push("evict-all"), (reason = r))),
      withinReclaimGrace: () => step.grace ?? false
    }
    const m = new PressureMonitor(mem, target)
    m.failVideo = Effect.sync(() => actions.push("fail-video"))
    const logs = capture()
    for (const [i, want] of steps.entries()) {
      step = want.step
      actions = []
      logs.clear()
      await Effect.runPromise(m.poll.pipe(Effect.provide(logs.layer)))
      const tr = m.lastTransition!
      expect([i, tr.state, tr.normalSamples, tr.action]).toEqual([i, want.state, want.normalSamples, want.action])
      expect([i, actions]).toEqual([i, [...want.actions]])
      const events = logs.records.map((r) => ({
        severity: LEVEL[r.level] ?? r.level,
        event: String(r.ann["event"]),
        attributes: r.attrs
      }))
      expect([i, events]).toEqual([i, [...want.events]])
      if (want.state === "critical" && actions.length > 0) {
        expect(reason instanceof UnavailableError && reason.emergency).toBe(true)
      }
    }
  })
}

// TestPressureStopsRuntimes: a host sampler driven down through constrained into critical with a
// real LLM and STT runtime (the fake backend). While constrained, the idle STT runtime stops and
// the LLM serving an active request keeps running and answers it; on critical, queued work is
// rejected with the memory emergency and every runtime stops, the active one included. Recovery
// needs three normal samples, after which requests start the runtimes again.
test("TestPressureStopsRuntimes", async () => {
  const host = new StepHost(50)
  const mem = controller(host)
  const { m: llm } = await newTestLLM(mem)
  const { s: stt } = await newTestService(mem)
  const recovery = new IdleRecovery(mem)
  recovery.add(llm)
  recovery.add(stt)
  const logs = capture()
  const monitor = new PressureMonitor(mem, recovery)
  const poll = () => Effect.runPromise(monitor.poll.pipe(Effect.provide(logs.layer)))

  // STT runs and goes idle; the LLM holds an active request.
  ;(await run(stt.acquire("a"))).release()
  const active = await run(llm.acquire(MODEL_A))
  try {
    await poll()
    expect(stt.running()).toBe("a")

    // Constrained (below 1.25 x the 9.6 GiB reserve): idle runtimes stop.
    host.avail = 11 * GIB
    await poll()
    expect(stt.running()).toBe("")
    expect(llm.running().modelId).toBe(MODEL_A)
    expect(await chat(active.baseUrl)).toContain("Qwen_Qwen3.5-9B")
    // Each constrained sample checks again; the busy LLM stays.
    await poll()
    expect(llm.running().modelId).toBe(MODEL_A)

    // Critical: queued work is rejected and every runtime stops.
    const queued = Effect.runPromise(Effect.result(llm.acquire(MODEL_A)).pipe(Effect.provide(services))).then((r) => {
      if (Result.isSuccess(r)) {
        r.success.release()
        return undefined
      }
      return r.failure
    })
    await sleep(200) // the request queues behind the active one
    host.avail = 5 * GIB
    await poll()
    const err = await Promise.race([queued, sleep(5000).then(() => "timeout" as const)])
    expect(err).not.toBe("timeout")
    expect(err instanceof UnavailableError && err.emergency).toBe(true)
    expect(llm.running().modelId).toBe("")

    // Admission refuses while critical, and through two normal samples.
    host.avail = 40 * GIB
    for (let i = 0; i < 2; i++) {
      await poll()
      const r = await tryAcquire(stt, "a")
      expect([i, Result.isFailure(r) && r.failure instanceof AdmissionError]).toEqual([i, true])
    }
    await poll()
    ;(await run(stt.acquire("a"))).release()
  } finally {
    active.release()
  }

  const changes = logs
    .events("runtime.memory-pressure-changed")
    .map((r) => `${r.level} ${String(r.attrs["previous_state"])}>${String(r.attrs["current_state"])}`)
  expect(changes).toEqual(["Warn healthy>constrained", "Error constrained>critical", "Info critical>healthy"])
}, 60_000)
