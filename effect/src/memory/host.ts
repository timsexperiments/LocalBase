// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Host memory: the pools admission reasons about and one provider per OS. */
import { freemem, totalmem } from "node:os"
import { Config, Data, Effect, Option } from "effect"
import { readFileSync } from "node:fs"
import { cleanRecord } from "../childenv/childenv.ts"
import * as JsonCodec from "../models/json.ts"
import { trimWhitespace } from "../obs/otlpconfig.ts"
import { GIB, MIB } from "./estimate.ts"
import { output, type Spawner, spawner } from "./process.ts"
import { sysctlInt } from "./specs.ts"

/**
 * The memory pools admission reasons about: unified memory (Apple silicon) or a host-only pool
 * (Linux without a monitored GPU).
 */
export interface Topology {
  readonly unified: boolean
  readonly systemCapacity: number
  /** unified only; 0 = no cap known */
  readonly gpuWorkingSetBytes: number
}

/** One reading of available memory. available < 0 = unavailable. */
export interface Snapshot {
  readonly available: number
  /** normal | constrained | critical | unknown */
  readonly pressure: string
}

/** The unavailable reading. */
export const UNAVAILABLE: Snapshot = { available: -1, pressure: "unknown" }

/** Reads host memory. Tests use a fake. */
export interface HostProvider {
  readonly topology: () => Topology
  readonly snapshot: Effect.Effect<Snapshot>
  /** A host that measures its processes' footprints itself (tests use fixed figures). */
  readonly footprint?: (pid: number) => Effect.Effect<number | undefined>
  /** A host that says itself whether it has an NVIDIA GPU. */
  readonly nvidiaPresent?: () => boolean
}

// ---- darwin -------------------------------------------------------------------------------------

/** Chooses the GPU working-set limit; no probe replaces it. */
export const GPU_WORKING_SET_ENV = "LOCALBASE_GPU_WORKING_SET_GB"

/** ~2/3 of memory up to 36 GiB, ~3/4 above. */
export const appleWorkingSetHeuristic = (total: number): number => {
  if (total <= 0) return 0
  return total <= 36 * GIB ? Math.trunc((total * 2) / 3) : Math.trunc((total * 3) / 4)
}

const VM_STAT_PAGE_RE = /page size of (\d+) bytes/

const parseInt64 = (s: string): number | undefined => {
  if (!/^[+-]?\d+$/.test(s)) return undefined
  const n = BigInt(s)
  return n > 2n ** 63n - 1n || n < -(2n ** 63n) ? undefined : Number(n)
}

/** (free + speculative + inactive) pages times the page size. */
export const parseVMStat = (out: string): number | undefined => {
  const m = VM_STAT_PAGE_RE.exec(out)
  if (m === null) return undefined
  const page = parseInt64(m[1] ?? "") ?? 0
  let free = -1
  let inactive = -1
  let speculative = 0
  for (const line of out.split("\n")) {
    const colon = line.indexOf(":")
    if (colon < 0) continue
    let v = line.slice(colon + 1).trim()
    if (v.endsWith(".")) v = v.slice(0, -1)
    const n = parseInt64(v)
    if (n === undefined) continue
    switch (line.slice(0, colon).trim()) {
      case "Pages free":
        free = n
        break
      case "Pages inactive":
        inactive = n
        break
      case "Pages speculative":
        speculative = n
        break
    }
  }
  if (free < 0 || inactive < 0 || page <= 0) return undefined
  return (free + speculative + inactive) * page
}

