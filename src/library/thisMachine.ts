// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What this computer can give a model, for a command that runs without the gateway. */
import { Effect } from "effect"
import { hostGpus, type HostProvider, probeGpuWorkingSet } from "../memory/host.ts"
import { machineOn } from "../memory/machine.ts"
import { spawner } from "../memory/process.ts"
import { type GPUMemory, plannedGpu } from "../memory/specs.ts"
import type { Root } from "../root/root.ts"
import { resolveBinary } from "../runtime/binaries.ts"
import { pickedBackend, thisDevice } from "./deviceBackends.ts"

/**
 * Asks the managed llama-server for a Mac's GPU limit, and from then on the host's topology has it. undefined, and the
 * assumed limit stays, before that program is installed, when it can't tell, and on other systems.
 */
export const readGpuLimit = (host: HostProvider, runtimesDir: string) =>
  Effect.suspend(() => {
    const bin = resolveBinary(runtimesDir, "llama-server")
    if (typeof bin !== "string") return Effect.succeed(undefined)
    return Effect.timeoutOrElse(probeGpuWorkingSet(host, bin), {
      duration: "5 seconds",
      orElse: () => Effect.succeed(undefined)
    })
  })

/** The machine as this configuration loads models on it, with this GPU. */
export const machineWith = Effect.fnUntraced(function* (
  host: HostProvider,
  root: Root,
  settings: Parameters<typeof machineOn>[1],
  gpu: GPUMemory | undefined
) {
  // With unified memory a model needs the same whatever runs it.
  if (host.topology().unified) return machineOn(host, settings)
  const device = yield* thisDevice(root)
  return machineOn(host, settings, gpu?.totalBytes, pickedBackend(device.registry, device.host))
})

/** The machine as this configuration loads models on it. */
export const thisMachine = Effect.fnUntraced(function* (
  host: HostProvider,
  root: Root,
  settings: Parameters<typeof machineOn>[1]
) {
  yield* readGpuLimit(host, root.runtimesDir)
  const gpu = host.topology().unified ? undefined : plannedGpu(yield* hostGpus(host, yield* spawner))
  return yield* machineWith(host, root, settings, gpu)
})
