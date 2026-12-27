// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The NVIDIA GPUs of a pretend computer. */
import type { GPUMemory } from "../../src/memory/specs.ts"

const MIB = 2 ** 20

/** An RTX 3060 at the PCI bus after its index. */
export const nvidiaGpu = (index: number, over: Partial<GPUMemory> = {}): GPUMemory => ({
  ...{ index, name: "NVIDIA GeForce RTX 3060", uuid: `GPU-${index}a2b`, pci: `0000:0${index + 1}:00.0` },
  ...{ freeBytes: 11899 * MIB, totalBytes: 12288 * MIB },
  ...over
})

/** What the fake backend's Vulkan sees of them, in this order (GGML_FAKE_GPUS). */
export const vulkanGpus = (...gpus: ReadonlyArray<GPUMemory>): string => gpus.map((g) => `${g.name}@${g.pci}`).join(",")
