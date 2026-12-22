// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { printable } from "../../src/termsafe/termsafe.ts"
import { admissionError } from "../../src/memory/admission.ts"
import { GIB, MIB } from "../../src/memory/estimate.ts"
import { bytesText, gibText, sizeText } from "../../src/memory/gib.ts"
import { refusalText } from "../../src/memory/refusal.ts"
import { specs, specsJson } from "../../src/memory/specs.ts"
import { hardwareStatus } from "../../src/memory/status.ts"

test("sizes as people read them", () => {
  for (const [n, want] of [
    [0, "0 bytes"],
    [1023, "1023 bytes"],
    [1024, "1.0 KiB"],
    [2 ** 20 - 52, "1023.9 KiB"], // 1023.949… KiB
    [2 ** 20 - 51, "1.0 MiB"], // 1023.950… KiB would round to 1024.0
    [2 ** 20 - 1, "1.0 MiB"],
    [2 ** 20, "1.0 MiB"],
    [2 ** 30 - 1, "1.0 GiB"],
    [2 ** 30, "1.0 GiB"],
    [2093796557, "2.0 GiB"], // 1.95 GiB and a byte: one decimal rounds it up
    [3 * 2 ** 30 + 300 * 2 ** 20, "3.3 GiB"],
    [1536 * 2 ** 20, "1.5 GiB"]
  ] as const) {
    expect([n, bytesText(n)]).toEqual([n, want])
  }
  expect(gibText(-1)).toBe("an unknown amount")
  expect(gibText(GIB / 4)).toBe("0.2 GiB") // ties round to even
  expect(gibText(10 * GIB)).toBe("10.0 GiB")
  expect(sizeText(4 * MIB)).toBe("4 MiB")
  expect(sizeText(4 * MIB + 1)).toBe(`${4 * MIB + 1} bytes`)
})

test("doctor's verdict, every rung", () => {
  const nvidia = [{ name: "NVIDIA GeForce RTX 3060", memoryMiB: 12288 }]
  for (const [s, want] of [
    [
      specs({ isAppleSilicon: true, ramGb: 64 }),
      "✅ Excellent fit for large developer-grade models (up to 32B/70B) using unified memory."
    ],
    [
      specs({ isAppleSilicon: true, ramGb: 128, gpuVramGb: 4 }),
      "✅ Excellent fit for large developer-grade models (up to 32B/70B) using unified memory."
    ],
    [
      specs({ isAppleSilicon: true, ramGb: 32 }),
      "✅ Good fit for medium coding models (up to 14B/32B) using unified memory."
    ],
    [
      specs({ isAppleSilicon: true, ramGb: 63 }),
      "✅ Good fit for medium coding models (up to 14B/32B) using unified memory."
    ],
    [
      specs({ isAppleSilicon: true, ramGb: 16 }),
      "⚠️ Good for entry coding models (1.5B/7B), but larger models may slow down."
    ],
    [
      specs({ isAppleSilicon: true, ramGb: 8, nvidiaGpus: nvidia }),
      "❌ Low memory. Limit to small models (1.5B) and small contexts."
    ],
    [
      specs({ ramGb: 32, gpuVramGb: 4, nvidiaGpus: nvidia }),
      "✅ Discrete NVIDIA GPU with 32 GB of system memory: models are placed against the GPU's free memory, and what does not fit stays in system memory."
    ],
    [specs({ ramGb: 64, gpuVramGb: 16 }), "✅ Excellent fit for multi-model coding setup (7B/14B models + local STT)."],
    [specs({ gpuVramGb: 12 }), "✅ Good fit for 7B models with plenty of context headroom."],
    [
      specs({ gpuVramGb: 8 }),
      "⚠️ Tight fit for 7B models (warning: context growth may slow down), or perfect for 3B/1.5B models."
    ],
    [specs({ gpuVramGb: 7, ramGb: 64 }), "❌ Low VRAM. Focus on 1.5B/3B models or CPU offloading."]
  ] as const) {
    const got = hardwareStatus(s)
    expect(got).toBe(want)
    expect(printable(got)).toBe(got)
  }
  expect(specsJson(specs())).toEqual({
    osName: "",
    ramGb: 0,
    cpuModel: "",
    gpuName: "",
    gpuVramGb: 0,
    isMac: false,
    isAppleSilicon: false
  })
})

describe("the error and the refusal in words", () => {
  test("Error()", () => {
    expect(
      admissionError({
        reason: "system-memory",
        requestedBytes: 12 * GIB,
        availableBytes: 30 * GIB,
        reserveBytes: 9 * GIB,
        pendingBytes: GIB
      }).message
    ).toBe("insufficient memory (system-memory): needs 12.0 GiB, 20.0 GiB available above the 9.0 GiB reserve")
  })

  const diag = {
    measuredAvailable: 20 * GIB,
    reserve: 8 * GIB,
    pending: 0,
    requested: 14 * GIB,
    effectiveAvailable: 20 * GIB,
    capturedAt: 0,
    measuredPressure: "normal",
    safetyState: "healthy",
    recoverySamples: 0,
    confidence: "measured"
  }
  test.each([
    [
      { reason: "system-memory", reservedBytes: 6 * GIB, diagnostics: diag },
      "Not enough free memory to start the model: it needs 14.0 GiB, and 12.0 GiB is free after keeping 8.0 GiB for your computer. LocalBase's loaded models have 6.0 GiB reserved. Free memory from a loaded model or close other apps, then try again."
    ],
    [
      { reason: "system-memory", reservedBytes: 0, requestedBytes: 0 },
      "Not enough free memory to start the model. LocalBase has nothing loaded, so other apps are using this memory. Close other apps, then try again."
    ],
    [
      { reason: "system-memory", reservedBytes: 0, diagnostics: { ...diag, effectiveAvailable: -1 } },
      "Not enough free memory to start the model: it needs 14.0 GiB. LocalBase has nothing loaded, so other apps are using this memory. Close other apps, then try again."
    ],
    [
      { reason: "memory-pressure", reservedBytes: 6 * GIB, requestedBytes: 2 * GIB },
      "This computer is under memory pressure, so the model wasn't started. It needs 2.0 GiB, and LocalBase's loaded models have 6.0 GiB reserved. Free memory from a loaded model or close other apps, then try again."
    ],
    [
      { reason: "memory-pressure", reservedBytes: 0, requestedBytes: 2 * GIB },
      "This computer is under memory pressure, so the model wasn't started. It needs 2.0 GiB. LocalBase has nothing loaded, so other apps are using this memory. Close other apps, then try again."
    ],
    [
      { reason: "memory-pressure", reservedBytes: 6 * GIB },
      "This computer is under memory pressure, so the model wasn't started. LocalBase's loaded models have 6.0 GiB reserved. Free memory from a loaded model or close other apps, then try again."
    ],
    [
      { reason: "accelerator-memory" },
      "Insufficient available memory to start the requested runtime. Please try again shortly."
    ]
  ])("%j", (fields, want) => {
    expect(refusalText(admissionError(fields), "the model")).toBe(want)
  })
})
