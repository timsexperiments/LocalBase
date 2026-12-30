// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which backend would run a catalog model on this computer, for a root that may not exist yet. */
import { Effect } from "effect"
import { load as loadBackends, type Registry } from "../backends/definition.ts"
import { UNKNOWN } from "../backends/detect.ts"
import { deviceId, type Host, MISSING, newHost, probeAccelerators } from "../backends/host.ts"
import { recommend } from "../backends/routing.ts"
import type { Spec } from "../catalog/spec.ts"
import type { RunsOn } from "../memory/machine.ts"
import { fromSpec } from "../models/fromSpec.ts"
import { complete } from "../models/inspect.ts"
import type { Root } from "../root/root.ts"
import { ownPrograms } from "../runtime/binaries.ts"
import { cpuOnlyBackend } from "../runtime/target.ts"
import type { Store } from "../store/handle.ts"
import { catalogEntry, inspectEntry, installState, packaged, selectionOf } from "./library.ts"

export interface DeviceBackend {
  readonly backendId: string
  /** unknown: only the downloaded files will tell. */
  readonly runs: "yes" | "no" | "unknown"
  /** Its build has no GPU support. */
  readonly cpuOnly: boolean
}

const answer = (backendId: string, runs: DeviceBackend["runs"], cpuOnly = false): DeviceBackend => ({
  backendId,
  runs,
  cpuOnly
})

/** The root's backends and this computer as detection sees it. */
export const thisDevice = Effect.fnUntraced(function* (root: Root) {
  const registry = yield* loadBackends(root.dir)
  const programs = yield* ownPrograms
  const accelerators = yield* probeAccelerators({})
  return { registry, host: newHost(accelerators, registry, installState(root.runtimesDir, programs), packaged) }
})

/** The backend LocalBase picks for a model on this device, whatever a person chose for it. */
export const pickedBackend =
  (registry: Registry, host: Host) =>
  (s: Spec): RunsOn | undefined => {
    const backend = registry.get(recommend(registry, fromSpec(s), host).backendId)
    return backend === undefined ? undefined : { backendId: backend.id, cpuOnly: cpuOnlyBackend(backend) }
  }

export const deviceBackends = Effect.fnUntraced(function* (root: Root, store: Store | undefined) {
  const device = { ...(yield* thisDevice(root)), store, deviceId: yield* deviceId({}) }
  return Effect.fnUntraced(function* (s: Spec) {
    const entry = catalogEntry(root, s)
    // An install replaces damaged files, so only what can be read counts.
    const readable = new Map([...inspectEntry(entry)].filter(([, { problems }]) => problems.length === 0))
    const { backendId, unavailable, recommendation } = yield* selectionOf(device, entry, readable)
    if (unavailable) return answer("", "no")
    if (backendId !== "") {
      const backend = device.registry.get(backendId)
      return answer(backendId, "yes", backend !== undefined && cpuOnlyBackend(backend))
    }
    const installed = readable.size > 0 && [...readable.values()].every(complete)
    const mayRun = recommendation.options.some(
      ({ rating, drops, install }) => rating === UNKNOWN && drops.length === 0 && install !== MISSING
    )
    return answer("", !installed && mayRun ? "unknown" : "no")
  })
})
