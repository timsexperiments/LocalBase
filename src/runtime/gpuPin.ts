// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Holds a backend to the NVIDIA GPU its model was planned for, by the means its program supports. */
import { Effect } from "effect"
import { inherited } from "../childenv/childenv.ts"
import { CARD_MEMORY_ONLY } from "../conf/environment.ts"
import { type GPUMemory, plannedGpu } from "../memory/specs.ts"
import { PlacementError } from "../placement/placement.ts"
import type { LaunchCommand } from "./backend.ts"
import { askProgram } from "./command.ts"
import { LaunchError } from "./errors.ts"
import { PLACEMENT_SETTLE_MS, type Process, startupLogWith } from "./process.ts"
import { gpuAccelerator, type Target } from "./target.ts"

type Program = Pick<LaunchCommand, "bin" | "env">

const WHISPER_CAPABILITY = "localbase-whisper-gpu-pci-v1"
/** What a build that takes --require-gpu-pci answers to --localbase-capabilities. */
const PCI_CAPABILITY: Readonly<Record<string, string>> = {
  "whisper-server/v1": WHISPER_CAPABILITY,
  "sd-server/v1": "localbase-sd-gpu-pci-v1"
}

/** What whisper-server says before it reads a model, when Vulkan doesn't show it the GPU. */
const NO_SUCH_GPU = "requires exactly one matching discrete Vulkan GPU"

/** tts-server reads its address before any other flag, and llama-server takes one too. */
const LIST_DEVICES = ["--host", "127.0.0.1", "--port", "1", "--list-devices"]
const LISTED_DEVICE = /^\s+(\w+): (.+) \(\d+ MiB, \d+ MiB free\)$/gm
const DEVICE_IN_USE = /using device (\S+) \(.*\) \(([^()]+)\) - \d+ MiB free/g

const twinsOf = (gpus: ReadonlyArray<GPUMemory>, gpu: GPUMemory) => gpus.filter((g) => g.name === gpu.name)

/**
 * The name llama.cpp gives the GPU. It lists devices by model name alone; the Vulkan loader orders
 * twins by PCI address, as nvidia-smi does.
 */
const deviceName = (listing: string, gpu: GPUMemory, twins: ReadonlyArray<GPUMemory>): string | undefined => {
  const devices = [...listing.matchAll(LISTED_DEVICE)].map(([, device, name]) => ({ device: device!, name: name! }))
  const cuda = devices.find((d) => d.device === "CUDA0") // the only one CUDA_VISIBLE_DEVICES leaves
  return (cuda ?? devices.filter((d) => d.name === gpu.name)[twins.indexOf(gpu)])?.device
}

const installDriver = "Install NVIDIA's Vulkan driver"

/** Whether this llama-server can use the planned GPU; undefined when it doesn't answer. */
export const seesGpu = Effect.fnUntraced(function* (bin: string, gpus: ReadonlyArray<GPUMemory>, gpu: GPUMemory) {
  const listing = yield* askProgram({ bin, env: { CUDA_VISIBLE_DEVICES: gpu.uuid } }, LIST_DEVICES)
  return listing === undefined ? undefined : deviceName(listing, gpu, twinsOf(gpus, gpu)) !== undefined
})

const usesOnly = (gpu: GPUMemory) =>
  Effect.fnUntraced(function* (proc: Process) {
    const log = (yield* startupLogWith(proc, "using device", PLACEMENT_SETTLE_MS)).toString("latin1")
    const used = [...log.matchAll(DEVICE_IN_USE)].map((m) => m[2]!)
    if (used.length > 0 && used.every((pci) => pci === gpu.pci)) return undefined
    return new PlacementError({
      code: "placement_mismatch",
      message: `The model was planned for GPU ${gpu.index} (${gpu.pci}), but ${proc.name} reported ${used.join(", ") || "no GPU"}, so it was stopped.`
    })
  })

const onListedDevice = Effect.fnUntraced(function* (
  command: LaunchCommand,
  gpus: ReadonlyArray<GPUMemory>,
  gpu: GPUMemory,
  needed: boolean
) {
  const listing = yield* askProgram(command, LIST_DEVICES)
  if (listing === undefined) return undefined
  const twins = twinsOf(gpus, gpu)
  const device = deviceName(listing, gpu, twins)
  if (device === undefined) {
    // Left to itself the engine takes any other GPU it finds, whose memory nobody planned with.
    if (!needed) return { ...command, args: [...command.args, "--device", "none"] }
    return yield* new LaunchError({
      code: "backend_unavailable",
      message: `${command.name} can't use ${gpu.name}, the GPU this model was planned for. ${installDriver}${command.name === "llama-server" ? ", or choose CPU-only placement for a chat model" : ""}.`
    })
  }
  const pinned = {
    ...command,
    args: [...command.args, "--device", device],
    env: { ...command.env, MTMD_BACKEND_DEVICE: device }
  }
  if (twins.length === 1) return pinned
  const onGpu = usesOnly(gpu)
  return {
    ...pinned,
    args: [...pinned.args, "-lv", "4"], // the level that prints the device in use
    verify: (proc: Process) =>
      Effect.flatMap(onGpu(proc), (refused) =>
        refused !== undefined ? Effect.succeed(refused) : (command.verify?.(proc) ?? Effect.undefined)
      )
  }
})

