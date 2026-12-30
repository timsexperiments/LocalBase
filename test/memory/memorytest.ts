// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Memory test hosts, controllers over them, and demands. */
import { Effect } from "effect"
import { LOAD_DEFAULTS } from "../../src/conf/conf.ts"
import { Controller } from "../../src/memory/controller.ts"
import { machineOn, type Reserve } from "../../src/memory/machine.ts"
import { type Demand, GIB } from "../../src/memory/estimate.ts"
import { appleWorkingSetHeuristic, type HostProvider, type Snapshot, type Topology } from "../../src/memory/host.ts"

/** A host with fixed topology and an available figure that tests change; -1 is unavailable. */
export class FakeHost implements HostProvider {
  constructor(
    public topo: Topology,
    public avail: number
  ) {}
  topology = (): Topology => this.topo
  snapshot: Effect.Effect<Snapshot> = Effect.sync(() =>
    this.avail < 0 ? { available: -1, pressure: "unknown" } : { available: this.avail, pressure: "normal" }
  )
}

/** A host whose footprints are what measure says; undefined measures nothing. */
export const measured = (
  h: HostProvider,
  measure: { fn: ((pid: number) => number | undefined) | undefined }
): HostProvider => ({
  topology: () => h.topology(),
  snapshot: Effect.suspend(() => h.snapshot),
  footprint: (pid) => Effect.sync(() => measure.fn?.(pid))
})

export const demand = (gb: number): Demand => {
  const b = Math.trunc(gb * GIB)
  return { unifiedBytes: b, hostBytes: b, acceleratorBytes: b, confidence: "measured" }
}

export const RESERVE: Reserve = { percent: 15, minimumGB: 8 }

/** A controller over a host without an NVIDIA GPU, without spawning anything. */
export const controllerOf = (h: HostProvider, reserve: Reserve = RESERVE, bypass = false): Controller =>
  new Controller({
    host: h,
    system: reserve,
    bypass,
    sampler: h.footprint ?? (() => Effect.succeed(undefined)),
    nvidia: () => false
  })

/** A unified host of 64 GiB, 52 GiB for the GPU, and its controller, which reserves 9.6 GiB. */
export const unified = (availableGiB: number, topology: Partial<Topology> = {}) => {
  const topo = { unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 52 * GIB, ...topology }
  const h = new FakeHost(topo, Math.trunc(availableGiB * GIB))
  const measure: Parameters<typeof measured>[1] = { fn: undefined }
  return { h, measure, c: controllerOf(measured(h, measure)) }
}

/** A Mac of this size with the default settings, and the GPU limit LocalBase assumes or this one. */
export const mac = (gib: number, gpuLimit = appleWorkingSetHeuristic(gib * GIB)) =>
  machineOn(
    {
      topology: () => ({ unified: true, systemCapacity: gib * GIB, gpuWorkingSetBytes: gpuLimit }),
      reportsPressure: true
    },
    LOAD_DEFAULTS
  )

/** A computer with this much system memory, and a GPU with its own when gpuGib is given. */
export const pc = (gib: number, gpuGib = 0) =>
  machineOn(
    { topology: () => ({ unified: false, systemCapacity: gib * GIB, gpuWorkingSetBytes: 0 }) },
    LOAD_DEFAULTS,
    gpuGib * GIB
  )
