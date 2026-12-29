// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { admissionError } from "../../src/memory/admission.ts"
import { GIB, MIB } from "../../src/memory/estimate.ts"
import { bytesText, gibText, sizeText } from "../../src/memory/gib.ts"
import { refusalText } from "../../src/memory/refusal.ts"
import { linuxCpuModel, specs } from "../../src/memory/specs.ts"
import { hardwareStatus } from "../../src/memory/status.ts"

test.each([
  [bytesText(0), "0 bytes"],
  [bytesText(999), "999 bytes"],
  [bytesText(1000), "1.0 KB"],
  [bytesText(999_940), "999.9 KB"],
  [bytesText(999_960), "1.0 MB"],
  [bytesText(1e9 - 1), "1.0 GB"],
  [bytesText(1.5e9), "1.5 GB"],
  [gibText(-1), "an unknown amount"],
  [gibText(GIB / 4), "0.2 GiB"],
  [gibText(10 * GIB), "10.0 GiB"],
  [sizeText(4 * MIB), "4 MiB"],
  [sizeText(4 * MIB + 1), `${4 * MIB + 1} bytes`]
])("a size reads %s", (text, want) => {
  expect(text).toBe(want)
})

const arm = "processor\t: 0\nBogoMIPS\t: 48.00\nCPU implementer\t: 0x41\n"

test.each([
  ["model\t\t: 142\nmodel name\t: Intel(R) Core(TM) i7\nmodel name\t: other", "", "Intel(R) Core(TM) i7"],
  [`${arm}\nHardware\t: BCM2835\nModel\t\t: Raspberry Pi 4 Model B`, "", "Raspberry Pi 4 Model B"],
  [arm, "NVIDIA Jetson AGX Orin\0", "NVIDIA Jetson AGX Orin"],
  [arm, "", "arm64"],
  ["", "", "arm64"]
])("Linux's CPU in %j with the board %j is %s", (cpuinfo, board, want) => {
  expect(linuxCpuModel(cpuinfo, board, "arm64")).toBe(want)
})

const nvidiaGpus = [{ name: "NVIDIA GeForce RTX 3060", memoryMiB: 12288 }]
const mac = (ramGb: number) => ({ isAppleSilicon: true, ramGb })

test.each([
  [mac(64), "✅ Excellent fit for large"],
  [{ ...mac(128), gpuVramGb: 4 }, "✅ Excellent fit for large"],
  [mac(63), "✅ Good fit for medium"],
  [mac(32), "✅ Good fit for medium"],
  [mac(16), "⚠️ Good for entry"],
  [{ ...mac(8), nvidiaGpus }, "❌ Low memory."],
  [{ ramGb: 32, gpuVramGb: 4, nvidiaGpus }, "✅ Discrete NVIDIA GPU with 32 GiB of system memory"],
  [{ ramGb: 64, gpuVramGb: 16 }, "✅ Excellent fit for multi-model"],
  [{ gpuVramGb: 12 }, "✅ Good fit for 7B"],
  [{ gpuVramGb: 8 }, "⚠️ Tight fit for 7B"],
  [{ gpuVramGb: 7, ramGb: 64 }, "❌ Low VRAM."]
])("doctor's verdict on %j", (computer, verdict) => {
  expect(hardwareStatus(specs(computer))).toStartWith(verdict)
})

test("doctor's verdict doesn't count an NVIDIA GPU the engine can't use", () => {
  const verdict = hardwareStatus(specs({ ramGb: 32, nvidiaGpus }), {
    name: nvidiaGpus[0]!.name,
    models: "transcription"
  })
  expect(verdict).toStartWith(`⚠️ The engine can't use ${nvidiaGpus[0]!.name}, so transcription models run on the CPU`)
})

test("a refusal's message has its figures", () => {
  const figures = { requestedBytes: 12 * GIB, availableBytes: 30 * GIB, reserveBytes: 9 * GIB, pendingBytes: GIB }
  expect(admissionError({ reason: "system-memory", ...figures }).message).toBe(
    "insufficient memory (system-memory): needs 12.0 GiB, 20.0 GiB available above the 9.0 GiB reserve"
  )
})

const diagnostics = {
  ...{ measuredAvailable: 20 * GIB, reserve: 8 * GIB, pending: 0, requested: 14 * GIB, effectiveAvailable: 20 * GIB },
  ...{ capturedAt: 0, measuredPressure: "normal", safetyState: "healthy", recoverySamples: 0, confidence: "measured" }
}
const SHORT = "Not enough free memory to start the model"
const PRESSURE = "This computer is under memory pressure, so the model wasn't started."
const OURS = "Free memory from a loaded model or close other apps, then try again."
const OTHERS = "LocalBase has nothing loaded, so other apps are using this memory. Close other apps, then try again."

test.each([
  [
    { reason: "system-memory", reservedBytes: 6 * GIB, diagnostics },
    `${SHORT}: it needs 14.0 GiB, and 12.0 GiB is free after keeping 8.0 GiB for your computer. LocalBase's loaded models have 6.0 GiB reserved. ${OURS}`
  ],
  [{ reason: "system-memory", reservedBytes: 0, requestedBytes: 0 }, `${SHORT}. ${OTHERS}`],
  [
    { reason: "system-memory", reservedBytes: 0, diagnostics: { ...diagnostics, effectiveAvailable: -1 } },
    `${SHORT}: it needs 14.0 GiB. ${OTHERS}`
  ],
  [
    { reason: "memory-pressure", reservedBytes: 6 * GIB, requestedBytes: 2 * GIB },
    `${PRESSURE} It needs 2.0 GiB, and LocalBase's loaded models have 6.0 GiB reserved. ${OURS}`
  ],
  [{ reason: "memory-pressure", reservedBytes: 0, requestedBytes: 2 * GIB }, `${PRESSURE} It needs 2.0 GiB. ${OTHERS}`],
  [
    { reason: "memory-pressure", reservedBytes: 6 * GIB },
    `${PRESSURE} LocalBase's loaded models have 6.0 GiB reserved. ${OURS}`
  ],
  [
    { reason: "accelerator-memory" },
    "Insufficient available memory to start the requested runtime. Please try again shortly."
  ]
])("a refusal tells people what to do: %j", (fields, want) => {
  expect(refusalText(admissionError(fields), "the model")).toBe(want)
})
