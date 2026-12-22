// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Host memory (internal/memory/host.go, host_lab.go): the pools admission reasons about and one
 * reading of what is available, from vm_stat on a Mac and /proc/meminfo on Linux; process
 * footprints; Metal's working-set limit from llama-server.
 */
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
  /**
   * A host that measures its processes' footprints itself (Go's FootprintSampler; tests: fixed
   * figures, or none). A Controller measures a host without it with {@link footprintWith}.
   */
  readonly footprint?: (pid: number) => Effect.Effect<number | undefined>
  /** A host that says itself whether it has an NVIDIA GPU (Go's NVIDIAReporter). */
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

/**
 * (free + speculative + inactive) * page size: TS reads free_count + inactive_count from
 * host_statistics64, and vm_stat prints "Pages free" as free_count - speculative_count, with
 * speculative apart. undefined when the counters are missing.
 */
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

/**
 * The Mac's provider: free + speculative + inactive pages from vm_stat, the same figure the TS
 * provider reads through host_statistics64.
 */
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

/**
 * Go's strconv.ParseFloat(s, 64): the value, or undefined for its syntax and range errors. It takes
 * decimal and hexadecimal (0x…p…) forms, underscores between digits where Go allows them, and
 * NaN, Inf and Infinity in any case; a finite form that rounds past float64's range is ErrRange.
 */
export const goParseFloat = (s: string): number | undefined => {
  const special = /^([+-]?)(inf|infinity)$/i.exec(s)
  if (special !== null) return special[1] === "-" ? -Infinity : Infinity
  if (/^nan$/i.test(s)) return NaN
  const hex = /^([+-]?)0[xX]([0-9a-fA-F_]*)(?:\.([0-9a-fA-F_]*))?[pP]([+-]?)([0-9][0-9_]*)$/.exec(s)
  if (hex !== null) {
    const [, sign = "", int = "", frac = "", esign = "", edigits = ""] = hex
    const intDigits = int.replaceAll("_", "")
    const fracDigits = frac.replaceAll("_", "")
    if (intDigits + fracDigits === "") return undefined
    if (s.includes("_") && !underscoreOK(s)) return undefined
    // readFloat stops adding exponent digits once the exponent reaches 10000.
    let e = 0
    for (const c of edigits) if (c !== "_" && e < 10000) e = e * 10 + Number(c)
    const f = hexFloat(BigInt("0x0" + intDigits + fracDigits), (esign === "-" ? -e : e) - 4 * fracDigits.length)
    if (f === undefined) return undefined
    return sign === "-" ? -f : f
  }
  const dec = /^[+-]?([0-9_]*)(?:\.([0-9_]*))?(?:[eE][+-]?[0-9][0-9_]*)?$/.exec(s)
  if (dec === null || ((dec[1] ?? "") + (dec[2] ?? "")).replaceAll("_", "") === "") return undefined
  if (s.includes("_") && !underscoreOK(s)) return undefined
  const f = Number(s.replaceAll("_", ""))
  return Number.isFinite(f) ? f : undefined
}

/** Go's underscoreOK: underscores only between digits, or between a base prefix and a digit. */
const underscoreOK = (str: string): boolean => {
  let s = str
  let saw = "^"
  let i = 0
  if (s.startsWith("-") || s.startsWith("+")) s = s.slice(1)
  let hex = false
  if (s.length >= 2 && s[0] === "0" && "bBoOxX".includes(s[1] ?? "")) {
    i = 2
    saw = "0"
    hex = s[1] === "x" || s[1] === "X"
  }
  for (; i < s.length; i++) {
    const c = s[i] ?? ""
    if ((c >= "0" && c <= "9") || (hex && /[a-fA-F]/.test(c))) {
      saw = "0"
      continue
    }
    if (c === "_") {
      if (saw !== "0") return false
      saw = "_"
      continue
    }
    if (saw === "_") return false
    saw = "!"
  }
  return saw !== "_"
}

/** mantissa·2^exp rounded to float64 as Go's atofHex does (to even), or undefined past its range. */
const hexFloat = (mantissa: bigint, exp: number): number | undefined => {
  if (mantissa === 0n) return 0
  // A 55-bit mantissa: 53 bits and two for rounding, the lowest sticky.
  let m = mantissa
  let e = exp + 52
  const bits = m.toString(2).length
  if (bits < 55) {
    m <<= BigInt(55 - bits)
    e -= 55 - bits
  } else if (bits > 55) {
    const shift = BigInt(bits - 55)
    const sticky = (m & ((1n << shift) - 1n)) === 0n ? 0n : 1n
    m = (m >> shift) | sticky
    e += bits - 55
  }
  // Denormalize when the exponent is below float64's.
  while (m > 1n && e < -1022 - 2) {
    m = (m >> 1n) | (m & 1n)
    e++
  }
  let round = m & 3n
  m >>= 2n
  round |= m & 1n
  e += 2
  if (round === 3n) {
    m++
    if (m === 1n << 53n) {
      m >>= 1n
      e++
    }
  }
  if (e > 1023) return undefined
  // m < 2^53 and e within range: exact.
  return Number(m) * 2 ** (e - 52)
}

/**
 * Go's int64(f) for a positive float64: out of range, arm64 saturates at MaxInt64 and amd64 gives
 * MinInt64.
 */
const goInt64 = (f: number): number => {
  if (f < 2 ** 63) return Math.trunc(f)
  return process.arch === "x64" ? -(2 ** 63) : 2 ** 63 - 1
}

const newDarwinHost = Effect.fn("memory.newDarwinHost")(function* (sp: Spawner) {
  const total = yield* sysctlInt(sp, "hw.memsize")
  const raw = trimWhitespace(
    (yield* Config.option(Config.String(GPU_WORKING_SET_ENV)).pipe(
      Effect.orElseSucceed(() => Option.none<string>())
    )).pipe(Option.getOrElse(() => ""))
  )
  let ws = 0
  if (raw !== "") {
    const gb = goParseFloat(raw)
    if (gb !== undefined && gb > 0) ws = goInt64(gb * GIB)
  }
  const pinned = ws > 0
  if (ws === 0) ws = appleWorkingSetHeuristic(total)
  return new DarwinHost({ unified: true, systemCapacity: total, gpuWorkingSetBytes: ws }, pinned, sp)
})

/**
 * Replaces the heuristic with Metal's own limit, read from the managed llama-server. binary must
 * be a real llama-server, which only lists its devices and loads nothing; it runs without the
 * gateway's credentials. Resolution order, as TS: the environment override, this probe, the
 * heuristic. On any failure the current limit stands, and it returns undefined. A host that is not
 * a Mac does nothing. Interrupting it stops the program.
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

/**
 * The reliability lab's host file (test/lab; Go's localbase_lab build): its memory comes from the
 * file named by this variable, so a harness can change available memory and pressure under a real
 * process without using any memory.
 */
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

/** Go's readLabHost: json.Unmarshal into labHostFile, so any syntax or type error is unreadable. */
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

/**
 * The provider for this OS (Go's NewHostProvider). labHostFile is the lab build's host file
 * ({@link LAB_HOST_ENV}); only a lab wiring passes it.
 */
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
 * Sums dirty + clean from footprint's TOTAL row, like the TS parser: phys_footprint alone omits
 * clean mapped weights that are resident while a model serves.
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
