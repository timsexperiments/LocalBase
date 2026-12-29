// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** CPU/GPU placement. It is capacity placement, not a speed optimizer. */
import { Data, Effect } from "effect"
import { statSync } from "node:fs"
import { GgufError, pathError, readTensorTableSync } from "../gguf/gguf.ts"
import { gpuPoolId } from "../memory/gpupool.ts"
import { quoted } from "../termsafe/termsafe.ts"

export const AUTO = "auto"
export const GPU = "gpu"
export const CPU = "cpu"
export const CUSTOM = "custom"

export const UNIFIED = "unified" // Apple Silicon: GPU and CPU share memory
export const DISCRETE = "discrete-nvidia" // a discrete NVIDIA GPU (Linux)
export const CPU_ONLY = "cpu" // no GPU, or a CPU-only backend

const MIB = 2 ** 20
/** Compute buffers and scratch on the GPU. */
export const WORKSPACE_BYTES = 256 * MIB
/** Free VRAM left untouched. */
export const RESERVE_BYTES = 512 * MIB

/** One GGUF tensor-table entry. */
export interface Tensor {
  readonly name: string
  readonly dims: ReadonlyArray<number>
  readonly type: number
}

/** What the planner needs from a GGUF header. */
export interface Model {
  readonly tensors: ReadonlyArray<Tensor>
  /** The file, a conservative bound on resident weights. */
  readonly artifactBytes: number
  /** Repeating blocks (block_count). */
  readonly layers: number
  /**
   * The system memory a CPU load holds beyond the file and its KV cache: the
   * runtime, the prompt cache, the slot state.
   */
  readonly hostExtraBytes?: number
}

/** The machine and backend the model would run on. Absent numbers are 0, absent flags false. */
export interface Device {
  /** A custom build whose --help has no -lv, so it cannot be asked for the lines the check reads. */
  readonly noLogVerbosity?: boolean
  /** The computer's whole memory, to tell a wait from a refusal. */
  readonly capacityBytes?: number
  /** The reserve already taken out of hostAvailable, for the refusal. */
  readonly keptBytes?: number
  readonly platform: string
  /** Free VRAM on the GPU planned for (discrete). */
  readonly freeVram?: number
  /** Usable system memory for the host side. */
  readonly hostAvailable?: number
  /** The NVIDIA GPU here that the backend can't use, so the model runs on the CPU. */
  readonly unusableGpu?: string | undefined
  /** nvidia-smi's index of that GPU. */
  readonly gpuIndex?: number
  /** The backend has --n-cpu-moe. */
  readonly cpuMoe?: boolean
  /** The backend can offload layers (-ngl). */
  readonly gpuLayers?: boolean
  /** Places a model that doesn't fit too (`--bypass-memory-check`). */
  readonly ignoreMemory?: boolean
}

/** The stored choice. */
export interface Request {
  readonly mode: string
  readonly cpuMoeLayers?: number
  readonly gpuLayers?: number
}

/** The resolved split. `args`, `hostExperts` and `unusableGpu` are not serialized. */
export interface Plan {
  mode: string
  platform: string
  pool: string
  gpuLayers: number
  totalLayers: number
  cpuMoeLayers: number
  hostTensors: number
  hostLayers: Array<number>
  gpuBytes: number
  hostBytes: number
  kvBytes: number
  workspaceBytes: number
  reserveBytes: number
  freeVramBytes: number
  args: Array<string>
  /** What was decided and why, in product words. */
  note: string
  /** The expert tensors kept in host memory, for the startup placement check. */
  hostExperts: Array<string>
  /** See Device. */
  unusableGpu?: string | undefined
}

/** The wire form of a plan. */
export const planJSON = (p: Plan) => ({
  mode: p.mode,
  platform: p.platform,
  pool: p.pool,
  gpuLayers: p.gpuLayers,
  totalLayers: p.totalLayers,
  cpuMoeLayers: p.cpuMoeLayers,
  hostTensors: p.hostTensors,
  hostLayers: p.hostLayers,
  gpuBytes: p.gpuBytes,
  hostBytes: p.hostBytes,
  kvBytes: p.kvBytes,
  workspaceBytes: p.workspaceBytes,
  reserveBytes: p.reserveBytes,
  freeVramBytes: p.freeVramBytes,
  note: p.note
})

export type PlacementCode =
  "placement_unsupported" | "placement_does_not_fit" | "model_too_large" | "placement_mismatch"

