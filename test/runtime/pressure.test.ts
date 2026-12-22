// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { AdmissionError } from "../../src/memory/admission.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import { type RuntimeFailure, UnavailableError } from "../../src/runtime/errors.ts"
import { PressureMonitor, type PressureTarget } from "../../src/runtime/pressure.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import { capture } from "./logs.ts"
import { chat, controller, MODEL_A, newTestLLM, run, services, sleep, StepHost, tryAcquire } from "./llmtest.ts"
import { newTestService } from "./servicetest.ts"

/** [available GiB (null: unmeasured), state, normal samples, actions, transition logged] */
type PressureStep = [
  number | null,
  string,
  number,
  string,
  string,
  { idle?: number; grace?: boolean; unknown?: boolean }?
]

const SEQUENCES: Readonly<Record<string, ReadonlyArray<PressureStep>>> = {
  "drain to critical and recover": [
    [30, "healthy", 0, "", ""],
    [20, "healthy", 0, "", ""],
    [13, "healthy", 0, "", ""],
    [11.5, "constrained", 0, "evict-idle", "warn healthy>constrained", { idle: 1 }],
    [10.5, "constrained", 0, "evict-idle fail-video", "", { idle: 0 }],
    [9, "critical", 0, "fail-video evict-all", "error constrained>critical"],
    [8, "critical", 0, "", ""],
    [11, "critical", 0, "", ""],
    [14, "critical", 1, "", ""],
    [14, "critical", 2, "", ""],
    [14, "healthy", 0, "", "info critical>healthy"],
    [14, "healthy", 0, "", ""]
  ],
  "constrained recovery resets": [
    [11, "constrained", 0, "evict-idle", "warn healthy>constrained", { idle: 1 }],
    [13, "constrained", 1, "evict-idle", "", { idle: 0 }],
    [13, "constrained", 2, "evict-idle", "", { idle: 0 }],
    [11, "constrained", 0, "evict-idle fail-video", "", { idle: 0 }],
    [13, "constrained", 1, "evict-idle", "", { idle: 0 }],
    [13, "constrained", 2, "evict-idle", "", { idle: 0 }],
    [13, "healthy", 0, "", "info constrained>healthy"],
    [13, "healthy", 0, "", ""]
  ],
  "constrained nothing idle": [
    [11.9, "constrained", 0, "evict-idle fail-video", "warn healthy>constrained", { idle: 0 }],
    [11.9, "constrained", 0, "evict-idle", "", { idle: 0, grace: true }],
    [11.9, "constrained", 0, "evict-idle fail-video", "", { idle: 0 }],
    [12.5, "constrained", 1, "evict-idle", "", { idle: 0 }]
  ],
  "unknown samples hold state": [
    [9, "critical", 0, "fail-video evict-all", "error healthy>critical"],
    [null, "critical", 0, "", ""],
    [14, "critical", 1, "", ""],
    [14, "critical", 2, "", ""],
    [14, "critical", 0, "", "", { unknown: true }],
    [14, "critical", 1, "", ""],
    [14, "critical", 2, "", ""],
    [14, "healthy", 0, "", "info critical>healthy"],
    [9, "critical", 0, "fail-video evict-all", "error healthy>critical"]
  ],
  "critical flaps": [
    [9, "critical", 0, "fail-video evict-all", "error healthy>critical"],
    [9.7, "critical", 0, "", ""],
    [9.5, "critical", 0, "", ""],
    [12.2, "critical", 1, "", ""],
    [9.59, "critical", 0, "", ""],
    [9.61, "critical", 0, "", ""],
    [20, "critical", 1, "", ""],
    [20, "critical", 2, "", ""],
    [20, "healthy", 0, "", "info critical>healthy"]
  ],
  thresholds: [
    [12, "healthy", 0, "", ""],
    [11.9990234375, "constrained", 0, "evict-idle fail-video", "warn healthy>constrained", { idle: 0 }],
    [9.6, "constrained", 0, "evict-idle fail-video", ""],
    [9.5990234375, "critical", 0, "fail-video evict-all", "error constrained>critical"],
    [9.6, "critical", 0, "", ""],
    [12, "critical", 1, "", ""],
    [12, "critical", 2, "", ""],
    [12, "healthy", 0, "", "info critical>healthy"],
    [12, "healthy", 0, "", ""]
  ]
}

const ACTION: Record<string, string> = { healthy: "allow", constrained: "constrain", critical: "emergency-stop" }

const LEVEL: Record<string, string> = { Info: "info", Warn: "warn", Error: "error", Debug: "debug" }

for (const [name, steps] of Object.entries(SEQUENCES)) {
  test(`memory pressure: ${name}`, async () => {
    let available: number | null = null
    let extra: { idle?: number; grace?: boolean; unknown?: boolean } = {}
    const host: HostProvider = {
      topology: () => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }),
      snapshot: Effect.sync(() =>
        available === null || extra.unknown === true
          ? { available: -1, pressure: "unknown" }
          : { available: Math.round(available * GIB), pressure: "normal" }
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
      evictIdle: () => Effect.sync(() => (actions.push("evict-idle"), extra.idle ?? 0)),
      evictAll: (r) => Effect.sync(() => (actions.push("evict-all"), (reason = r))),
      withinReclaimGrace: () => extra.grace ?? false
    }
    const m = new PressureMonitor(mem, target)
    m.failVideo = Effect.sync(() => actions.push("fail-video"))
    const logs = capture()
    for (const [i, [gib, state, normalSamples, expected, logged, options]] of steps.entries()) {
      available = gib
      extra = options ?? {}
      actions = []
      logs.clear()
      await Effect.runPromise(m.poll.pipe(Effect.provide(logs.layer)))
      const tr = m.lastTransition!
      expect([i, tr.state, tr.normalSamples, tr.action]).toEqual([i, state, normalSamples, ACTION[state]!])
      expect([i, actions.join(" ")]).toEqual([i, expected])
      const events = logs.records.map(
        (r) => `${LEVEL[r.level] ?? r.level} ${String(r.attrs["previous_state"])}>${String(r.attrs["current_state"])}`
      )
      expect([i, events.join()]).toEqual([i, logged])
      if (state === "critical" && actions.length > 0) {
        expect(reason instanceof UnavailableError && reason.emergency).toBe(true)
      }
    }
  })
}

// A host sampler driven down through constrained into critical with a real LLM and STT runtime (the
// // fake backend). While constrained, the idle STT runtime stops and the LLM serving an active request
// // keeps running and answers it; on critical, queued work is rejected with the memory emergency and
// // every runtime stops. Recovery needs three normal samples, after which requests start them again.
test("pressure stops runtimes", async () => {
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
