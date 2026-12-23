// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where placement gets its inputs while serving: the stored choice for this device, and this
 * machine's platform, free VRAM and system headroom.
 */
import { Cache, Effect, Result } from "effect"
import { spawnSync } from "node:child_process"
import * as ChildEnv from "../childenv/childenv.ts"
import type { Controller } from "../memory/controller.ts"
import type { GPUMemory } from "../memory/specs.ts"
import { gpuMemoryNow, plannedGpu } from "../memory/specs.ts"
import { AUTO, CPU_ONLY, type Device, DISCRETE, type Request, UNIFIED } from "../placement/placement.ts"
import type { Store } from "../store/handle.ts"
import type { PlacementSource } from "./llm.ts"
import { cpuOnlyBackend, type Target } from "./target.ts"
import type { ChildProcessSpawner } from "effect/process"

export interface HostPlacementOptions {
  readonly store: Pick<Store, "placement"> | undefined
  readonly deviceId: string
  readonly memory: Controller | undefined
  /** Replaces detection (tests). */
  readonly platform?: string | undefined
  readonly gpus?: (() => Effect.Effect<ReadonlyArray<GPUMemory>>) | undefined
}

/** What a program prints for --help. */
export const helpText = (bin: string): string => {
  const r = spawnSync(bin, ["--help"], { timeout: 5000, env: ChildEnv.inherited(), encoding: "utf8" })
  return `${r.stdout ?? ""}${r.stderr ?? ""}`
}

export const hostPlacement = (
  o: HostPlacementOptions
): Effect.Effect<PlacementSource, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const ctx = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
    // Asked once per program: a custom backend's help does not change while this source lives.
    const help = yield* Cache.make({ capacity: 64, lookup: (bin: string) => Effect.sync(() => helpText(bin)) })
    const gpuNow = o.gpus ?? (() => gpuMemoryNow.pipe(Effect.provideContext(ctx)))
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
            const gpu = plannedGpu(yield* gpuNow())
            if (gpu === undefined) {
              d.platform = CPU_ONLY
              d.gpuLayers = false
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