/** An unsupported, unfittable or mismatched placement. */
export class PlacementError extends Data.TaggedError("PlacementError")<{
  readonly code: PlacementCode
  readonly message: string
}> {}

const unsupported = (message: string) => new PlacementError({ code: "placement_unsupported", message })

/** Why the CPU is used beside an NVIDIA GPU, and what to do. A loaded model stays where it is, hence the restart. */
export const cannotUse = (gpu: string) =>
  `The engine can't use ${gpu}. To run models on it, install NVIDIA's Vulkan driver, then restart LocalBase.`

// --- tensor sizes ----------------------------------------------------------------

/** ggml block sizes: bytes per block and values per block, by type id. */
const typeSizes: ReadonlyMap<number, readonly [number, number]> = new Map([
  [0, [4, 1]],
  [1, [2, 1]],
  [2, [18, 32]],
  [3, [20, 32]],
  [6, [22, 32]],
  [7, [24, 32]],
  [8, [34, 32]],
  [9, [36, 32]],
  [10, [84, 256]],
  [11, [110, 256]],
  [12, [144, 256]],
  [13, [176, 256]],
  [14, [210, 256]],
  [15, [292, 256]],
  [16, [66, 256]],
  [17, [74, 256]],
  [18, [98, 256]],
  [19, [50, 256]],
  [20, [18, 32]],
  [21, [110, 256]],
  [22, [82, 256]],
  [23, [136, 256]],
  [24, [1, 1]],
  [25, [2, 1]],
  [26, [4, 1]],
  [27, [8, 1]],
  [28, [8, 1]],
  [29, [56, 256]],
  [30, [2, 1]],
  [34, [54, 256]],
  [35, [66, 256]],
  [39, [17, 32]]
])

/** A tensor's size in the file: [bytes, sized]. Unknown types are [0, false]; partial blocks are not sized. */
export const tensorBytes = (t: Tensor): [number, boolean] => {
  const s = typeSizes.get(t.type)
  if (s === undefined) return [0, false]
  let n = 1
  for (const d of t.dims) n *= d
  return [Math.trunc(n / s[1]) * s[0], n % s[1] === 0]
}

// --- experts and layers ----------------------------------------------------------

/** llama.cpp's --n-cpu-moe pattern (common.h LLM_FFN_EXPS_REGEX), per layer. */
export const expertRe = /^blk\.(\d+)\.ffn_(up|down|gate|gate_up)_(ch|)exps/
const layerRe = /^blk\.(\d+)\./

/** A model's expert tensors by layer. */
export interface ExpertSet {
  tensors: number
  /** layer → expert bytes */
  readonly byLayer: Map<number, number>
  /** layer → expert tensor names */
  readonly names: Map<number, Array<string>>
}

/** The tensors --n-cpu-moe keeps on the host. */
export const experts = (ts: ReadonlyArray<Tensor>): ExpertSet => {
  const e: ExpertSet = { tensors: 0, byLayer: new Map(), names: new Map() }
  for (const t of ts) {
    const m = expertRe.exec(t.name)
    if (m === null) continue
    const l = Number(m[1])
    const [b] = tensorBytes(t)
    e.tensors++
    e.byLayer.set(l, (e.byLayer.get(l) ?? 0) + b)
    const names = e.names.get(l) ?? []
    names.push(t.name)
    e.names.set(l, names)
  }
  return e
}

interface Sizes {
  /** per repeating layer */
  readonly layer: Array<number>
  /** output.* (offloaded with the last -ngl step) */
  output: number
  readonly experts: ExpertSet
  unknownType: boolean
}

const measure = (m: Model): Sizes => {
  const s: Sizes = {
    layer: Array.from({ length: m.layers }, () => 0),
    output: 0,
    experts: experts(m.tensors),
    unknownType: false
  }
  for (const t of m.tensors) {
    const [b, ok] = tensorBytes(t)
    if (!ok) s.unknownType = true
    const mm = layerRe.exec(t.name)
    if (mm !== null) {
      const l = Number(mm[1])
      if (l < m.layers) s.layer[l]! += b
    } else if (t.name.startsWith("output.")) {
      s.output += b
    }
  }
  return s
}

/**
 * One candidate: nMoE layers' experts on the host, gpuLayers of the layer
 * count (repeating layers from the end, then the output) on the GPU.
 */
interface Split {
  readonly nMoE: number
  readonly gpuLayers: number
  readonly gpu: number
  readonly host: number
  readonly kv: number
}

