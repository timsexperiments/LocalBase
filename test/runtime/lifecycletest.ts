// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The chat and the media runtime behind one interface, for the behaviour they share. */
import { Deferred, Effect, Layer } from "effect"
import { primary } from "../../src/catalog/spec.ts"
import type { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { Hooks } from "../../src/runtime/backend.ts"
import { type Process, ProcessRegistry } from "../../src/runtime/process.ts"
import type { LoadDetails, RuntimeDeps, Supervisor } from "../../src/runtime/supervisor.ts"
import type { Store } from "../../src/store/store.ts"
import { capture } from "./logs.ts"
import { controller, MODEL_A, MODEL_B, newTestLLM, run, services, StepHost } from "./llmtest.ts"
import { newTestService } from "./servicetest.ts"

export interface RuntimeFixture {
  readonly runtime: Supervisor<LoadDetails>
  readonly first: string
  readonly second: string
  readonly host: StepHost
  readonly memory: Controller
  readonly store: Store
  /** Where its processes are recorded. */
  readonly root: string
  readonly logs: ReturnType<typeof capture>
  /** The backend processes that have not ended. */
  readonly processes: ReadonlySet<Process>
  /** Runs an effect whose logs the fixture captures. */
  readonly run: <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services>>) => Promise<A>
  readonly runningModel: () => string | undefined
  /** The reasons the model's backends stopped for, in order. */
  readonly stopsOf: (modelId: string) => Array<unknown>
}

type Options = Partial<Pick<RuntimeDeps, "gate" | "hooks" | "selectionKey" | "queueCapacity" | "queueTimeoutMs">>

interface Kind {
  readonly name: string
  readonly id: string
  readonly component: string
  readonly spanArea: string
  /** What runs after a switch from the first model to a second one that does not start. */
  readonly afterFailedSwitch: "first" | undefined
  readonly make: (options?: Options, extra?: Layer.Layer<never>) => Promise<RuntimeFixture>
  /** Starts a catalog model, whose memory is sampled. */
  readonly makeSampled: (hooks: Hooks) => Promise<{
    readonly runtime: Supervisor<LoadDetails>
    readonly observedPeaks: () => ReturnType<Store["observedPeaks"]>
  }>
}

const instrument = (extra: Layer.Layer<never>) => {
  const logs = capture()
  const processes = new Set<Process>()
  const layer = Layer.mergeAll(logs.layer, Layer.succeed(ProcessRegistry, processes), extra)
  return {
    layer,
    logs,
    processes,
    run: <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services>>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(services)))
  }
}

const fixtureOf = (
  runtime: Supervisor<LoadDetails>,
  parts: ReturnType<typeof instrument> & Pick<RuntimeFixture, "first" | "second" | "host" | "memory" | "store" | "root">
): RuntimeFixture => ({
  ...parts,
  runtime,
  runningModel: () => runtime.resident()?.modelId,
  stopsOf: (modelId) =>
    parts.logs
      .events("runtime.stopped", "runtime.evicted")
      .filter((r) => r.ann["model_id"] === modelId)
      .map((r) => r.ann["reason"])
})

export const KINDS: ReadonlyArray<Kind> = [
  {
    name: "chat",
    id: "llm",
    component: "llama-server",
    spanArea: "llm",
    afterFailedSwitch: "first",
    make: async (options = {}, extra = Layer.empty) => {
      const parts = instrument(extra)
      const host = new StepHost(50)
      const memory = controller(host)
      const { m, store, dir } = await newTestLLM(memory, options, parts.layer)
      return fixtureOf(m, { ...parts, host, memory, store, root: dir, first: MODEL_A, second: MODEL_B })
    },
    makeSampled: async (hooks) => {
      const { m, store } = await newTestLLM(controller(new StepHost(50)), { hooks })
      ;(await run(m.acquire(MODEL_A))).release()
      const sha = primary(m.d.catalog.byId(MODEL_A)!)!.sha256
      return { runtime: m, observedPeaks: () => store.observedPeaks(MODEL_A, sha) }
    }
  },
  {
    name: "media",
    id: "stt",
    component: "whisper-server",
    spanArea: "service",
    afterFailedSwitch: undefined,
    make: async (options = {}, extra = Layer.empty) => {
      const parts = instrument(extra)
      const host = new StepHost(50)
      const { s, store, dir } = await newTestService(controller(host), options, parts.layer)
      return fixtureOf(s, { ...parts, host, memory: s.d.memory, store, root: dir, first: "a", second: "b" })
    },
    makeSampled: async (hooks) => {
      const { s, store, spec } = await startSampledService(hooks)
      return { runtime: s, observedPeaks: () => store.observedPeaks(spec.modelId, primary(spec)!.sha256) }
    }
  }
]

/** Starts the media fixture serving "a" under a catalog speech model's id, so its memory is sampled. */
export const startSampledService = async (hooks: Hooks, logs?: ReturnType<typeof capture>) => {
  const f = await newTestService(undefined, { hooks }, logs?.layer)
  const spec = f.s.d.catalog.all().find((c) => c.kind === "stt" && (primary(c)?.sha256 ?? "") !== "")
  if (spec === undefined) throw new Error("no catalog speech model with a checksum")
  const gate = f.s.d.gate!
  f.s.d.gate = (_, install) =>
    Effect.map(gate("a", install), (a) => ({ ...a, target: a.target && { ...a.target, modelId: spec.modelId } }))
  ;(await run(f.s.acquire(spec.modelId))).release()
  return { ...f, spec }
}

/** A memory sample that waits for release; honorCancel ends it with the backend too. */
export const holdSample = (honorCancel: boolean) => {
  const reached = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const hooks: Hooks = {
    sample: (_, sampling) => {
      Deferred.doneUnsafe(reached, Effect.void)
      const read = Effect.as(Deferred.await(release), GIB)
      return honorCancel ? Effect.raceFirst(read, Effect.as(Deferred.await(sampling.ended), undefined)) : read
    }
  }
  return { hooks, reached, release }
}
