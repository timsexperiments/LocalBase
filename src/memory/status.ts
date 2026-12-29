// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Doctor's verdict on this computer. */
import type { Specs } from "./specs.ts"

/** An NVIDIA GPU, and the models whose engine can't use it, such as "chat and embedding". */
export interface UnusableGpu {
  readonly name: string
  readonly models: string
}

/**
 * Doctor's one-line verdict: what size of models this computer suits, by its unified memory on
 * Apple silicon, else by an NVIDIA GPU, else by its GPU memory.
 */
export const hardwareStatus = (s: Specs, unusable?: UnusableGpu): string => {
  if (unusable !== undefined) {
    return `⚠️ The engine can't use ${unusable.name}, so ${unusable.models} models run on the CPU, with ${s.ramGb} GiB of system memory.`
  }
  if (s.osName === "Windows" && s.nvidiaGpus.length === 0)
    return "CPU inference. Start with a small model and check available RAM before loading larger models."
  if (s.isAppleSilicon && s.ramGb >= 64) {
    return "✅ Excellent fit for large developer-grade models (up to 32B/70B) using unified memory."
  }
  if (s.isAppleSilicon && s.ramGb >= 32)
    return "✅ Good fit for medium coding models (up to 14B/32B) using unified memory."
  if (s.isAppleSilicon && s.ramGb >= 16) {
    return "⚠️ Good for entry coding models (1.5B/7B), but larger models may slow down."
  }
  if (s.isAppleSilicon) return "❌ Low memory. Limit to small models (1.5B) and small contexts."
  if (s.nvidiaGpus.length > 0) {
    return `✅ Discrete NVIDIA GPU with ${s.ramGb} GiB of system memory: models are placed against the GPU's free memory, and what does not fit stays in system memory.`
  }
  if (s.gpuVramGb >= 16) return "✅ Excellent fit for multi-model coding setup (7B/14B models + local STT)."
  if (s.gpuVramGb >= 12) return "✅ Good fit for 7B models with plenty of context headroom."
  if (s.gpuVramGb >= 8) {
    return "⚠️ Tight fit for 7B models (warning: context growth may slow down), or perfect for 3B/1.5B models."
  }
  return "❌ Low VRAM. Focus on 1.5B/3B models or CPU offloading."
}