const LIST_DEVICES_METAL_RE = /^\s*MTL\d+:.*\((\d+) MiB/m

/**
 * The Metal device's limit in bytes from llama-server's --list-devices, whose size is
 * MTLDevice.recommendedMaxWorkingSetSize in MiB: "  MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)".
 */
export const parseListDevices = (out: string): number | undefined => {
  const m = LIST_DEVICES_METAL_RE.exec(out)
  if (m === null) return undefined
  const mib = parseInt64(m[1] ?? "")
  if (mib === undefined || mib <= 0) return undefined
  return mib * MIB
}

/** The Mac's provider, from vm_stat. */
export class DarwinHost implements HostProvider {
  /** Metal's limit once read; 0 means the heuristic in the topology stands. */
  probed = 0
  readonly snapshot: Effect.Effect<Snapshot>

  constructor(
    private readonly topo: Topology,
    /** LOCALBASE_GPU_WORKING_SET_GB chose the limit, so no probe replaces it. */
    readonly pinned: boolean,
    readonly spawner: Spawner
  ) {
    this.snapshot = output(spawner, "/usr/bin/vm_stat", []).pipe(
      Effect.map((out) => {
        const avail = out === undefined ? undefined : parseVMStat(out)
        return avail === undefined ? UNAVAILABLE : { available: avail, pressure: "normal" }
      })
    )
  }

  topology(): Topology {
    return this.probed > 0 ? { ...this.topo, gpuWorkingSetBytes: this.probed } : this.topo
  }
}

/** A DarwinHost with this topology, using the spawner in context. */
export const darwinHost = (topo: Topology, pinned: boolean) =>
  Effect.map(spawner, (sp) => new DarwinHost(topo, pinned, sp))

/** The working-set override in bytes; 0 when unset or not a positive number of GiB. */
export const workingSetOverride = (raw: string): number => {
  const gib = Number(raw)
  return Number.isFinite(gib) && gib > 0 ? Math.trunc(gib * GIB) : 0
}

const newDarwinHost = Effect.fn("memory.newDarwinHost")(function* (sp: Spawner) {
  const total = yield* sysctlInt(sp, "hw.memsize")
  const raw = trimWhitespace(
    (yield* Config.option(Config.String(GPU_WORKING_SET_ENV)).pipe(
      Effect.orElseSucceed(() => Option.none<string>())
    )).pipe(Option.getOrElse(() => ""))
  )
  const override = workingSetOverride(raw)
  const pinned = override > 0
  const ws = pinned ? override : appleWorkingSetHeuristic(total)
  return new DarwinHost({ unified: true, systemCapacity: total, gpuWorkingSetBytes: ws }, pinned, sp)
})

/**
 * Resolution order: the environment override, this probe, then the heuristic. The program is asked
 * without the gateway's credentials.
 */
export const probeGpuWorkingSet = Effect.fn("memory.probeGpuWorkingSet")(function* (h: HostProvider, binary: string) {
  if (!(h instanceof DarwinHost) || h.pinned) return undefined
  if (h.probed > 0) return h.probed // read once
  const out = yield* output(h.spawner, binary, ["--list-devices"], { env: cleanRecord(process.env), combined: true })
  if (out === undefined) return undefined
  const v = parseListDevices(out)
  // A limit past all of memory is not a reading to believe.
  if (v === undefined || v > h.topology().systemCapacity) return undefined
  h.probed = v
  return v
})

// ---- linux --------------------------------------------------------------------------------------

/** A /proc/meminfo figure in bytes, or -1. */
export const meminfo = (key: string, text?: string): number => {
  let raw = text
  if (raw === undefined) {
    try {
      raw = readFileSync("/proc/meminfo", "utf8")
    } catch {
      return -1
    }
  }
  for (const line of raw.split("\n")) {
    const colon = line.indexOf(":")
    if (colon < 0 || line.slice(0, colon) !== key) continue
    const f = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/)
    if (f[0] !== undefined && f[0] !== "") return (parseInt64(f[0]) ?? 0) * 1024
  }
  return -1
}

/** Linux: a host-only pool, MemAvailable as the reading. */
export const linuxHost = (capacity: number): HostProvider => ({
  topology: () => ({ unified: false, systemCapacity: capacity, gpuWorkingSetBytes: 0 }),
  snapshot: Effect.sync(() => {
    const v = meminfo("MemAvailable")
    return v >= 0 ? { available: v, pressure: "normal" } : UNAVAILABLE
  })
})

// ---- the lab ------------------------------------------------------------------------------------

/** The reliability lab's host file: memory comes from the file, not the machine. */
export const LAB_HOST_ENV = "LOCALBASE_LAB_HOST_FILE"

export class LabHostError extends Data.TaggedError("LabHostError")<{ readonly message: string }> {}

interface LabHostFile {
  readonly capacityBytes: number
  readonly unified: boolean
  readonly gpuWorkingSetBytes: number
  readonly availableBytes: number
  readonly pressure: string
}

