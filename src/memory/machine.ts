// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a computer can give a model: the limits that admission goes by, and whether a model fits them. */
import { RESERVE_BYTES } from "../placement/placement.ts"
import { type Demand, GIB, systemBytes } from "./estimate.ts"
import type { HostProvider } from "./host.ts"

/** A pool reserve: max(percent of capacity, minimum GiB). */
export interface Reserve {
  readonly percent: number
  readonly minimumGB: number
}

/** The reserve in bytes for a pool of this capacity. */
export const reserveBytes = (r: Reserve, capacity: number): number =>
  Math.max(Math.ceil(r.minimumGB * GIB), Math.floor((capacity * r.percent) / 100))

/**
 * Where the system reports its own pressure, the reserve is a preference. As shares of it: what a
 * tight load must leave, below what idle models stop, and below what every model stops. The gaps
 * keep a tight load that uses a little more than planned from being stopped at once. The floors keep
 * a small reserve from shrinking to nothing; a reserve below a floor stays whole.
 */
interface TightLimit {
  readonly share: number
  readonly floor: number
}
export const TIGHT_KEPT: TightLimit = { share: 1 / 3, floor: 2 * GIB }
export const TIGHT_WARNING: TightLimit = { share: 1 / 4, floor: 1.5 * GIB }
export const TIGHT_CRITICAL: TightLimit = { share: 1 / 6, floor: GIB }

export const tightBytes = (reserve: number, { share, floor }: TightLimit): number =>
  Math.min(reserve, Math.max(floor, Math.trunc(reserve * share)))

/** How chat models are launched here. */
export interface ChatSettings {
  readonly ctxSize: number
  /** "auto" | "explicit" */
  readonly ctxMode: string
  /** "auto" | "1".."4" */
  readonly parallel: string
}

/** The computer a model's memory figures are for. */
export interface Machine {
  /** Whole GiB, rounded; 0 when not known. */
  readonly totalGb: number
  readonly unified: boolean
  readonly capacityBytes: number
  /** The most that models may use on the GPU at once; 0 when there is no such limit, or it isn't known. */
  readonly gpuLimitBytes: number
  /** What models can use of a GPU with memory of its own; 0 without one, or when it isn't known. */
  readonly ownGpuBytes: number
  /** What a usual load leaves free. */
  readonly reserveBytes: number
  /** What must stay free beside a load that may take from the reserve. */
  readonly leastFreeBytes: number
  readonly chat: ChatSettings
}

/** What must stay free beside a load that may take from this reserve. */
export const leastFreeBytes = (host: Pick<HostProvider, "reportsPressure">, reserve: number): number =>
  host.reportsPressure === true ? tightBytes(reserve, TIGHT_KEPT) : reserve

export const machineFor = (
  host: Pick<HostProvider, "topology" | "reportsPressure">,
  system: Reserve,
  chat: ChatSettings,
  gpuTotalBytes = 0
): Machine => {
  const { systemCapacity, unified, gpuWorkingSetBytes } = host.topology()
  const reserve = reserveBytes(system, systemCapacity)
  return {
    totalGb: Math.round(systemCapacity / GIB),
    unified,
    capacityBytes: systemCapacity,
    gpuLimitBytes: unified ? gpuWorkingSetBytes : 0,
    ownGpuBytes: unified ? 0 : Math.max(0, gpuTotalBytes - RESERVE_BYTES),
    reserveBytes: reserve,
    leastFreeBytes: leastFreeBytes(host, reserve),
    chat
  }
}

/** The machine as this configuration loads models on it. */
export const machineOn = (
  host: Parameters<typeof machineFor>[0],
  c: ChatSettings & { readonly systemReserve: { readonly percent: number; readonly minimumGb: number } },
  gpuTotalBytes = 0
): Machine =>
  machineFor(host, { percent: c.systemReserve.percent, minimumGB: c.systemReserve.minimumGb }, c, gpuTotalBytes)

type Limits = Pick<Machine, "unified" | "capacityBytes" | "gpuLimitBytes" | "leastFreeBytes">

/** The limit that refuses this demand even with nothing else running, if one does. */
export const refusedForGood = (m: Limits, d: Demand): "gpu" | "memory" | undefined => {
  if (m.gpuLimitBytes > 0 && d.acceleratorBytes > m.gpuLimitBytes) return "gpu"
  return m.capacityBytes > 0 && systemBytes(d, m.unified) > Math.max(0, m.capacityBytes - m.leastFreeBytes)
    ? "memory"
    : undefined
}

/**
 * fits: its usual load fits beside the whole reserve. tight: only a smaller load does, or one that takes from
 * the reserve. unlikely: it needs more free than a computer in use has. wont-fit: every load is refused for good.
 */
export const VERDICTS = ["fits", "tight", "unlikely", "wont-fit"] as const
export type Verdict = (typeof VERDICTS)[number]

/** The verdicts of a model that a request can be expected to load. */
export const loadable = (verdict: string): boolean => verdict === "fits" || verdict === "tight"

/** What the system and its own apps are taken to hold at least. A judgement: LocalBase can't know it. */
const SYSTEM_HOLDS = 3 * GIB

/** Whether a model can load here, and what its smallest load needs. */
export interface Room {
  readonly verdict: Verdict
  /** The free system memory its smallest load needs, with what must stay free. */
  readonly freeNeededBytes: number
  /** The limit that refuses even that load, for good. */
  readonly refused: "gpu" | "memory" | undefined
}

/**
 * The room for a model with these loads, largest first. A GPU with memory of its own holds what it can of a chat
 * model, and system memory the rest. It must hold all that any other model asks of it.
 */
export const roomFor = (m: Machine, loads: readonly [Demand, ...ReadonlyArray<Demand>], chat: boolean): Room => {
  const here = (d: Demand): Demand => (chat ? { ...d, hostBytes: Math.max(0, d.hostBytes - m.ownGpuBytes) } : d)
  const refusal = (d: Demand) =>
    !chat && m.ownGpuBytes > 0 && d.acceleratorBytes > m.ownGpuBytes ? "gpu" : refusedForGood(m, d)
  const asks = (d: Demand) => systemBytes(d, m.unified)
  const usual = here(loads[0])
  const least = loads.map(here).reduce((a, b) => (asks(b) < asks(a) ? b : a))
  const freeNeededBytes = asks(least) + m.leastFreeBytes
  const refused = refusal(least)
  const usable = m.capacityBytes - SYSTEM_HOLDS
  const verdict = (): Verdict => {
    if (refused !== undefined) return "wont-fit"
    if (refusal(usual) === undefined && asks(usual) + m.reserveBytes <= usable) return "fits"
    return freeNeededBytes <= usable ? "tight" : "unlikely"
  }
  return { verdict: verdict(), freeNeededBytes, refused }
}
