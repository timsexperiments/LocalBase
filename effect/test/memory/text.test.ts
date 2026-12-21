// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/memory: bytes_text_test.go, status_test.go, reserve_table_test.go, plus the refusal
 * sentences (refusal.go) and the error's text.
 */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { goFixed1 } from "../../src/obs/read.ts"
import { printable } from "../../src/termsafe/termsafe.ts"
import { AdmissionError, admissionError } from "../../src/memory/admission.ts"
import { type Reserve, reserveBytes, WARNING_RESERVE_MULTIPLIER } from "../../src/memory/controller.ts"
import { GIB, MIB } from "../../src/memory/estimate.ts"
import { bytesText, gibText, sizeText } from "../../src/memory/gib.ts"
import { appleWorkingSetHeuristic, type HostProvider } from "../../src/memory/host.ts"
import { refusalText } from "../../src/memory/refusal.ts"
import { specs, specsJson } from "../../src/memory/specs.ts"
import { hardwareStatus } from "../../src/memory/status.ts"
import { Effect } from "effect"
import { REPO } from "../fixture.ts"
import { controllerOf, failure, run, unsampled } from "./memorytest.ts"

test("sizes as people read them (TestBytesText)", () => {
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
  expect(gibText(GIB / 4)).toBe("0.2 GiB") // fmt rounds a tie to even
  expect(gibText(10 * GIB)).toBe("10.0 GiB")
  expect(sizeText(4 * MIB)).toBe("4 MiB")
  expect(sizeText(4 * MIB + 1)).toBe(`${4 * MIB + 1} bytes`)
})

test("doctor's verdict, every rung (TestHardwareStatus)", () => {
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

// The tables in docs/internals/memory-reserve.md, computed through the real admission and pressure
// code on a fake host, so the document cannot drift from the code. Only the first policy is the
// shipped default; the others are proposals.

class TableHost implements HostProvider {
  avail = 0
  constructor(readonly total: number) {}
  topology = () => ({
    unified: true,
    systemCapacity: this.total,
    gpuWorkingSetBytes: appleWorkingSetHeuristic(this.total)
  })
  snapshot = Effect.sync(() => ({ available: this.avail, pressure: "normal" }))
}

/** The proposed form: a share of memory between a floor and a cap (cap 0 means none). */
const clampReserve = (total: number, percent: number, floorGiB: number, capGiB: number): number => {
  let r = Math.max((total * percent) / 100, floorGiB * GIB)
  if (capGiB > 0) r = Math.min(r, capGiB * GIB)
  return Math.trunc(r)
}

const POLICIES: ReadonlyArray<readonly [string, (total: number) => number]> = [
  ["Today: 15%, at least 8 GiB", (t) => reserveBytes({ percent: 15, minimumGB: 8 }, t)],
  ["Option A: 10%, at least 2 GiB, at most 8 GiB", (t) => clampReserve(t, 10, 2, 8)],
  ["Option B: 10%, at least 3 GiB, at most 8 GiB", (t) => clampReserve(t, 10, 3, 8)],
  ["Option C: 10%, at least 3 GiB, no cap", (t) => clampReserve(t, 10, 3, 0)]
]

const gibs = (b: number) => goFixed1(b / GIB)

/** An exact byte reserve in the settings' terms. */
const reserveAsPolicy = (b: number): Reserve => ({ percent: 0, minimumGB: b / GIB })

const permanent = (e: unknown) => e instanceof AdmissionError && e.permanent

test.each(POLICIES)("the reserve table: %s (TestReserveTables)", async (heading, policy) => {
  const doc = fs.readFileSync(join(REPO, "docs/internals/memory-reserve.md"), "utf8")
  const at = doc.indexOf("### " + heading + "\n")
  expect(at).toBeGreaterThanOrEqual(0)
  let section = doc.slice(at + heading.length + 5)
  const end = section.indexOf("\n#")
  if (end >= 0) section = section.slice(0, end)
  for (const totalGiB of [8, 16, 24, 32, 64, 128]) {
    const total = totalGiB * GIB
    const reserve = policy(total)
    const warn = Math.ceil(reserve * WARNING_RESERVE_MULTIPLIER)
    const largest = Math.max(0, Math.min(total - reserve, appleWorkingSetHeuristic(total)))
    const host = new TableHost(total)
    const c = controllerOf(unsampled(host), reserveAsPolicy(reserve))
    const check = (model: number, avail: number) => {
      host.avail = avail
      return failure(
        c.checkAdmission({ unifiedBytes: model, hostBytes: 0, acceleratorBytes: model, confidence: "derived" })
      )
    }
    let row = `| ${totalGiB} | ${gibs(reserve)} | ${gibs(warn)} |`
    for (const modelGiB of [1, 4, 8]) {
      const model = modelGiB * GIB
      if (model > largest) {
        row += " can never load |"
        expect(permanent(await check(model, total))).toBe(true)
        continue
      }
      const need = Math.max(warn, model + reserve)
      row += " " + gibs(need) + " |"
      expect(await check(model, need)).toBeUndefined()
      const under = await check(model, need - MIB)
      expect(under !== undefined && !permanent(under)).toBe(true)
    }
    row += " " + gibs(largest) + " |"
    if (largest > 0) expect(await check(largest, total)).toBeUndefined()
    expect(permanent(await check(largest + MIB, total))).toBe(true)
    expect(section).toContain(row)
    // The pressure lines move with the reserve.
    for (const [avail, action] of [
      [warn, "allow"],
      [warn - MIB, "constrain"],
      [reserve - MIB, "emergency-stop"]
    ] as const) {
      if (avail < 0) continue
      host.avail = avail
      const fresh = controllerOf(host, reserveAsPolicy(reserve))
      expect([totalGiB, avail, (await run(fresh.poll())).action]).toEqual([totalGiB, avail, action])
    }
  }
})

test("a 24 GiB model on a 64 GiB Mac with 31 GiB free (TestReserveUserCase)", async () => {
  const runCase = (reserve: number) => {
    const host = new TableHost(64 * GIB)
    host.avail = 31 * GIB
    const c = controllerOf(unsampled(host), reserveAsPolicy(reserve))
    return failure(
      c.checkAdmission({ unifiedBytes: 24 * GIB, hostBytes: 0, acceleratorBytes: 24 * GIB, confidence: "derived" })
    )
  }
  expect(await runCase(reserveBytes({ percent: 15, minimumGB: 8 }, 64 * GIB))).toBeDefined()
  expect(await runCase(clampReserve(64 * GIB, 10, 3, 8))).toBeUndefined()
})
