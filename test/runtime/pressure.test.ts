// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { AdmissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { UnavailableError } from "../../src/runtime/errors.ts"
import { PressureMonitor, type PressureTarget } from "../../src/runtime/pressure.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import { afterTest } from "../tempDirs.ts"
import { acquireLater, chat, controller, MODEL_A, newTestLLM, run, StepHost, use, waitFor } from "./llmtest.ts"
import { capture } from "./logs.ts"
import { newTestService } from "./servicetest.ts"

/** `idle` is how many idle runtimes there are to stop; `grace` that others have just been stopped. */
type Around = { readonly idle?: number; readonly grace?: boolean }

/** [available GiB (undefined: unmeasured), state and normal samples after it, what is stopped] */
type Sample = readonly [number | undefined, string, string, Around?]

const SEQUENCES: Readonly<Record<string, ReadonlyArray<Sample>>> = {
  "down to critical and back": [
    [30, "healthy 0", ""],
    [13, "healthy 0", ""],
    [11.5, "constrained 0", "idle", { idle: 1 }],
    [10.5, "constrained 0", "idle video"],
    [9, "critical 0", "video all"],
    [8, "critical 0", ""],
    [11, "critical 0", ""],
    [14, "critical 1", ""],
    [14, "critical 2", ""],
    [14, "healthy 0", ""],
    [14, "healthy 0", ""]
  ],
  "a shortage during recovery starts it over": [
    [11, "constrained 0", "idle", { idle: 1 }],
    [13, "constrained 1", "idle"],
    [13, "constrained 2", "idle"],
    [11, "constrained 0", "idle video"],
    [13, "constrained 1", "idle"],
    [13, "constrained 2", "idle"],
    [13, "healthy 0", ""]
  ],
  "video is spared just after others stopped": [
    [11.9, "constrained 0", "idle video"],
    [11.9, "constrained 0", "idle", { grace: true }],
    [11.9, "constrained 0", "idle video"]
  ],
  "an unmeasured sample keeps the state and starts recovery over": [
    [9, "critical 0", "video all"],
    [14, "critical 1", ""],
    [14, "critical 2", ""],
    [undefined, "critical 0", ""],
    [14, "critical 1", ""],
    [14, "critical 2", ""],
    [14, "healthy 0", ""],
    [9, "critical 0", "video all"]
  ],
  "the exact limits": [
    [12, "healthy 0", ""],
    [12 - 2 ** -10, "constrained 0", "idle video"],
    [9.6, "constrained 0", "idle video"],
    [9.6 - 2 ** -10, "critical 0", "video all"],
    [9.6, "critical 0", ""],
    [12, "critical 1", ""],
    [12, "critical 2", ""],
    [12, "healthy 0", ""]
  ]
}

const ACTIONS: Record<string, string> = { healthy: "allow", constrained: "constrain", critical: "emergency-stop" }
const LEVELS: Record<string, string> = { healthy: "Info", constrained: "Warn", critical: "Error" }

test.each(Object.entries(SEQUENCES))("memory pressure: %s", async (_, samples) => {
  const host = new StepHost(0)
  let around: Around = {}
  let stopped: Array<string> = []
  const target: PressureTarget = {
    evictIdle: () => Effect.sync(() => (stopped.push("idle"), around.idle ?? 0)),
    evictAll: (reason) =>
      Effect.sync(() => {
        expect(reason).toEqual(new UnavailableError({ emergency: true }))
        stopped.push("all")
      }),
    withinReclaimGrace: () => around.grace ?? false
  }
  const monitor = new PressureMonitor(
    controller({
      topology: host.topology,
      snapshot: Effect.suspend(() =>
        Number.isNaN(host.avail) ? Effect.succeed({ available: -1, pressure: "unknown" as const }) : host.snapshot
      ),
      footprint: host.footprint
    }),
    target
  )
  monitor.failVideo = Effect.sync(() => stopped.push("video"))
  const logs = capture()
  let previous = "healthy"
  for (const [i, [available = NaN, expected, stops, now = {}]] of samples.entries()) {
    host.avail = Math.round(available * GIB)
    around = now
    stopped = []
    logs.clear()
    await Effect.runPromise(monitor.poll.pipe(Effect.provide(logs.layer)))
    const { state, normalSamples, action } = monitor.lastTransition!
    expect([i, `${state} ${normalSamples}`, stopped.join(" ")]).toEqual([i, expected, stops])
    expect(action as string).toBe(ACTIONS[state]!)
    const changes = logs.records.map((r) => [r.level, r.attrs["previous_state"], r.attrs["current_state"]])
    expect(changes).toEqual(state === previous ? [] : [[LEVELS[state], previous, state]])
    previous = state
  }
})

test("constrained memory stops idle runtimes, critical memory stops all, and recovery lets them start again", async () => {
  const host = new StepHost(50)
  const memory = controller(host)
  const { m: llm } = await newTestLLM(memory)
  const { s: stt } = await newTestService(memory)
  const recovery = new IdleRecovery(memory)
  recovery.add(llm)
  recovery.add(stt)
  const monitor = new PressureMonitor(memory, recovery)
  const pollAt = (availableGiB: number) => {
    host.avail = availableGiB * GIB
    return run(monitor.poll)
  }
  await use(stt, "a")
  const active = await run(llm.acquire(MODEL_A))
  afterTest(active.release)
  await pollAt(50)
  expect(stt.running()).toBe("a")

  await pollAt(11)
  expect(stt.running()).toBe("")
  expect(await chat(active.baseUrl)).toContain("Qwen_Qwen3.5-9B")
  await pollAt(11)
  expect(llm.running().modelId).toBe(MODEL_A)

  const queued = acquireLater(llm, MODEL_A)
  await waitFor("the queue", () => llm.activity().queued === 1)
  await pollAt(5)
  expect(await queued.released).toEqual(new UnavailableError({ emergency: true }))
  expect(llm.running().modelId).toBe("")

  for (let normalSample = 1; normalSample <= 2; normalSample++) {
    await pollAt(40)
    expect(await use(stt, "a")).toBeInstanceOf(AdmissionError)
  }
  await pollAt(40)
  expect(await use(stt, "a")).toBeUndefined()
}, 60_000)
