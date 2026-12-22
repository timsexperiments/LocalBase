// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * An LLM manager over two sparse catalog models, a store, the fake llama-server and a memory
 *  * controller over a host the test sets.
 */
import { BunServices } from "@effect/platform-bun"
import { afterAll } from "bun:test"
import { Effect, Exit, Fiber, Layer, Logger, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import * as fs from "node:fs"
import * as net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Catalog } from "../../src/catalog/catalog.ts"
import { loadWithFormer } from "../catalog/former.ts"
import type { Spec } from "../../src/catalog/spec.ts"
import { Controller } from "../../src/memory/controller.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider, Snapshot, Topology } from "../../src/memory/host.ts"
import { failure, type RuntimeFailure } from "../../src/runtime/errors.ts"
import type { LoadDetails, Supervisor } from "../../src/runtime/supervisor.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { LLM, llmDeps, type LLMDeps } from "../../src/runtime/llm.ts"
import { ensureFakeBackend } from "../fixture.ts"

export const MODEL_A = "qwen3.5-9b-q4_k_m"
export const MODEL_B = "qwen3.5-4b-q4_k_m"

const dirs: Array<string> = []
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }))
})

export const tempDir = () => {
  const d = fs.mkdtempSync(join(tmpdir(), "lb-llm-"))
  dirs.push(d)
  return d
}

export const services: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> = BunServices.layer

export const run = <A, E>(e: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>): Promise<A> =>
  Effect.runPromise(e.pipe(Effect.provide(services)))

/** A free port, found by binding port 0 (never a fixed one). */
export const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })

/** A unified 64 GiB host whose available memory a test sets; snapshot may be held (gatedHost). */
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
}

/** A controller over host whose processes are never measured. */
export const controller = (host: HostProvider): Controller =>
  new Controller({
    host,
    system: { percent: 15, minimumGB: 8 },
    bypass: false,
    sampler: () => Effect.succeed(undefined),
    nvidia: () => false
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

export interface Fixture {
  readonly m: LLM
  readonly dir: string
  readonly models: string
  readonly store: Store.Store
}

/** A queue of 4, a 3 s timeout and the fake backend. */
export const newTestLLM = async (
  mem: Controller,
  deps: Partial<LLMDeps> = {},
  logs: Layer.Layer<never> = Logger.layer([])
): Promise<Fixture> => {
  const dir = tempDir()
  const models = join(dir, "models", "llm")
  fs.mkdirSync(models, { recursive: true, mode: 0o700 })
  const cat = await catalog()
  for (const id of [MODEL_A, MODEL_B]) installSparse(models, cat.byId(id)!)
  const store = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
  const cfg = {
    ...emptyConfig(),
    llmHost: "127.0.0.1",
    llmPort: await freePort(),
    ctxSize: 8192,
    ctxMode: "auto",
    parallel: "1",
    active: { llm: MODEL_A },
    selected: { llm: [MODEL_A, MODEL_B] }
  }
  const m = await run(
    LLM.make(
      llmDeps({
        root: dir,
        modelsDir: models,
        store,
        catalog: cat,
        memory: mem,
        memoryGB: 64,
        binary: ensureFakeBackend(),
        queueCapacity: 4,
        queueTimeoutMs: 3000,
        ...deps
      }),
      cfg
    ).pipe(Effect.provide(logs))
  )
  cleanups.push(async () => {
    await Effect.runPromise(m.close())
    await Effect.runPromise(store.close)
  })
  return { m, dir, models, store }
}

/** POSTs a chat completion to the lease's backend and returns the body. */
export const chat = async (baseUrl: string): Promise<string> => {
  const r = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: `{"messages":[]}`
  })
  return r.text()
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const waitFor = async (what: string, met: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const deadline = Date.now() + ms; !(await met()); await sleep(5)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
  }
}

type Acquirer<D extends LoadDetails> = Pick<Supervisor<D>, "acquire">

export const tryAcquire = <D extends LoadDetails>(runtime: Acquirer<D>, id: string) =>
  run(Effect.result(runtime.acquire(id)))

/** Starts an acquire in the background; `released` resolves with its error, or undefined after a release. */
export const acquireLater = <D extends LoadDetails>(runtime: Acquirer<D>, id: string) => {
  const fiber = Effect.runFork(Effect.result(runtime.acquire(id)))
  const result = Effect.runPromise(Fiber.await(fiber)).then((e) =>
    Exit.isSuccess(e) ? e.value : Result.fail<RuntimeFailure>(failure("interrupted"))
  )
  return {
    fiber,
    result,
    released: result.then((r) => {
      if (Result.isFailure(r)) return r.failure
      r.success.release()
      return undefined
    })
  }
}

/** Sets environment variables the fake backend reads, for the duration of fn. */
export const withEnv = async <A>(env: Record<string, string>, fn: () => Promise<A>): Promise<A> => {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
