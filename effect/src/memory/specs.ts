// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The hardware summary and NVIDIA GPUs (internal/memory/specs.go). */
import { nvidiaProgram } from "../windows/nvidia.ts"
import { cpus, totalmem } from "node:os"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { goStruct } from "../obs/json.ts"
import { GIB } from "./estimate.ts"
import { output, type Spawner, spawner } from "./process.ts"

/** One GPU as nvidia-smi reports it. */
export interface NvidiaGPU {
  readonly name: string
  readonly memoryMiB: number
}

/** The hardware summary TS detectSpecs reports (doctor, defaults). JSON names are Go's. */
export interface Specs {
  readonly osName: string
  readonly ramGb: number
  readonly cpuModel: string
  readonly gpuName: string
  readonly gpuVramGb: number
  readonly isMac: boolean
  readonly isAppleSilicon: boolean
  /** The GPUs nvidia-smi reports (Linux and Windows). Discrete placements are admitted against GPU 0's free memory. */
  readonly nvidiaGpus: ReadonlyArray<NvidiaGPU>
}

/** Specs with Go's zero values for what is not given. */
export const specs = (s: Partial<Specs> = {}): Specs => ({
  osName: "",
  ramGb: 0,
  cpuModel: "",
  gpuName: "",
  gpuVramGb: 0,
  isMac: false,
  isAppleSilicon: false,
  nvidiaGpus: [],
  ...s
})

/** Specs as Go's json.Marshal writes them: a struct, in field order (nvidiaGpus omitted when empty). */
export const specsJson = (s: Specs): Record<string, unknown> =>
  goStruct({
    osName: s.osName,
    ramGb: s.ramGb,
    cpuModel: s.cpuModel,
    gpuName: s.gpuName,
    gpuVramGb: s.gpuVramGb,
    isMac: s.isMac,
    isAppleSilicon: s.isAppleSilicon,
    ...(s.nvidiaGpus.length > 0
      ? { nvidiaGpus: s.nvidiaGpus.map((g) => goStruct({ name: g.name, memoryMiB: g.memoryMiB })) }
      : {})
  })

const lines = (out: string) => out.trim().split("\n")

/** strconv.Atoi: a decimal integer, else 0. */
const atoi = (s: string): number | undefined => (/^[+-]?\d+$/.test(s) ? Number(s) : undefined)

/** Reads nvidia-smi's "name, MiB" lines. */
export const parseNvidiaSMI = (out: string): Array<NvidiaGPU> => {
  const gpus: Array<NvidiaGPU> = []
  for (const line of lines(out)) {
    const comma = line.indexOf(",")
    if (comma < 0) continue
    const name = line.slice(0, comma).trim()
    if (name === "") continue
    gpus.push({ name, memoryMiB: atoi(line.slice(comma + 1).trim()) ?? 0 })
  }
  return gpus
}

const SMI_TIMEOUT = "3 seconds"

const smi = (sp: Spawner, query: string) =>
  output(sp, process.platform === "win32" ? nvidiaProgram() : "nvidia-smi", [
    `--query-gpu=${query}`,
    "--format=csv,noheader,nounits"
  ]).pipe(Effect.timeoutOrElse({ duration: SMI_TIMEOUT, orElse: () => Effect.succeed(undefined) }))

let nvidiaOnce: ReadonlyArray<NvidiaGPU> | undefined

/** The NVIDIA GPUs on Linux and Windows (none without nvidia-smi), with the given spawner. */
export const detectNvidiaWith = (sp: Spawner): Effect.Effect<ReadonlyArray<NvidiaGPU>> =>
  process.platform !== "linux" && process.platform !== "win32"
    ? Effect.succeed([])
    : smi(sp, "name,memory.total").pipe(Effect.map((out) => (out === undefined ? [] : parseNvidiaSMI(out))))

/** {@link detectNvidiaWith} with the spawner in context. */
export const detectNvidia = Effect.flatMap(spawner, detectNvidiaWith)

/** Whether an NVIDIA GPU is present, asked once per process. */
export const nvidiaPresentWith = (sp: Spawner): Effect.Effect<boolean> =>
  nvidiaOnce !== undefined
    ? Effect.succeed(nvidiaOnce.length > 0)
    : detectNvidiaWith(sp).pipe(
        Effect.map((gpus) => {
          nvidiaOnce ??= gpus
          return nvidiaOnce.length > 0
        })
      )

/** {@link nvidiaPresentWith} with the spawner in context. */
export const nvidiaPresent = Effect.flatMap(spawner, nvidiaPresentWith)

const APPLE_CHIP_RE = /\bApple\s+M\d+(?:\s+(?:Pro|Max|Ultra))?\b/i

/** sysctl -n name, trimmed, or "" when it fails. */
export const sysctlString = (sp: Spawner, name: string) =>
  output(sp, "/usr/sbin/sysctl", ["-n", name]).pipe(Effect.map((out) => (out ?? "").trim()))