const labHostFile = JsonCodec.struct<LabHostFile>("labHostFile", "memory.labHostFile", {
  capacityBytes: JsonCodec.field(JsonCodec.int("int64")),
  unified: JsonCodec.field(JsonCodec.bool),
  gpuWorkingSetBytes: JsonCodec.field(JsonCodec.int("int64")),
  availableBytes: JsonCodec.field(JsonCodec.int("int64")),
  pressure: JsonCodec.field(JsonCodec.string)
})

/** Any syntax or type error makes the file unreadable. */
const readLabHost = (path: string): LabHostFile | string => {
  let bytes: Uint8Array
  try {
    bytes = readFileSync(path)
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  const { value, err } = JsonCodec.unmarshal(bytes, labHostFile)
  return err === undefined ? value : err.message
}

/**
 * The lab's host: topology read once, as on a real machine; availability on every sample. A file
 * that cannot be read later is an unavailable measurement; one that cannot be read now fails.
 */
export const labHost = (path: string): Effect.Effect<HostProvider, LabHostError> =>
  Effect.suspend(() => {
    const f = readLabHost(path)
    if (typeof f === "string") return Effect.fail(new LabHostError({ message: "lab host: " + f }))
    const topo: Topology = {
      unified: f.unified,
      systemCapacity: f.capacityBytes,
      gpuWorkingSetBytes: f.gpuWorkingSetBytes
    }
    return Effect.succeed({
      topology: () => topo,
      snapshot: Effect.sync(() => {
        const now = readLabHost(path)
        return typeof now === "string" ? UNAVAILABLE : { available: now.availableBytes, pressure: now.pressure }
      })
    })
  })

// ---- the host -----------------------------------------------------------------------------------

/** The provider for this OS. labHostFile is the lab build's host file. */
export const makeHostProvider = Effect.fn("memory.makeHostProvider")(function* (labHostFile?: string) {
  if (labHostFile !== undefined && labHostFile !== "") return yield* labHost(labHostFile)
  const sp = yield* spawner
  if (process.platform === "darwin") return yield* newDarwinHost(sp)
  if (process.platform === "win32")
    return {
      topology: () => ({ unified: false, systemCapacity: totalmem(), gpuWorkingSetBytes: 0 }),
      snapshot: Effect.sync(() => ({ available: freemem(), pressure: "normal" as const }))
    } satisfies HostProvider
  return linuxHost(Math.max(0, meminfo("MemTotal")))
})

// ---- footprints ---------------------------------------------------------------------------------

const FOOTPRINT_SIZE_RE = /([\d.]+)[\t\n\f\r ]*(B|KB|MB|GB|TB)\b/gi
const TOTAL_LINE_RE = /\bTOTAL[\t\n\f\r ]*$/
const FOOTPRINT_UNITS: Readonly<Record<string, number>> = { B: 1, KB: 2 ** 10, MB: 2 ** 20, GB: 2 ** 30, TB: 2 ** 40 }

/**
 * Sums dirty + clean from footprint's TOTAL row: phys_footprint alone omits clean mapped weights that
 * are resident while a model serves.
 */
export const parseFootprint = (out: string): number | undefined => {
  for (const line of out.split("\n")) {
    if (!TOTAL_LINE_RE.test(line)) continue
    const m = [...line.matchAll(FOOTPRINT_SIZE_RE)]
    if (m.length < 2) return undefined
    let total = 0
    for (const s of m.slice(0, 2)) {
      const text = s[1] ?? ""
      if (!/^(?:\d+\.?\d*|\.\d+)$/.test(text)) return undefined
      total += Number(text) * (FOOTPRINT_UNITS[(s[2] ?? "").toUpperCase()] ?? 0)
    }
    return Math.trunc(total + 0.5)
  }
  return undefined
}

/**
 * A process's physical footprint (macOS `footprint` TOTAL), which includes Metal allocations. It
 * caps switch-preflight release credit and records observed peaks. undefined elsewhere.
 */
export const footprintWith =
  (sp: Spawner) =>
  (pid: number): Effect.Effect<number | undefined> =>
    process.platform !== "darwin" || pid <= 0
      ? Effect.succeed(undefined)
      : output(sp, "/usr/bin/footprint", ["-p", String(pid)]).pipe(
          Effect.map((out) => (out === undefined ? undefined : parseFootprint(out)))
        )

/** {@link footprintWith} with the spawner in context. */
export const footprint = (pid: number) => Effect.flatMap(spawner, (sp) => footprintWith(sp)(pid))