const evaluate = (s: Sizes, m: Model, kv: number, nMoE: number, gpuLayers: number): Split => {
  const total = m.layers + 1
  if (gpuLayers === 0) {
    return { nMoE, gpuLayers, gpu: 0, host: m.artifactBytes + kv + (m.hostExtraBytes ?? 0), kv: 0 }
  }
  let hostExperts = 0
  for (let l = 0; l < nMoE; l++) hostExperts += s.experts.byLayer.get(l) ?? 0
  let weights = 0
  let kvGPU = 0
  if (gpuLayers >= total) {
    // The whole file is the conservative bound on the GPU side.
    weights = m.artifactBytes - hostExperts
    kvGPU = kv
  } else {
    const rep = Math.min(gpuLayers, m.layers)
    for (let l = m.layers - rep; l < m.layers; l++) {
      weights += s.layer[l]!
      if (l < nMoE) weights -= s.experts.byLayer.get(l) ?? 0
    }
    if (m.layers > 0) kvGPU = Math.trunc((kv * rep) / m.layers)
  }
  return {
    nMoE,
    gpuLayers,
    gpu: weights + kvGPU + WORKSPACE_BYTES,
    host: m.artifactBytes - weights + kv - kvGPU,
    kv
  }
}

const fits = (sp: Split, d: Device) => {
  const gpuOK = sp.gpuLayers === 0 || sp.gpu + RESERVE_BYTES <= (d.freeVram ?? 0)
  return gpuOK && sp.host <= (d.hostAvailable ?? 0)
}

// --- resolve ---------------------------------------------------------------------

/** The split a custom request asks for, checked against what the model and device allow. */
const customSplit = (
  r: Request,
  d: Device,
  total: number,
  expertLayers: number
): { readonly nMoE: number; readonly layers: number } | PlacementError => {
  let nMoE = 0
  let layers = total
  if (r.cpuMoeLayers !== undefined) {
    nMoE = r.cpuMoeLayers
    if (nMoE < 0) return unsupported("CPU expert layers must be 0 or more.")
    if (nMoE > 0 && d.platform === UNIFIED) {
      return unsupported(
        "On unified memory, keeping experts in CPU memory frees no memory; this setting applies to discrete GPUs."
      )
    }
    if (nMoE > 0 && d.platform === CPU_ONLY) {
      return unsupported(
        "This model runs on the CPU here, so all of it is already in system memory; CPU expert layers apply to discrete GPUs."
      )
    }
    if (nMoE > 0 && expertLayers === 0) {
      return unsupported(
        "This model has no expert layers, so CPU expert layers do not apply. Use GPU layers for a partial offload instead."
      )
    }
    if (nMoE > 0 && d.cpuMoe !== true) {
      return unsupported(
        "This backend cannot keep expert layers in CPU memory (no --n-cpu-moe). Use GPU layers, or choose a backend that supports it."
      )
    }
    if (nMoE > expertLayers) {
      return unsupported(
        `This model has ${expertLayers} expert layers; CPU expert layers must be from 0 to ${expertLayers}.`
      )
    }
  }
  if (r.gpuLayers !== undefined) {
    layers = r.gpuLayers
    if (layers < 0 || layers > total) return unsupported(`GPU layers must be from 0 to ${total} for this model.`)
    if (layers > 0 && d.platform === CPU_ONLY) {
      return unsupported(
        d.unusableGpu !== undefined
          ? cannotUse(d.unusableGpu)
          : "This backend runs on the CPU only, so GPU layers must be 0. Choose a GPU backend to offload layers."
      )
    }
    if (layers < total && d.gpuLayers !== true && d.platform !== CPU_ONLY) {
      return unsupported("This backend cannot offload part of the model (-ngl).")
    }
  }
  return { nMoE, layers }
}

/** The largest split that fits: experts move to system memory first, then whole layers. */
const autoSplit = (
  s: ReturnType<typeof measure>,
  m: Model,
  kv: number,
  d: Device,
  total: number
): Split | undefined => {
  const expertLayers = s.experts.byLayer.size
  const nMax = d.cpuMoe === true ? expertLayers : 0
  let chosen: Split | undefined
  const attempt = (n: number, l: number) => {
    const sp = evaluate(s, m, kv, n, l)
    if (fits(sp, d)) chosen = sp
    return chosen !== undefined
  }
  let found = attempt(0, total)
  for (let n = 1; !found && n <= nMax; n++) found = attempt(n, total)
  for (let l = total - 1; !found && l >= 0 && d.gpuLayers === true; l--) found = attempt(nMax, l)
  return chosen
}

