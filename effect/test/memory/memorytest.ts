// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The memory test hosts (internal/memory/memorytest and the memory package's own test hosts), and
 * running effects with Bun's services.
 */
import { BunServices } from "@effect/platform-bun"
import { Effect, Result } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { AdmissionError } from "../../src/memory/admission.ts"
import { Controller, type Reserve } from "../../src/memory/controller.ts"
import { type Demand, GIB } from "../../src/memory/estimate.ts"
import type { HostProvider, Snapshot, Topology } from "../../src/memory/host.ts"

/** Runs an effect with Bun's services. */
export const run = <A, E>(e: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>): Promise<A> =>
  Effect.runPromise(e.pipe(Effect.provide(BunServices.layer)))

/** The refusal's reason, another failure's message, or "" when it succeeded. */
export const reason = async <A, E>(
  e: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>
): Promise<string> => {
  const r = await run(Effect.result(e))
  if (Result.isSuccess(r)) return ""
  const err: unknown = r.failure
  return err instanceof AdmissionError ? err.reason : err instanceof Error ? err.message : String(err)
}

/** The failure of an effect, or undefined. */
export const failure = async <A, E>(
  e: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>
): Promise<E | undefined> => {
  const r = await run(Effect.result(e))
  return Result.isSuccess(r) ? undefined : r.failure
}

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

/**
 * A host whose processes are never measured (Go's memorytest.Unsampled): what a test checks is the
 * host's figures alone. It hides the host's NVIDIA answer, as Go's wrapper does.
 */
export const unsampled = (h: HostProvider): HostProvider => ({
  topology: () => h.topology(),
  snapshot: Effect.suspend(() => h.snapshot),
  footprint: () => Effect.succeed(undefined)
})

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

/** 64 GiB unified, reserve max(15%, 8 GiB) = 9.6 GiB. */
export const newTestController = async (avail: number): Promise<{ c: Controller; h: FakeHost }> => {
  const h = new FakeHost(
    { unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 52 * GIB },
    Math.trunc(avail * GIB)
  )
  return { c: await run(Controller.make(h, RESERVE, false)), h }
}

/** A controller over a host, sampler and NVIDIA answer fixed, without spawning anything. */
export const controllerOf = (h: HostProvider, reserve: Reserve = RESERVE, bypass = false): Controller =>
  new Controller({
    host: h,
    system: reserve,
    bypass,
    sampler: h.footprint ?? (() => Effect.succeed(undefined)),
    nvidia: h.nvidiaPresent ?? (() => false)
  })
