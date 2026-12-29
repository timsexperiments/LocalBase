// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where placement gets its inputs while serving: the stored choice for this device, and this
 * machine's platform, free VRAM and system headroom.
 */
import { Cache, Effect, Exit, Result } from "effect"
import { spawnSync } from "node:child_process"
import * as ChildEnv from "../childenv/childenv.ts"
import type { Controller } from "../memory/controller.ts"
import { hostGpus } from "../memory/host.ts"
import { spawner } from "../memory/process.ts"
import { type GPUMemory, gpuMemoryNowWith, plannedGpu } from "../memory/specs.ts"
import { AUTO, CPU_ONLY, type Device, DISCRETE, type Request, UNIFIED } from "../placement/placement.ts"
import type { Store } from "../store/handle.ts"
import { resolveBinary } from "./binaries.ts"
import { seesGpu } from "./gpuPin.ts"
import type { PlacementSource } from "./llm.ts"
import { cpuOnlyBackend, gpuAccelerator, type Target } from "./target.ts"
import type { ChildProcessSpawner } from "effect/process"

export interface HostPlacementOptions {
  readonly store: Pick<Store, "placement"> | undefined
  readonly deviceId: string
  readonly memory: Controller | undefined
  /** Replaces detection (tests). */
  readonly platform?: string | undefined
  readonly runtimesDir: string
  /** The person's own llama-server, or "". */
  readonly llamaServer: string
}

/** A driver may be installed, or come up, while LocalBase runs. */
const ASK_AGAIN_AFTER = "1 minute"

/** What a program prints for --help. */
export const helpText = (bin: string): string => {
  const r = spawnSync(bin, ["--help"], { timeout: 5000, env: ChildEnv.inherited(), encoding: "utf8" })
  return `${r.stdout ?? ""}${r.stderr ?? ""}`
}

/** The installed llama-server: `own` when it names one; undefined when there is none. */
const installedLlamaServer = (runtimesDir: string, own: string): string | undefined => {
  const bin = own !== "" ? own : resolveBinary(runtimesDir, "llama-server")
  return typeof bin === "string" ? bin : undefined
}

/** The GPU models would be planned for, when the installed llama-server can't use it. */
export const unusableGpu = Effect.fnUntraced(function* (
  engine: Pick<HostPlacementOptions, "runtimesDir" | "llamaServer">,
  gpus: ReadonlyArray<GPUMemory>
) {
  const gpu = plannedGpu(gpus)
  const bin = installedLlamaServer(engine.runtimesDir, engine.llamaServer)
  if (gpu === undefined || bin === undefined) return undefined
  return (yield* seesGpu(bin, gpus, gpu)) === false ? gpu : undefined
})

export const hostPlacement = (
  o: HostPlacementOptions
): Effect.Effect<PlacementSource, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const ctx = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
    // Asked once per program: a custom backend's help does not change while this source lives.
    const help = yield* Cache.make({ capacity: 64, lookup: (bin: string) => Effect.sync(() => helpText(bin)) })
    const sp = yield* spawner
    const gpusNow = o.memory === undefined ? gpuMemoryNowWith(sp) : hostGpus(o.memory.host, sp)
    const sees = yield* Cache.makeWith(
      (bin: string) =>
        Effect.flatMap(gpusNow, (gpus) => {
          const gpu = plannedGpu(gpus)
          return gpu === undefined ? Effect.undefined : seesGpu(bin, gpus, gpu)
        }).pipe(Effect.provideContext(ctx)),
      {
        capacity: 64,
        timeToLive: (seen) => (Exit.isSuccess(seen) && seen.value === true ? "Infinity" : ASK_AGAIN_AFTER)
      }
    )
    /** The program that runs t, when it lists the GPUs it can use and is installed. */
    const listsGpus = (t: Target | undefined): string | undefined => {
      if (t !== undefined && (t.backend.adapter !== "llama-server/v1" || gpuAccelerator(t) !== "vulkan"))
        return undefined
      return installedLlamaServer(o.runtimesDir, t?.backend.launch?.command || o.llamaServer)
    }
    let told = false
    const unusable = Effect.fnUntraced(function* (t: Target | undefined, gpu: GPUMemory) {
      const bin = listsGpus(t)
      if (bin === undefined) return false
      if ((yield* Cache.get(sees, bin)) !== false) return false
      if (!told) {
        told = true
        yield* Effect.logWarning(
          `${gpu.name} can't be used for chat and embedding models, so they run on the CPU. To use it, install NVIDIA's Vulkan driver, then restart LocalBase.`
        ).pipe(Effect.annotateLogs({ event: "runtime.gpu-not-usable", gpu_index: gpu.index }))
      }
      return true
    })
    return {
      request: (modelId) =>
        o.store === undefined
          ? Effect.succeed({ mode: AUTO })
          : Effect.map(Effect.result(o.store.placement(modelId, o.deviceId)), (r): Request => {
              const p = Result.isSuccess(r) ? r.success : undefined
              if (p === undefined) return { mode: AUTO }
              return { mode: p.mode, gpuLayers: p.gpuLayers ?? 0, cpuMoeLayers: p.cpuMoeLayers ?? 0 }
            }),
      device: (t: Target | undefined) =>
        Effect.gen(function* () {
          const d: { -readonly [K in keyof Device]: Device[K] } = {
            platform: "",
            gpuLayers: true,
            cpuMoe: true,
            hostAvailable: 2 ** 62
          }
          if (o.memory?.bypass === true) d.ignoreMemory = true
          else if (o.memory !== undefined) {
            const room = yield* o.memory.headroom(["llm"])
            if (room >= 0) {
              d.hostAvailable = room
              d.keptBytes = o.memory.reserveBytes()
              d.capacityBytes = o.memory.topology().systemCapacity
            }
          }
          let cpuOnly = false
          if (t !== undefined) {
            cpuOnly = cpuOnlyBackend(t.backend)
            const command = t.backend.launch?.command ?? ""
            if (command !== "") {
              const text = yield* Cache.get(help, command)
              d.cpuMoe = text.includes("--n-cpu-moe")
              d.noLogVerbosity = !text.includes("--verbosity")
            }
          }
          let platform = o.platform ?? ""
          if (platform === "" && process.platform === "darwin" && process.arch === "arm64") platform = UNIFIED
          if (cpuOnly) {
            d.platform = CPU_ONLY
            d.gpuLayers = false
          } else if (platform === UNIFIED) d.platform = UNIFIED
          else {
            const gpu = plannedGpu(yield* gpusNow)
            if (gpu === undefined) {
              d.platform = CPU_ONLY
              d.gpuLayers = false
            } else if (yield* unusable(t, gpu)) {
              d.platform = CPU_ONLY
              d.gpuLayers = false
              d.unusableGpu = gpu.name
            } else {
              d.platform = DISCRETE
              d.gpuIndex = gpu.index
              d.freeVram = gpu.freeBytes
            }
          }
          return d
        })
    } satisfies PlacementSource
  })