/** Turns a request into a plan for this device, or a PlacementError. */
export const resolve = (m: Model, kv: number, d: Device, r: Request): Plan | PlacementError => {
  const mode = r.mode === "" ? AUTO : r.mode
  if (mode !== AUTO && mode !== GPU && mode !== CPU && mode !== CUSTOM) {
    return unsupported(`Unknown placement mode ${quoted(mode)}. Use auto, gpu, cpu or custom.`)
  }
  const total = m.layers + 1
  const s = measure(m)
  const p: Plan = {
    mode,
    platform: d.platform,
    pool: "system",
    gpuLayers: 0,
    totalLayers: total,
    cpuMoeLayers: 0,
    hostTensors: 0,
    hostLayers: [],
    gpuBytes: 0,
    hostBytes: 0,
    kvBytes: kv,
    workspaceBytes: 0,
    reserveBytes: 0,
    freeVramBytes: 0,
    args: [],
    note: "",
    hostExperts: [],
    unusableGpu: d.unusableGpu
  }
  if (d.platform === DISCRETE) {
    p.pool = gpuPoolId(d.gpuIndex ?? 0)
    p.freeVramBytes = d.freeVram ?? 0
  }
  const expertLayers = s.experts.byLayer.size
  let split = { nMoE: 0, layers: total }
  if (mode === CUSTOM) {
    const asked = customSplit(r, d, total, expertLayers)
    if (asked instanceof PlacementError) return asked
    split = asked
  }
  const { nMoE } = split
  let { layers } = split
  if (mode === GPU && d.platform === CPU_ONLY) {
    return unsupported(
      d.unusableGpu !== undefined
        ? cannotUse(d.unusableGpu)
        : "This backend runs on the CPU only. Choose a GPU backend for GPU-only placement, or use auto or CPU-only."
    )
  }

  if (d.platform === UNIFIED) {
    if (mode === CPU) layers = 0
    else if (mode === AUTO || mode === GPU) layers = total
    p.gpuLayers = layers
    if (layers < total) p.args = ["-ngl", String(layers)]
    p.note =
      "Unified memory: the GPU and CPU share the same memory, so offloading frees nothing; the model is admitted against system memory."
    const sp = evaluate(s, m, kv, 0, layers)
    p.gpuBytes = sp.gpu
    p.hostBytes = layers === total ? 0 : sp.host
    return p
  }
  if (d.platform === CPU_ONLY) layers = 0

  let sp: Split
  if (mode === AUTO && d.platform !== CPU_ONLY && !s.unknownType) {
    const found = autoSplit(s, m, kv, d, total)
    sp = found ?? evaluate(s, m, kv, 0, total)
    if (found === undefined && d.ignoreMemory !== true) return doesNotFit(sp, d)
  } else if (mode === AUTO && d.platform !== CPU_ONLY) {
    // Sizes unknown: keep the full-GPU launch and let admission decide.
    sp = evaluate(s, m, kv, 0, total)
    p.note = "Some tensor types in this file are not sized by the planner, so it stays fully on the GPU."
  } else {
    const onCpu = mode === CPU || d.platform === CPU_ONLY
    sp = onCpu ? evaluate(s, m, kv, 0, 0) : evaluate(s, m, kv, mode === GPU ? 0 : nMoE, mode === GPU ? total : layers)
    if (d.ignoreMemory !== true && !fits(sp, d)) return doesNotFit(sp, d)
  }
  p.gpuLayers = sp.gpuLayers
  p.cpuMoeLayers = sp.nMoE
  p.gpuBytes = sp.gpu
  p.hostBytes = sp.host
  if (sp.gpuLayers > 0) {
    p.workspaceBytes = WORKSPACE_BYTES
    p.reserveBytes = RESERVE_BYTES
  }
  for (let l = 0; l < sp.nMoE; l++) {
    const names = s.experts.names.get(l) ?? []
    p.hostLayers.push(l)
    p.hostTensors += names.length
    p.hostExperts.push(...names)
  }
  if (sp.nMoE > 0) p.args.push("--n-cpu-moe", String(sp.nMoE))
  if (sp.gpuLayers < total) p.args.push("-ngl", String(sp.gpuLayers))
  if (p.note === "") p.note = describe(p, mode)
  return p
}

