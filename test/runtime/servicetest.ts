// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Media runtimes: stt over two models served by the fake backend, and image whose model's files are missing. */
import { Effect, Layer, Logger } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadSync } from "../../src/backends/definition.ts"
import type { Controller } from "../../src/memory/controller.ts"
import type { Demand } from "../../src/memory/estimate.ts"
import { artifact, model, ROLE_WEIGHTS, variant } from "../../src/models/model.ts"
import { ModelNotFoundError } from "../../src/runtime/errors.ts"
import { type IdlePeer, IdleRecovery } from "../../src/runtime/recovery.ts"
import { Service, serviceDeps, type ServiceDeps } from "../../src/runtime/service.ts"
import type { Target } from "../../src/runtime/target.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import { openStore } from "../effects.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { afterTest } from "../tempDirs.ts"
import { catalog, controller, freePort, run, StepHost, tempDir } from "./llmtest.ts"

type Modality = ServiceDeps["modality"]

/** A media runtime with its own root and store. Activation updates its configuration, as the gateway's does. */
const newMediaService = async (
  modality: Modality,
  targetOf: (modelId: string, modelsDir: string) => Target | undefined,
  selected: ReadonlyArray<string>,
  active: string | undefined,
  mem: Controller,
  deps: Partial<ServiceDeps>,
  logs: Layer.Layer<never> = Logger.layer([])
) => {
  const dir = tempDir()
  const modelsDir = join(dir, "models", modality)
  fs.mkdirSync(modelsDir, { recursive: true, mode: 0o700 })
  const store = await openStore(dir)
  const cfg: Config = {
    ...emptyConfig(),
    active: active === undefined ? {} : { [modality]: active },
    selected: { [modality]: [...selected] }
  }
  const defaults: Parameters<typeof serviceDeps>[0] = {
    ...{ modality, catalog: await catalog(), store, memory: mem, modelsDir, rootDir: dir },
    ...{ config: () => cfg, host: "127.0.0.1", port: freePort() },
    gate: (id) => {
      const target = targetOf(id, modelsDir)
      return target === undefined ? Effect.fail(new ModelNotFoundError()) : Effect.succeed({ target })
    },
    activate: (kind, id) => Effect.sync(() => void (cfg.active[kind] = id))
  }
  const s = await run(Service.make(serviceDeps({ ...defaults, ...deps })).pipe(Effect.provide(logs)))
  afterTest(() => run(s.close()))
  return { s, store, cfg, dir, mem }
}

/** Models "a" and "b", "a" active. */
export const newTestService = (
  mem: Controller = controller(new StepHost(50)),
  deps: Partial<ServiceDeps> = {},
  logs?: Layer.Layer<never>
) => {
  const whisper = loadSync("").get("whisper.cpp-metal")!
  const backend: Target["backend"] = { ...whisper, platforms: [{ os: "*", arch: "*", accelerator: "cpu" }] }
  const targetOf = (id: string, dir: string): Target | undefined => {
    if (id !== "a" && id !== "b") return undefined
    fs.writeFileSync(join(dir, `${id}.bin`), "ggml", { mode: 0o600 })
    const weights = artifact({ filename: `${id}.bin`, role: ROLE_WEIGHTS, required: true })
    const v = variant({ id: "v", artifacts: [weights] })
    const m = model({ id, tasks: ["transcription"], variants: [v] })
    return { modelId: id, model: m, variant: v, backend, dir, manual: false, imported: false }
  }
  const binaries = { "whisper-server": ensureFakeBackend() }
  return newMediaService("stt", targetOf, ["a", "b"], "a", mem, { binaries, ...deps }, logs)
}

export const MISSING_IMAGE = "juggernaut-xl-v9"
export const SD_BACKEND = "stable-diffusion.cpp-metal"

interface Recorded {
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

export const recordedMediaAdmission = (): Recorded =>
  JSON.parse(fs.readFileSync(join(import.meta.dir, "testdata/media-admission.json"), "utf8"))

/** The least available memory that admits MISSING_IMAGE (reserve + demand). */
export const missingImageBoundary = (): number => {
  const recorded = recordedMediaAdmission()
  return recorded.reserveBytes + recorded.models.find((m) => m.modelId === MISSING_IMAGE)!.demand.unifiedBytes
}

/** An image runtime with MISSING_IMAGE selected, its files absent, and idle recovery over its peers. */
export const newMissingImageService = async (availableBytes: number, settle = { timeoutMs: 0, intervalMs: 0 }) => {
  const host = new StepHost(0)
  host.avail = availableBytes
  const mem = controller(host)
  const recovery = new IdleRecovery(mem)
  recovery.settleTimeoutMs = settle.timeoutMs
  recovery.settleIntervalMs = settle.intervalMs
  const v = variant({ id: "default" })
  const targetOf = (_: string, dir: string): Target => ({
    ...{ modelId: MISSING_IMAGE, variant: v, backend: loadSync("").get(SD_BACKEND)!, dir },
    ...{ model: model({ id: MISSING_IMAGE, tasks: ["image"], variants: [v] }), manual: false, imported: false }
  })
  const f = await newMediaService("image", targetOf, [MISSING_IMAGE], undefined, mem, { recovery })
  const target = (await run(f.s.d.gate!(MISSING_IMAGE))).target!
  return { ...f, host, recovery, target, spec: f.s.d.catalog.byId(MISSING_IMAGE)! }
}

/** Adds an idle or busy runtime of another modality; stopping it gives `freed` back to the host. */
export const addPeer = async (
  f: { readonly mem: Controller; readonly host: StepHost; readonly recovery: IdleRecovery },
  id: string,
  bytes: number,
  { idle = true, freed = bytes } = {}
) => {
  const demand = { unifiedBytes: bytes, hostBytes: bytes, acceleratorBytes: bytes, confidence: "measured" }
  const reservation = await Effect.runPromise(f.mem.reserve(id, demand))
  reservation.materialize(4242)
  const state = { claimed: false, stopped: false }
  const stop = Effect.sync(() => {
    if (state.stopped) return
    state.stopped = true
    reservation.release()
    f.host.avail += freed
  })
  const peer: IdlePeer = {
    runtimeId: () => id,
    claimIdle: () => idle && !state.stopped && (state.claimed = true),
    stopClaimed: () => stop,
    unclaim: () => void (state.claimed = false),
    idle: () => idle && !state.stopped && !state.claimed,
    busy: () => !idle && !state.stopped,
    emergencyStop: () => stop
  }
  f.recovery.add(peer)
  return state
}
