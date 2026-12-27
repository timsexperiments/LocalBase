// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * llama.cpp's placement lines for a GGUF model: an override for each expert tensor of the first
 * --n-cpu-moe layers, then the offloaded layer count and the compute buffer.
 */
import { GgufError, readHeaderSync, readTensorTableSync } from "../../../src/gguf/gguf.ts"
import { say } from "./wire.ts"

const EXPERT = /^blk\.(\d+)\.ffn_(up|down|gate|gate_up)_(ch|)exps/

export const placementLines = (model: string, gpuLayers: number, cpuMoE: number) => {
  const header = readHeaderSync(model, (key) => key.endsWith(".block_count"))
  if (header instanceof GgufError) return
  const blocks = [...header.values()].findLast((value) => typeof value === "number") ?? 0
  const tensors = readTensorTableSync(model)
  let misplace = process.env["GGML_FAKE_PLACEMENT_BUG"] === "cuda0"
  for (const tensor of tensors instanceof GgufError ? [] : tensors) {
    const layer = EXPERT.exec(tensor.name)?.[1]
    if (layer === undefined || Number(layer) >= cpuMoE) continue
    const buffer = misplace ? "CUDA0" : "CPU"
    misplace = false
    say(`tensor ${tensor.name} ([${tensor.dims.join(" ")}] f32) buffer type overridden to ${buffer}`)
  }
  const total = blocks + 1
  if (process.env["GGML_FAKE_NO_GPU_LINES"]) return say("main: Available devices: (none)")
  say(`load_tensors: offloaded ${gpuLayers < 0 || gpuLayers > total ? total : gpuLayers}/${total} layers to GPU`)
  say(`sched_reserve:      CUDA0 compute buffer size = ${process.env["GGML_FAKE_COMPUTE_MIB"] || "100"} MiB`)
  // Real startup logs can hold bytes that are not UTF-8.
  say(Buffer.from("\xff\xfe invalid bytes in the startup log\n", "latin1"))
}
