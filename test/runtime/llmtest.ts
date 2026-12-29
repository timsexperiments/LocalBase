// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A chat runtime over two sparse catalog models, the fake llama-server and a host whose memory a test sets. */
import { Effect, Exit, Fiber, Layer, Logger, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { type Catalog } from "../../src/catalog/catalog.ts"
import type { Spec } from "../../src/catalog/spec.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider, Snapshot, Topology } from "../../src/memory/host.ts"
import type { Endpoint } from "../../src/runtime/access.ts"
import { failure, type RuntimeFailure } from "../../src/runtime/errors.ts"
import { LLM, llmDeps, type LLMDeps } from "../../src/runtime/llm.ts"
import type { LoadDetails, Supervisor } from "../../src/runtime/supervisor.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { loadWithFormer } from "../catalog/former.ts"
import { failureOf, openStore, run, services, sleep, waitFor, withEnv } from "../effects.ts"
import { ensureFakeBackend, freePort, tempDir } from "../fixture.ts"
import { afterTest } from "../tempDirs.ts"

export { failureOf, freePort, run, services, sleep, tempDir, waitFor, withEnv }

export const MODEL_A = "qwen3.5-9b-q4_k_m"
export const MODEL_B = "qwen3.5-4b-q4_k_m"

/** A unified 64 GiB host whose available memory a test sets; snapshot may be held. */
export class StepHost implements HostProvider {
  avail: number
  gate: Effect.Effect<void> = Effect.void
  constructor(availGiB: number) {
    this.avail = availGiB * GIB
  }
  topology = (): Topology => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB })
  snapshot: Effect.Effect<Snapshot> = Effect.suspend(() =>
    this.gate.pipe(Effect.map(() => ({ available: this.avail, pressure: "normal" })))
  )
  footprint = () => Effect.succeed(undefined)
  gpus = Effect.succeed([])
}

/** For a placement source on a host without a GPU, which asks no engine for one. */
export const NO_ENGINE = { runtimesDir: "", llamaServer: "" }

/** A controller over host whose processes are never measured. */
export const controller = (host: HostProvider, nvidia = false, bypass = false): Controller =>
  new Controller({
    host,
    system: { percent: 15, minimumGB: 8 },
    bypass,
    sampler: () => Effect.succeed(undefined),
    nvidia: () => nvidia
  })

/** Creates a model's artifacts at their expected sizes as sparse files. */
export const installSparse = (dir: string, s: Spec) => {
  for (const a of s.artifacts) {
    const path = join(dir, a.filename)
    fs.writeFileSync(path, "not a real gguf")
    fs.truncateSync(path, Math.max(a.expectedSizeBytes, 15))
  }
}

let catalogCache: Catalog | undefined
export const catalog = async (): Promise<Catalog> => (catalogCache ??= await Effect.runPromise(loadWithFormer()))

/** A queue of 4, a 3 s timeout and the fake backend; closed when the test ends. */
export const newTestLLM = async (
  mem: Controller,
  deps: Partial<LLMDeps> = {},
  logs: Layer.Layer<never> = Logger.layer([])
) => {
  const dir = tempDir()
  const models = join(dir, "models", "llm")
  fs.mkdirSync(models, { recursive: true, mode: 0o700 })
  const cat = await catalog()
  for (const id of [MODEL_A, MODEL_B]) installSparse(models, cat.byId(id)!)
  const store = await openStore(dir)
  const cfg = {
    ...emptyConfig(),
    llmHost: "127.0.0.1",
    llmPort: freePort(),
    ctxSize: 8192,
    ctxMode: "auto",
    parallel: "1",
    active: { llm: MODEL_A },
    selected: { llm: [MODEL_A, MODEL_B] }
  }
  const defaults = {
    ...{ root: dir, modelsDir: models, store, catalog: cat, memory: mem, memoryGB: 64 },
    ...{ binary: ensureFakeBackend(), queueCapacity: 4, queueTimeoutMs: 3000 }
  }
  const m = await run(LLM.make(llmDeps({ ...defaults, ...deps }), cfg).pipe(Effect.provide(logs)))
  afterTest(() => run(m.close()))
  return { m, dir, models, store }
}

/** POSTs a chat completion to the lease's backend and returns the body. */
export const chat = async ({ baseUrl, headers }: Endpoint): Promise<string> =>
  (await fetch(`${baseUrl}/v1/chat/completions`, { method: "POST", headers, body: `{"messages":[]}` })).text()

type Acquirer<D extends LoadDetails> = Pick<Supervisor<D>, "acquire">

/** Runs one request for the model to its end: its failure, or undefined. */
export const use = <D extends LoadDetails>(runtime: Acquirer<D>, id: string) =>
  failureOf(Effect.map(runtime.acquire(id), (lease) => lease.release()))

/** Starts an acquire in the background; `released` resolves with its error, or undefined after a release. */
export const acquireLater = <D extends LoadDetails>(runtime: Acquirer<D>, id: string) => {
  const fiber = Effect.runFork(Effect.result(runtime.acquire(id)).pipe(Effect.provide(services)))
  const result = Effect.runPromise(Fiber.await(fiber)).then((e) =>
    Exit.isSuccess(e) ? e.value : Result.fail<RuntimeFailure>(failure("interrupted"))
  )
  return {
    fiber,
    released: result.then((r) => {
      if (Result.isFailure(r)) return r.failure
      r.success.release()
      return undefined
    })
  }
}
