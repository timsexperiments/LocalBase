// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Host memory: the pools admission reasons about and one provider per OS. */
import { freemem, totalmem } from "node:os"
import { Data, Effect, Schema, Result } from "effect"
import { readFileSync } from "node:fs"
import { environment, valueOf } from "../conf/environment.ts"
import { inherited } from "../childenv/childenv.ts"
import { GIB, MIB } from "./estimate.ts"
import { output, type Spawner, spawner } from "./process.ts"
import { type GPUMemory, gpuMemoryNowWith, nvidiaPresentWith, sysctlInt } from "./specs.ts"
import { jsonReader, whole, flag, text } from "../shared/schema.ts"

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

/** The computer a model's memory figures are for. */
export interface MachineMemory {
  /** Whole GiB, rounded; 0 when not known. */
  readonly totalGb: number
  readonly unified: boolean
}

export const machineMemory = ({ systemCapacity, unified }: Topology): MachineMemory => ({
  totalGb: Math.round(systemCapacity / GIB),
  unified
})

/** One reading of available memory. available < 0 = unavailable. */
export interface Snapshot {
  readonly available: number
  /** normal | constrained | critical | unknown */
  readonly pressure: string
}

export const UNAVAILABLE: Snapshot = { available: -1, pressure: "unknown" }

/** Reads host memory. Tests use a fake. */
export interface HostProvider {
  readonly topology: () => Topology
  readonly snapshot: Effect.Effect<Snapshot>
  /**
   * The snapshot's pressure is the system's own reading, so a model may take part of the reserve and
   * is stopped when the system runs short.
   */
  readonly reportsPressure?: boolean
  /** A host that measures its processes' footprints itself (tests use fixed figures). */
  readonly footprint?: (pid: number) => Effect.Effect<number | undefined>
  /** The NVIDIA GPUs of a host that is not this computer. */
  readonly gpus?: Effect.Effect<ReadonlyArray<GPUMemory>>
}

/** The host's NVIDIA GPUs and their memory now. */
export const hostGpus = (h: HostProvider, sp: Spawner) => h.gpus ?? gpuMemoryNowWith(sp)

export const hostHasNvidia = (h: HostProvider, sp: Spawner): Effect.Effect<boolean> =>
  h.gpus === undefined ? nvidiaPresentWith(sp) : Effect.map(h.gpus, (gpus) => gpus.length > 0)

// ---- darwin -------------------------------------------------------------------------------------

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

/** kern.memorystatus_vm_pressure_level in words. */
const DARWIN_PRESSURE: Readonly<Record<number, string>> = { 1: "normal", 2: "constrained", 4: "critical" }

/** A Mac's reading: vm_stat's output and the kernel's pressure level. */
export const darwinSnapshot = (vmStat: string | undefined, level: number): Snapshot => {
  const available = vmStat === undefined ? undefined : parseVMStat(vmStat)
  return available === undefined ? UNAVAILABLE : { available, pressure: DARWIN_PRESSURE[level] ?? "unknown" }
}

/** The Mac's provider, from vm_stat and the kernel's pressure level. */
export class DarwinHost implements HostProvider {
  readonly reportsPressure = true
  /** Metal's limit once read; 0 means the heuristic in the topology stands. */
  probed = 0
  readonly snapshot: Effect.Effect<Snapshot>

  constructor(
    private readonly topo: Topology,
    /** LOCALBASE_GPU_WORKING_SET_GB chose the limit, so no probe replaces it. */
    readonly pinned: boolean,
    readonly spawner: Spawner
  ) {
    this.snapshot = Effect.zipWith(
      output(spawner, "/usr/bin/vm_stat", []),
      sysctlInt(spawner, "kern.memorystatus_vm_pressure_level"),
      darwinSnapshot,
      { concurrent: true }
    )
  }

  topology(): Topology {
    return this.probed > 0 ? { ...this.topo, gpuWorkingSetBytes: this.probed } : this.topo
  }
}

/** A DarwinHost with this topology, using the spawner in context. */
export const darwinHost = (topo: Topology, pinned: boolean) =>
  Effect.map(spawner, (sp) => new DarwinHost(topo, pinned, sp))

const newDarwinHost = Effect.fnUntraced(function* (sp: Spawner) {
  const total = yield* sysctlInt(sp, "hw.memsize")
  const chosenGb = yield* valueOf(environment.gpuWorkingSetGb)
  const pinned = chosenGb !== undefined
  const ws = pinned ? Math.trunc(chosenGb * GIB) : appleWorkingSetHeuristic(total)
  return new DarwinHost({ unified: true, systemCapacity: total, gpuWorkingSetBytes: ws }, pinned, sp)
})

