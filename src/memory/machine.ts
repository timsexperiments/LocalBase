// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a computer can give a model: the limits that admission goes by, and whether a model fits them. */
import type { Spec } from "../catalog/spec.ts"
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

/** Without the system's own reading, memory counts as short below this many reserves, and nothing loads. */
export const WARNING_RESERVE_MULTIPLIER = 1.25

/** How chat models are launched here. */
export interface ChatSettings {
  readonly ctxSize: number
  /** "auto" | "explicit" */
  readonly ctxMode: string
  /** "auto" | "1".."4" */
  readonly parallel: string
}

/** The backend that runs a model here. */
export interface RunsOn {
  readonly backendId: string
  /** Its build has no GPU support. */
  readonly cpuOnly: boolean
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
  /** What must be free before any load, however small; 0 where the system reports its own pressure. */
  readonly floorBytes: number
  readonly chat: ChatSettings
  /** The backend that would run a model; undefined when that isn't known. */
  readonly backendOf: (s: Spec) => RunsOn | undefined
}

/** What must stay free beside a load that may take from this reserve. */
export const leastFreeBytes = (host: Pick<HostProvider, "reportsPressure">, reserve: number): number =>
  host.reportsPressure === true ? tightBytes(reserve, TIGHT_KEPT) : reserve

export const machineFor = (
  host: Pick<HostProvider, "topology" | "reportsPressure">,
  system: Reserve,
  chat: ChatSettings,
  gpuTotalBytes = 0,
  backendOf: Machine["backendOf"] = () => undefined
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
    floorBytes: host.reportsPressure === true ? 0 : Math.ceil(reserve * WARNING_RESERVE_MULTIPLIER),
    chat,
    backendOf
  }
}

/** The machine as this configuration loads models on it. */
export const machineOn = (
  host: Parameters<typeof machineFor>[0],
  c: ChatSettings & { readonly systemReserve: { readonly percent: number; readonly minimumGb: number } },
  gpuTotalBytes = 0,
  backendOf?: Machine["backendOf"]
): Machine =>
  machineFor(
    host,
    { percent: c.systemReserve.percent, minimumGB: c.systemReserve.minimumGb },
    c,
    gpuTotalBytes,
    backendOf
  )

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
 * the reserve. unlikely: it needs more free than a computer in use has, or more than the graphics card holds.
 * wont-fit: every load is refused for good.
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
  /** It is planned to need more than a GPU with its own memory holds. Admission doesn't check that. */
  readonly exceedsGpu: boolean
}

/**
 * The room for a model with these loads, largest first. A chat model can run partly on the CPU, so a GPU with memory
 * of its own needn't hold it. Admission counts all of a chat model against system memory, whatever the GPU holds.
 */
export const roomFor = (m: Machine, loads: readonly [Demand, ...ReadonlyArray<Demand>], chat: boolean): Room => {
  const asks = (d: Demand) => systemBytes(d, m.unified)
  const free = (d: Demand, kept: number) => Math.max(asks(d) + kept, m.floorBytes)
  const usual = loads[0]
  const least = loads.reduce((a, b) => (asks(b) < asks(a) ? b : a))
  const freeNeededBytes = free(least, m.leastFreeBytes)
  const tooMuch = m.capacityBytes > 0 && freeNeededBytes > m.capacityBytes ? "memory" : undefined
  const refused = refusedForGood(m, least) ?? tooMuch
  const exceedsGpu = !chat && m.ownGpuBytes > 0 && least.acceleratorBytes > m.ownGpuBytes
  // Without a figure for the computer's memory, nothing is known to be too big for it.
  const usable = m.capacityBytes > 0 ? m.capacityBytes - SYSTEM_HOLDS : Infinity
  const verdict = (): Verdict => {
    if (refused !== undefined) return "wont-fit"
    if (exceedsGpu) return "unlikely"
    if (refusedForGood(m, usual) === undefined && free(usual, m.reserveBytes) <= usable) return "fits"
    return freeNeededBytes <= usable ? "tight" : "unlikely"
  }
  return { verdict: verdict(), freeNeededBytes, refused, exceedsGpu }
}