/** Bytes as "N.N GiB", ties to even, computed on integers so it is exact. */
export const gib = (bytes: number): string => {
  const sign = bytes < 0 ? "-" : ""
  const b = Math.abs(bytes) * 10
  const unit = 2 ** 30
  let q = Math.floor(b / unit)
  const r = b - q * unit
  if (2 * r > unit || (2 * r === unit && q % 2 === 1)) q++
  return `${sign}${Math.floor(q / 10)}.${q % 10} GiB`
}

const doesNotFit = (sp: Split, d: Device): PlacementError => {
  const freeVram = d.freeVram ?? 0
  const keptBytes = d.keptBytes ?? 0
  const capacity = d.capacityBytes ?? 0
  if (sp.gpuLayers > 0 && sp.gpu + RESERVE_BYTES > freeVram) {
    return new PlacementError({
      code: "placement_does_not_fit",
      message: `This placement needs ${gib(sp.gpu + RESERVE_BYTES)} of GPU memory (including the ${gib(RESERVE_BYTES)} reserve), but ${gib(freeVram)} is free. Choose auto, keep more layers or experts in CPU memory, or lower the context size.`
    })
  }
  const kept = keptBytes > 0 ? ` after keeping ${gib(keptBytes)} for your computer` : ""
  const driver = d.unusableGpu === undefined ? "" : ` ${cannotUse(d.unusableGpu)}`
  const advice =
    d.platform === CPU_ONLY
      ? `Close other applications, or lower the context size.${driver}`
      : "Keep more of the model on the GPU, close other applications, or lower the context size."
  // A CPU load that would not fit on this computer even idle: no wait can clear it.
  if (sp.gpuLayers === 0 && capacity > 0 && sp.host > capacity - keptBytes) {
    const also = d.platform !== CPU_ONLY ? "use the GPU (placement auto), " : ""
    return new PlacementError({
      code: "model_too_large",
      message: `This model needs ${gib(sp.host)} of system memory. This computer has ${gib(capacity)} and keeps ${gib(keptBytes)} for itself, which leaves ${gib(Math.max(0, capacity - keptBytes))}, so it cannot load here even with nothing else running. Use a smaller model, ${also}a smaller context size, or keep less for the computer: set memory.systemReserve (percent and minimumGb) with local-base configure --config.${driver}`
    })
  }
  return new PlacementError({
    code: "placement_does_not_fit",
    message: `This placement needs ${gib(sp.host)} of system memory, but ${gib(d.hostAvailable ?? 0)} is available${kept}. ${advice}`
  })
}

/** The factual line for a discrete placement: capacity and CPU use only. */
export const describe = (p: Plan, mode: string): string => {
  const gb = gib(p.hostBytes)
  if (p.gpuLayers === 0) {
    const why = p.unusableGpu === undefined || mode === CPU ? "" : ` ${cannotUse(p.unusableGpu)}`
    return `Runs on the CPU; uses ${gb} of system memory.${why}`
  }
  if (p.cpuMoeLayers === 0 && p.gpuLayers === p.totalLayers) {
    return mode === AUTO ? "Fits on the GPU; nothing is kept in system memory." : "Runs fully on the GPU."
  }
  if (p.cpuMoeLayers > 0 && p.gpuLayers === p.totalLayers) {
    const why =
      mode === AUTO
        ? " The full model does not fit in free GPU memory, so auto kept the smallest number of expert layers in CPU memory."
        : ""
    return `Experts of layers 0–${p.cpuMoeLayers - 1} stay in system memory (${gb}); everything else is on the GPU.${why}`
  }
  const why =
    mode === AUTO ? " The full model does not fit in free GPU memory, so auto offloaded as many layers as fit." : ""
  return `${p.gpuLayers} of ${p.totalLayers} layers on the GPU; the rest stays in system memory (${gb}).${why}`
}

/** Reads a GGUF file's tensor table (no weights) for the planner. */
export const loadModelSync = (path: string, layers: number): Model | GgufError => {
  const tensors = readTensorTableSync(path)
  if (tensors instanceof GgufError) return tensors
  let size: number
  try {
    size = statSync(path).size
  } catch (e) {
    return pathError("stat", path, e)
  }
  return { tensors, artifactBytes: size, layers }
}

export const loadModel = Effect.fnUntraced(function* (path: string, layers: number) {
  const m = loadModelSync(path, layers)
  if (m instanceof GgufError) return yield* m
  return m
})
