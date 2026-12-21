// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * service_test.go's and media_admission_test.go's fixtures: an stt Service over two imported-like
 * models served by the Go fake (as whisper-server), and an image Service whose catalog model's
 * files are missing.
 */
import { Effect, Exit, Fiber, Layer, Logger, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadSync } from "../../src/backends/definition.ts"
import type { Controller } from "../../src/memory/controller.ts"
import { type Demand, GIB } from "../../src/memory/estimate.ts"
import { artifact, model, ROLE_WEIGHTS, variant } from "../../src/models/model.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { failure, ModelNotFoundError, type RuntimeFailure } from "../../src/runtime/errors.ts"
import type { IdlePeer } from "../../src/runtime/recovery.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import { Service, serviceDeps, type ServiceDeps, type ServiceLease } from "../../src/runtime/service.ts"
import type { Gate, Target } from "../../src/runtime/target.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { catalog, controller, freePort, run, services, StepHost, tempDir } from "./llmtest.ts"
import { afterAll } from "bun:test"

const cleanups: Array<() => Promise<void>> = []
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

export interface ServiceFixture {
  readonly s: Service
  readonly store: Store.Store
  readonly cfg: Config
  readonly activated: Array<string>
  readonly dir: string
}

/** newTestServiceWith: models "a" and "b" (fake whisper-server), a store, the queue defaults. */
export const newTestService = async (
  mem: Controller = controller(new StepHost(50)),
  deps: Partial<ServiceDeps> = {},
  logs: Layer.Layer<never> = Logger.layer([])
): Promise<ServiceFixture> => {
  const dir = tempDir()
  const cat = await catalog()
  const reg = loadSync("")
  const store = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
  const modelsDir = join(dir, "models", "stt")
  fs.mkdirSync(modelsDir, { recursive: true, mode: 0o700 })
  for (const n of ["a.bin", "b.bin"]) fs.writeFileSync(join(modelsDir, n), "ggml", { mode: 0o600 })
  const cpu = { ...reg.get("whisper.cpp-metal")!, platforms: [{ os: "*", arch: "*", accelerator: "cpu" }] }
  const gate: Gate = (id) => {
    if (id !== "a" && id !== "b") return Effect.fail(new ModelNotFoundError())
    const v = variant({
      id: "v",
      artifacts: [artifact({ filename: `${id}.bin`, role: ROLE_WEIGHTS, required: true })]
    })
    const m = model({ id, tasks: ["transcription"], variants: [v] })
    const t: Target = {
      modelId: id,
      model: m,
      variant: v,
      backend: cpu as Target["backend"],
      dir: modelsDir,
      manual: false,
      imported: false
    }
    return Effect.succeed({ target: t })
  }
  const activated: Array<string> = []
  const cfg: Config = { ...emptyConfig(), active: { stt: "a" }, selected: { stt: ["a", "b"] } }
  const s = await run(
    Service.make(
      serviceDeps({
        modality: "stt",
        catalog: cat,
        store,
        memory: mem,
        config: () => cfg,
        gate,
        modelsDir,
        host: "127.0.0.1",
        port: await freePort(),
        binaries: { "whisper-server": ensureFakeBackend() },
        activate: (kind, id) => Effect.sync(() => void activated.push(`${kind}:${id}`)),
        ...deps
      })
    ).pipe(Effect.provide(logs))
  )
  cleanups.push(async () => {
    await Effect.runPromise(s.close().pipe(Effect.provide(Logger.layer([]))))
    await Effect.runPromise(store.close)
  })
  return { s, store, cfg, activated, dir }
}

/** As newLoggedService: activation updates the configuration as the gateway's does. */
export const newLoggedService = (host: StepHost, deps: Partial<ServiceDeps>, logs: Layer.Layer<never>) => {
  const holder: { cfg?: Config } = {}
  return newTestService(
    controller(host),
    {
      activate: (kind, id) =>
        Effect.sync(() => {
          holder.cfg!.active[kind] = id
        }),
      ...deps
    },
    logs
  ).then((f) => {
    holder.cfg = f.cfg
    return f
  })
}

export const MISSING_IMAGE = "realvis-xl-v5.0"
export const SD_BACKEND = "stable-diffusion.cpp-metal"

interface Golden {
  readonly capacityBytes: number
  readonly gpuWorkingSetBytes: number
  readonly reserveBytes: number
  readonly residents: Readonly<Record<string, Demand>>
  readonly models: ReadonlyArray<{
    readonly modelId: string
    readonly kind: string
    readonly demand: Demand
    readonly verdicts: ReadonlyArray<{ readonly availableBytes: number; readonly verdict: string }>
  }>
}

export const mediaAdmissionGolden = (): Golden =>
  JSON.parse(fs.readFileSync(join(import.meta.dir, "../../../internal/runtime/testdata/media-admission.json"), "utf8"))

