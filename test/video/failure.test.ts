// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a failed video job tells its owner. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { type AdmissionDiagnostics, admissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { LaunchError, NotInstalledError } from "../../src/runtime/errors.ts"
import { videoError } from "../../src/video/errors.ts"
import { FREE_MEMORY_HINT, failureError, memoryMessage } from "../../src/video/failure.ts"

const recorded = JSON.parse(fs.readFileSync(join(import.meta.dir, "testdata/failures.json"), "utf8"))

/** Memory figures in GiB; -1 is not known. */
const figures = (requested: number, available: number, reserve: number): AdmissionDiagnostics => {
  const bytes = (gib: number) => (gib < 0 ? -1 : Math.trunc(gib * GIB))
  return {
    ...{ requested: bytes(requested), effectiveAvailable: bytes(available), reserve: bytes(reserve) },
    ...{ measuredAvailable: -1, pending: -1, capturedAt: 0, measuredPressure: "", safetyState: "" },
    ...{ recoverySamples: 0, confidence: "" }
  }
}

const refused = (reason: string, diagnostics?: AdmissionDiagnostics) =>
  admissionError({ reason, poolId: "system", ...(diagnostics && { diagnostics }) })

const failures: Record<string, Error> = {
  generic: videoError("boom"),
  pressure: refused("memory-pressure"),
  measurement: refused("measurement-unavailable"),
  "system-memory": refused("system-memory", figures(12, 15, 9.6)),
  "system-memory-unknown": refused("system-memory", figures(-1, -1, 9.6)),
  "accelerator-memory": refused("accelerator-memory", figures(30, 20, 2)),
  "gpu-working-set": admissionError({
    ...{ reason: "accelerator-memory", poolId: "gpu-working-set", requestedBytes: 50 * GIB, availableBytes: 48 * GIB },
    diagnostics: figures(20, -1, -1)
  }),
  consent: new NotInstalledError({ modelId: "wan2.1-t2v-1.3b-q8_0" })
}

test.each(Object.entries(failures))("a job that failed for %s says so as recorded", (name, error) => {
  expect(failureError(error)).toEqual(recorded[name])
})

test("a refused launch keeps its code only when it is the owner's to act on", () => {
  const told = (code: string) => failureError(new LaunchError({ code, message: "m" }))
  for (const code of ["model_hardware_ineligible", "experimental_model_not_allowed"]) {
    expect(told(code)).toEqual({ code, message: "m" })
  }
  expect(told("backend_unavailable")).toEqual({ code: "video_generation_failed" })
})

test("a refusal of the GPU's memory says how to free some", () => {
  const said = memoryMessage(admissionError({ reason: "accelerator-memory", poolId: "gpu-working-set" }))
  expect(FREE_MEMORY_HINT).toContain("Free memory from a loaded model")
  expect(said).toContain("Free memory from a loaded model, then try again.")
})
