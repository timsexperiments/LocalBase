// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The gateway's LLM manager as a service, built from the serve settings, the catalog and a memory
 * controller over this host. It takes the root's gateway lock before anything else and only then
 * sweeps backends an earlier gateway left behind. A memory-pressure monitor runs for the layer's
 * life; closing the layer stops it, ends a load in flight, rejects the queue and stops the backend.
 */
import { Config, Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { totalmem } from "node:os"
import { deviceId } from "../backends/host.ts"
import { CatalogService } from "../catalog/service.ts"
import { GatewayConfig } from "../conf/GatewayConfig.ts"
import { Controller, type Reserve } from "../memory/controller.ts"
import { GIB } from "../memory/estimate.ts"
import { GPUPool } from "../memory/gpupool.ts"
import { type HostProvider, LAB_HOST_ENV, makeHostProvider, probeGpuWorkingSet } from "../memory/host.ts"
import { RESERVE_BYTES } from "../placement/placement.ts"
import { canonicalOrSelf } from "../root/canonical.ts"
import { lockScoped, ownerStateOf } from "../root/lock.ts"
import { Root } from "../root/root.ts"
import { loadConfig } from "../store/config.ts"
import * as modelChoices from "../store/modelChoices.ts"
import * as records from "../store/records.ts"
import { releaseBuild } from "../version/version.ts"
import { resolveBinary } from "./binaries.ts"
import { hostPlacement } from "./hostPlacement.ts"
import { settingsConfig } from "./launch.ts"
import { LLM, llmDeps, type StoreReads } from "./llm.ts"
import { PressureMonitor } from "./pressure.ts"
import { IdleRecovery } from "./recovery.ts"
import { sweepBackends } from "./survivors.ts"

const env = (name: string) => Config.String(name).pipe(Config.withDefault(""))

/**
 * Holds the root's gateway lock: kept when this process already owns it, else taken for the scope. A
 * root another live gateway serves fails here, before the sweep could touch its backends.
 */
const holdRootLock = Effect.fn("runtime.holdRootLock")(function* (rootDir: string, host: string, port: number) {
  const dir = yield* canonicalOrSelf(rootDir)
  const held = ownerStateOf(dir)
  if (held.state === "active" && held.owner?.pid === process.pid) return
  const serviceId = yield* env("LOCALBASE_SERVICE_ID")
  const serviceToken = yield* env("LOCALBASE_SERVICE_TOKEN")
  yield* lockScoped(new Root(dir), host, port, serviceId, serviceToken)
})

/**
 * Reads the GPU limit from Metal once the managed llama-server exists. A first run has no binary yet,
 * so the next switch tries again.
 */
const gpuProbe = (host: HostProvider, runtimesDir: string): Effect.Effect<void> => {
  let logged = false
  return Effect.suspend(() => {
    const bin = resolveBinary(runtimesDir, "llama-server")
    if (typeof bin !== "string") return Effect.void
    return probeGpuWorkingSet(host, bin).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.flatMap((v) => {
        if (v._tag === "None" || v.value === undefined || logged) return Effect.void
        logged = true
        return Effect.logInfo("Read the GPU memory limit from Metal.").pipe(
          Effect.annotateLogs({ event: "memory.gpu-limit", gpu_limit_bytes: v.value, source: "metal" })
        )
      }),
      Effect.ignore
    )
  })
}

export class LlmManager extends Context.Service<LlmManager, LLM>()("localbase/runtime/LlmManager") {
  static readonly layer = Layer.effect(
    LlmManager,
    Effect.gen(function* () {
      const settings = yield* GatewayConfig
      const catalog = yield* CatalogService
      const sql = yield* SqlClient.SqlClient
      const root = settings.paths.root
      // With the root's lock held, whatever an earlier gateway left running is not serving anyone:
      // it goes before this one starts backends on the same ports.
      yield* holdRootLock(root, settings.host, settings.port)
      yield* sweepBackends(root)
      // Admission: a launch's demand is reserved against this host's memory before it starts. The
      // reserve is the configured one.
      const stored = yield* loadConfig(sql).pipe(Effect.option)
      const reserve: Reserve =
        stored._tag === "Some"
          ? { percent: stored.value.systemReserve.percent, minimumGB: stored.value.systemReserve.minimumGb }
          : { percent: 15, minimumGB: 8 }
      const lab = releaseBuild() ? undefined : process.env[LAB_HOST_ENV]
      const host = yield* makeHostProvider(lab).pipe(Effect.orDie)
      const memory = yield* Controller.make(host, reserve, false)
      const recovery = new IdleRecovery(memory)
      // The database is query_only here, so the manager gets the store's reads, not the store.
      const reads: StoreReads = {
        observedPeaks: (modelId, sha) => records.observedPeaks(sql, modelId, sha),
        placement: (modelId, device) => modelChoices.placement(sql, modelId, device)
      }
      const placement = yield* hostPlacement({ store: reads, deviceId: yield* deviceId(), memory })
      const gpuPool = yield* GPUPool.make(RESERVE_BYTES)
      const probeGPU = gpuProbe(host, settings.paths.runtimes)
      yield* Effect.forkScoped(probeGPU)
      const cfg = settingsConfig(settings)
      if (stored._tag === "Some") cfg.defaultLlms = stored.value.defaultLlms
      const m = yield* LLM.make(
        llmDeps({
          root,
          modelsDir: settings.paths.llmModels,
          runtimesDir: settings.paths.runtimes,
          reads,
          catalog,
          memory,
          memoryGB: totalmem() / GIB,
          modelFileOverride: settings.llmModelFile ?? "",
          queueCapacity: settings.queue.capacity,
          queueTimeoutMs: settings.queue.timeoutMs,
          // $LOCALBASE_LLAMA_SERVER, else the managed pin, installed on first use.
          binary: settings.llamaServer ?? "",
          beforeSwitch: probeGPU,
          recovery,
          placement,
          gpuPool
        }),
        cfg
      )
      recovery.add(m)
      yield* Effect.addFinalizer(() => Effect.sync(() => m.stopLoads()).pipe(Effect.andThen(m.close())))
      // Memory pressure: runs until the layer closes (its finalizer runs before the one above).
      yield* Effect.forkScoped(new PressureMonitor(memory, recovery).run())
      return m
    })
  )
}