/**
 * Resolution order: the environment override, this probe, then the heuristic. The program is asked
 * without the gateway's credentials.
 */
export const probeGpuWorkingSet = Effect.fnUntraced(function* (h: HostProvider, binary: string) {
  if (!(h instanceof DarwinHost) || h.pinned) return undefined
  if (h.probed > 0) return h.probed // read once
  const out = yield* output(h.spawner, binary, ["--list-devices"], { env: inherited(), combined: true })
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

export class LabHostError extends Data.TaggedError("LabHostError")<{ readonly message: string }> {}

const parseLabHost = jsonReader(
  Schema.Struct({
    capacityBytes: whole,
    unified: flag,
    gpuWorkingSetBytes: whole,
    availableBytes: whole,
    pressure: text
  })
)

/** Any syntax or type error makes the file unreadable. */
const readLabHost = (path: string) => {
  let bytes: Uint8Array
  try {
    bytes = readFileSync(path)
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  return Result.match(parseLabHost(bytes), { onSuccess: (file) => file, onFailure: (e) => e.message })
}

/**
 * The lab's host: topology read once, as on a real machine; availability on every sample. A file
 * that cannot be read later is an unavailable measurement; one that cannot be read now fails. It has no
 * NVIDIA GPU, whatever this computer has.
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
      reportsPressure: f.unified, // as a Mac does
      gpus: Effect.succeed([]),
      snapshot: Effect.sync(() => {
        const now = readLabHost(path)
        return typeof now === "string" ? UNAVAILABLE : { available: now.availableBytes, pressure: now.pressure }
      })
    })
  })

// ---- the host -----------------------------------------------------------------------------------

/** The provider for this OS, or the reliability lab's in a development build that names its file. */
export const makeHostProvider = Effect.gen(function* () {
  const labHostFile = yield* valueOf(environment.labHostFile)
  if (labHostFile !== "") return yield* labHost(labHostFile)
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
 * The dirty memory in footprint's TOTAL row, and with `clean` the clean too: the model file that llama.cpp maps
 * stays in use while it serves. The other engines copy theirs, and the system can take the file's memory back.
 */
export const parseFootprint = (out: string, clean: boolean): number | undefined => {
  for (const line of out.split("\n")) {
    if (!TOTAL_LINE_RE.test(line)) continue
    const m = [...line.matchAll(FOOTPRINT_SIZE_RE)]
    if (m.length < 2) return undefined
    let total = 0
    for (const s of m.slice(0, clean ? 2 : 1)) {
      const text = s[1] ?? ""
      if (!/^(?:\d+\.?\d*|\.\d+)$/.test(text)) return undefined
      total += Number(text) * (FOOTPRINT_UNITS[(s[2] ?? "").toUpperCase()] ?? 0)
    }
    return Math.trunc(total + 0.5)
  }
  return undefined
}

const FOOTPRINT_TIMEOUT_MS = 3000

const running = (pid: number): boolean => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

const unmeasured = new Set<number>()

/** Says once for each process that it can't be measured: it is asked about every few seconds. */
const logUnmeasured = (pid: number, runtime: string) =>
  Effect.suspend(() => {
    if (unmeasured.has(pid) || !running(pid)) return Effect.void
    unmeasured.add(pid)
    return Effect.logWarning(
      "Could not read how much memory a running model uses; LocalBase goes by what it was planned to need."
    ).pipe(Effect.annotateLogs({ event: "memory.footprint-unavailable", runtime }))
  })

/**
 * The memory a runtime's process holds, as macOS's `footprint` sees it. It caps switch-preflight release credit
 * and records observed peaks. undefined elsewhere, and when the tool fails or is slow, which is logged once.
 */
export const footprintWith =
  (sp: Spawner) =>
  (pid: number, runtime: string): Effect.Effect<number | undefined> =>
    process.platform !== "darwin" || pid <= 0
      ? Effect.succeed(undefined)
      : // Without --vmObjectDirty it leaves out what only the GPU has written to.
        output(sp, "/usr/bin/footprint", ["--vmObjectDirty", "-p", String(pid)]).pipe(
          Effect.timeoutOrElse({ duration: FOOTPRINT_TIMEOUT_MS, orElse: () => Effect.succeed(undefined) }),
          Effect.map((out) => (out === undefined ? undefined : parseFootprint(out, runtime === "llm"))),
          Effect.tap((bytes) => (bytes === undefined ? logUnmeasured(pid, runtime) : Effect.void))
        )

export const footprint = (pid: number, runtime: string) =>
  Effect.flatMap(spawner, (sp) => footprintWith(sp)(pid, runtime))
