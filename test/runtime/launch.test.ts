// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A load that is interrupted leaves no process and no reservation.
import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { bearerKey } from "../../src/runtime/access.ts"
import { launch, startFailed } from "../../src/runtime/backend.ts"
import { Life } from "../../src/runtime/life.ts"
import { ProcessRegistry, type Process } from "../../src/runtime/process.ts"
import { controller, freePort, run, services, sleep, StepHost, tempDir } from "./llmtest.ts"

test.each([0, 2, 10, 50, 300])(
  "a load interrupted after %dms stops its process and releases its memory",
  async (afterMs) => {
    const memory = controller(new StepHost(50))
    const running = new Set<Process>()
    const fiber = Effect.runFork(
      launch({
        runtime: "stt",
        modelId: "a",
        name: "sleeper",
        bin: "/bin/sleep",
        args: ["60"],
        access: bearerKey("KEY"),
        host: "127.0.0.1",
        port: freePort(),
        health: "/health",
        budgetMs: 30_000,
        demand: { unifiedBytes: 1, hostBytes: 1, acceleratorBytes: 1, confidence: "measured" },
        memory,
        root: tempDir(),
        foreignListenerOK: false,
        annotations: {},
        life: new Life(),
        failed: startFailed("stt", undefined)
      }).pipe(Effect.provideService(ProcessRegistry, running), Effect.provide(services))
    )
    await sleep(afterMs)
    await run(Fiber.interrupt(fiber))
    expect(running.size).toBe(0)
    expect(memory.reserved().size).toBe(0)
  },
  30_000
)