const takesPci = (program: Program, capability: string) =>
  Effect.map(askProgram(program, ["--localbase-capabilities"]), (answer) => answer?.trim() === capability)

/** Whether this whisper-server, which takes a PCI address, finds the GPU; undefined when it doesn't answer. */
const findsGpu = Effect.fnUntraced(function* (whisper: Program, gpu: GPUMemory) {
  // An empty model name ends the program after it has looked for the GPU.
  const args = ["--require-gpu-pci", gpu.pci, "--model", ""]
  const said = yield* askProgram(whisper, args, { combined: true, anyExit: true })
  return said === undefined ? undefined : !said.includes(NO_SUCH_GPU)
})

/** Whether this whisper-server can use the planned GPU; undefined when it can't say. */
export const whisperSeesGpu = Effect.fnUntraced(function* (bin: string, gpu: GPUMemory) {
  if (!(yield* takesPci({ bin }, WHISPER_CAPABILITY))) return undefined
  return yield* findsGpu({ bin }, gpu)
})

const byPciAddress = Effect.fnUntraced(function* (command: LaunchCommand, gpu: GPUMemory, capability: string) {
  if (!(yield* takesPci(command, capability))) return undefined
  if (capability === WHISPER_CAPABILITY && (yield* findsGpu(command, gpu)) === false) {
    yield* Effect.logWarning(
      `${gpu.name} can't be used for transcription, so it runs on the CPU. To use it, install NVIDIA's Vulkan driver, then restart LocalBase.`
    ).pipe(Effect.annotateLogs({ event: "runtime.gpu-not-usable", gpu_index: gpu.index }))
    return { ...command, args: [...command.args, "--no-gpu"] }
  }
  return { ...command, args: [...command.args, "--require-gpu-pci", gpu.pci] }
})

/**
 * Asks ggml not to use card memory that the processor can write to, where NVIDIA's Linux driver
 * refused some mappings and logged kernel errors (NV_ERR_NO_MEMORY). ggml only asks whether the variable
 * exists, so a person's "0" has to be taken out to mean off.
 */
const cardMemoryOnly = (env: LaunchCommand["env"]): NonNullable<LaunchCommand["env"]> => {
  const own = env?.[CARD_MEMORY_ONLY] ?? inherited()[CARD_MEMORY_ONLY]
  if (own === undefined) return { [CARD_MEMORY_ONLY]: "1" }
  return own === "0" || own === "" ? { [CARD_MEMORY_ONLY]: undefined } : {}
}

/**
 * The command, held to the planned GPU. `needed` is false for a model kept off the GPU, which runs
 * on the CPU when the engine can't use that GPU, as transcription always does. A target of undefined is the managed llama-server.
 * CUDA_VISIBLE_DEVICES can leave no planned GPU, but Vulkan ignores it and may still open the card.
 */
export const onPlannedGpu = Effect.fnUntraced(function* (
  gpus: ReadonlyArray<GPUMemory>,
  target: Target | undefined,
  needed: boolean,
  command: LaunchCommand,
  platform: NodeJS.Platform = process.platform
) {
  const gpu = plannedGpu(gpus)
  const accelerator = target === undefined ? "vulkan" : gpuAccelerator(target)
  if (gpus.length === 0 || accelerator === "") return command
  const unpinned: LaunchCommand =
    accelerator === "vulkan" && platform === "linux"
      ? { ...command, env: { ...command.env, ...cardMemoryOnly(command.env) } }
      : command
  if (gpu === undefined) return unpinned
  const named: LaunchCommand = { ...unpinned, env: { ...unpinned.env, CUDA_VISIBLE_DEVICES: gpu.uuid } }
  if (accelerator === "cuda") return named

  const adapter = target?.backend.adapter ?? "llama-server/v1"
  const capability = PCI_CAPABILITY[adapter]
  const listsDevices = adapter === "llama-server/v1" || adapter === "tts-server/v1"
  const pinned: LaunchCommand | undefined =
    capability !== undefined
      ? yield* byPciAddress(named, gpu, capability)
      : listsDevices
        ? yield* onListedDevice(named, gpus, gpu, needed)
        : undefined
  if (pinned === undefined && gpus.length > 1) {
    yield* Effect.logWarning(
      `${command.name} has no way to be told which GPU to use with ${accelerator}, so it may not use GPU ${gpu.index}.`
    ).pipe(Effect.annotateLogs({ event: "runtime.gpu-not-chosen", gpu_index: gpu.index }))
  }
  return pinned ?? named
})