/** The least available memory at which TS admits MISSING_IMAGE (reserve + demand). */
export const missingImageBoundary = (): number => {
  const g = mediaAdmissionGolden()
  const m = g.models.find((x) => x.modelId === MISSING_IMAGE)
  if (m === undefined) throw new Error(`the golden lacks ${MISSING_IMAGE}`)
  return g.reserveBytes + m.demand.unifiedBytes
}

export interface ImageFixture extends ServiceFixture {
  readonly mem: Controller
}

/** newMissingImageService: image with MISSING_IMAGE selected and its files absent. */
export const newMissingImageService = async (
  host: StepHost,
  recovery?: { readonly settleTimeoutMs?: number; readonly settleIntervalMs?: number },
  logs: Layer.Layer<never> = Logger.layer([])
): Promise<ImageFixture & { readonly recovery: IdleRecovery | undefined }> => {
  const cat = await catalog()
  const spec = cat.byId(MISSING_IMAGE)
  if (spec === undefined || spec.imageRuntime !== undefined) {
    throw new Error(`${MISSING_IMAGE} must be a catalog image model without an imageRuntime profile`)
  }
  const dir = tempDir()
  const store = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
  const modelsDir = join(dir, "models", "image")
  fs.mkdirSync(modelsDir, { recursive: true, mode: 0o700 })
  const mem = controller(host)
  let rec: IdleRecovery | undefined
  if (recovery !== undefined) {
    rec = new IdleRecovery(mem)
    rec.settleTimeoutMs = recovery.settleTimeoutMs ?? 0
    rec.settleIntervalMs = recovery.settleIntervalMs ?? 0
  }
  const sd = loadSync("").get(SD_BACKEND)!
  const gate: Gate = () => {
    const v = variant({ id: "default" })
    const m = model({ id: MISSING_IMAGE, tasks: ["image"], variants: [v] })
    return Effect.succeed({
      target: {
        modelId: MISSING_IMAGE,
        model: m,
        variant: v,
        backend: sd,
        dir: modelsDir,
        manual: false,
        imported: false
      }
    })
  }
  const activated: Array<string> = []
  const cfg: Config = { ...emptyConfig(), active: {}, selected: { image: [MISSING_IMAGE] } }
  const s = await run(
    Service.make(
      serviceDeps({
        modality: "image",
        catalog: cat,
        store,
        memory: mem,
        config: () => cfg,
        gate,
        modelsDir,
        host: "127.0.0.1",
        port: await freePort(),
        recovery: rec,
        activate: (kind, id) => Effect.sync(() => void activated.push(`${kind}:${id}`))
      })
    ).pipe(Effect.provide(logs))
  )
  cleanups.push(async () => {
    await Effect.runPromise(s.close().pipe(Effect.provide(Logger.layer([]))))
    await Effect.runPromise(store.close)
  })
  return { s, store, cfg, activated, dir, mem, recovery: rec }
}

/** An idle runtime of another modality holding a resident reservation; stopping it returns its memory. */
export class FakePeer implements IdlePeer {
  claimed = false
  stopped = false
  freed: number
  private constructor(
    readonly id: string,
    private readonly host: StepHost,
    private readonly res: { release(): void },
    readonly bytes: number,
    readonly isIdle: boolean
  ) {
    this.freed = bytes
  }

  static async make(mem: Controller, host: StepHost, id: string, bytes: number, idle: boolean): Promise<FakePeer> {
    const res = await Effect.runPromise(
      mem.reserve(id, { unifiedBytes: bytes, hostBytes: bytes, acceleratorBytes: bytes, confidence: "measured" })
    )
    res.materialize(4242)
    return new FakePeer(id, host, res, bytes, idle)
  }

  runtimeId(): string {
    return this.id
  }
  claimIdle(): boolean {
    if (!this.isIdle || this.stopped) return false
    this.claimed = true
    return true
  }
  stopClaimed(): Effect.Effect<void> {
    return Effect.sync(() => {
      this.stopped = true
      this.res.release()
      this.host.avail += this.freed
    })
  }
  unclaim(): void {
    this.claimed = false
  }
  idle(): boolean {
    return this.isIdle && !this.stopped && !this.claimed
  }
  emergencyStop(_: RuntimeFailure): Effect.Effect<void> {
    return Effect.sync(() => {
      if (!this.stopped) {
        this.stopped = true
        this.res.release()
        this.host.avail += this.freed
      }
    })
  }
}

export const tryAcquire = (s: Service, id: string) => run(Effect.result(s.acquire(id)))

/** Starts an acquire in the background; released resolves with its error (or undefined) after a release. */
export const acquireLater = (s: Service, id: string) => {
  const fiber = Effect.runFork(Effect.result(s.acquire(id)).pipe(Effect.provide(services)))
  const result = Effect.runPromise(Fiber.await(fiber)).then((e): Result.Result<ServiceLease, RuntimeFailure> =>
    Exit.isSuccess(e) ? e.value : Result.fail(failure("interrupted"))
  )
  return {
    fiber,
    result,
    released: result.then((r) => {
      if (Result.isSuccess(r)) {
        r.success.release()
        return undefined
      }
      return r.failure
    })
  }
}

export { GIB }