/** sysctl -n name as an integer, or 0. */
export const sysctlInt = (sp: Spawner, name: string) => sysctlString(sp, name).pipe(Effect.map((s) => atoi(s) ?? 0))

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/**
 * The host summary. On Linux an NVIDIA GPU is listed (nvidia-smi) but its VRAM is not used for
 * admission yet, so gpuVramGb stays 0.
 */
export const detectSpecs = Effect.fn("memory.detectSpecs")(function* () {
  const sp = yield* spawner
  switch (process.platform) {
    case "win32": {
      const cards = yield* detectNvidiaWith(sp)
      return specs({
        osName: "Windows",
        ramGb: Math.round(totalmem() / GIB),
        cpuModel: cpus()[0]?.model ?? "Unknown CPU",
        gpuName: cards[0]?.name ?? "Unavailable",
        nvidiaGpus: cards
      })
    }
    case "darwin": {
      const isAppleSilicon = (yield* sysctlString(sp, "hw.optional.arm64")) === "1" || process.arch === "arm64"
      const ramGb = Math.round((yield* sysctlInt(sp, "hw.memsize")) / GIB)
      let cpuModel = yield* sysctlString(sp, "machdep.cpu.brand_string")
      if (cpuModel === "") cpuModel = isAppleSilicon ? "Apple Silicon" : "Unknown CPU"
      let gpuName = "Intel Integrated Graphics"
      if (isAppleSilicon) {
        const chip = APPLE_CHIP_RE.exec(cpuModel)
        gpuName = chip !== null ? chip[0] + " GPU" : "Apple Silicon GPU"
      }
      return specs({
        osName: "macOS",
        isMac: true,
        isAppleSilicon,
        ramGb,
        cpuModel,
        gpuName,
        gpuVramGb: isAppleSilicon ? ramGb : 0
      })
    }
    case "linux": {
      let osName = "Unknown Linux"
      for (const line of (readText("/etc/os-release") ?? "").split("\n")) {
        if (!line.startsWith("PRETTY_NAME=")) continue
        const v = line
          .slice("PRETTY_NAME=".length)
          .trim()
          .replace(/^["']+|["']+$/g, "")
        if (v !== "") osName = v
      }
      let ramGb = 0
      for (const line of (readText("/proc/meminfo") ?? "").split("\n")) {
        const fields = line.trim().split(/\s+/)
        if (fields.length > 1 && fields[0] === "MemTotal:") ramGb = Math.round((Number(fields[1]) || 0) / 1024 / 1024)
      }
      let cpuModel = "Unknown CPU"
      for (const line of (readText("/proc/cpuinfo") ?? "").split("\n")) {
        const colon = line.indexOf(":")
        if (colon < 0) continue
        const v = line.slice(colon + 1).trim()
        if (line.slice(0, colon).startsWith("model name") && v !== "") {
          cpuModel = v
          break
        }
      }
      const nvidiaGpus = yield* detectNvidiaWith(sp)
      return specs({
        osName,
        ramGb,
        cpuModel,
        gpuName: nvidiaGpus[0]?.name ?? "CPU / Integrated Graphics",
        nvidiaGpus
      })
    }
  }
  return specs({ osName: process.platform, cpuModel: "Unknown CPU", gpuName: "Unavailable" })
})

/** One NVIDIA GPU's memory now. */
export interface GPUMemory {
  readonly index: number
  readonly name: string
  readonly freeBytes: number
  readonly totalBytes: number
}

/** Reads nvidia-smi's "index, name, free MiB, total MiB" lines. */
export const parseGPUMemory = (out: string): Array<GPUMemory> => {
  const gpus: Array<GPUMemory> = []
  for (const line of lines(out)) {
    const f = line.split(",")
    if (f.length !== 4) continue
    const index = atoi(f[0]!.trim())
    const free = atoi(f[2]!.trim())
    const total = atoi(f[3]!.trim())
    if (index === undefined || free === undefined || total === undefined) continue
    gpus.push({ index, name: f[1]!.trim(), freeBytes: free * 2 ** 20, totalBytes: total * 2 ** 20 })
  }
  return gpus
}

/** Samples every NVIDIA GPU's free memory (none without one), with the given spawner. */
export const gpuMemoryNowWith = (sp: Spawner): Effect.Effect<ReadonlyArray<GPUMemory>> =>
  process.platform !== "linux" && process.platform !== "win32"
    ? Effect.succeed([])
    : smi(sp, "index,name,memory.free,memory.total").pipe(
        Effect.map((out) => (out === undefined ? [] : parseGPUMemory(out)))
      )

/** {@link gpuMemoryNowWith} with the spawner in context. */
export const gpuMemoryNow = Effect.flatMap(spawner, gpuMemoryNowWith)
