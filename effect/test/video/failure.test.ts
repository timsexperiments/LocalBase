// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A failed job's error code and its memory refusal text.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type AdmissionDiagnostics, admissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { LaunchError, NotInstalledError } from "../../src/runtime/errors.ts"
import { FREE_MEMORY_HINT, failureError, memoryMessage } from "../../src/video/failure.ts"
import { videoError } from "../../src/video/errors.ts"

const expected = JSON.parse(readFileSync(join(import.meta.dir, "testdata/failures.json"), "utf8")) as Record<
  string,
  unknown
>

const gib = (f: number) => Math.trunc(f * GIB)
const diag = (requested: number, effective: number, reserve: number): AdmissionDiagnostics => ({
  requested,
  effectiveAvailable: effective,
  reserve,
  measuredAvailable: -1,
  pending: -1,
  capturedAt: 0,
  measuredPressure: "",
  safetyState: "",
  recoverySamples: 0,
  confidence: ""
})

const failures: Record<string, Error> = {
  generic: videoError("boom"),
  pressure: admissionError({ reason: "memory-pressure", poolId: "system" }),
  "accelerator-pressure": admissionError({ reason: "memory-pressure", poolId: "system" }),
  measurement: admissionError({ reason: "measurement-unavailable", poolId: "system" }),
  "system-memory": admissionError({
    reason: "system-memory",
    poolId: "system",
    diagnostics: diag(gib(12), gib(15), gib(9.6))
  }),
  "system-memory-unknown": admissionError({
    reason: "system-memory",
    poolId: "system",
    diagnostics: diag(-1, -1, gib(9.6))
  }),
  "accelerator-memory": admissionError({
    reason: "accelerator-memory",
    poolId: "system",
    diagnostics: diag(gib(30), gib(20), gib(2))
  }),
  "gpu-working-set": admissionError({
    reason: "accelerator-memory",
    poolId: "gpu-working-set",
    requestedBytes: gib(50),
    availableBytes: gib(48),
    diagnostics: diag(gib(20), -1, -1)
  }),
  consent: new NotInstalledError({ modelId: "wan2.1-t2v-1.3b-q8_0" })
}

test.each(Object.entries(failures))("video: projections failed-%s error", (name, err) => {
  expect<unknown>(failureError(err)).toEqual(expected[name])
})

test("launch refusals keep their code and message", () => {
  for (const code of ["model_hardware_ineligible", "experimental_model_not_allowed"]) {
    expect(failureError(new LaunchError({ code, message: "m" }))).toEqual({ code, message: "m" })
  }
  expect(failureError(new LaunchError({ code: "backend_unavailable", message: "m" }))).toEqual({
    code: "video_generation_failed"
  })
})

test("memory refusal wording (video)", () => {
  expect(FREE_MEMORY_HINT).toContain("Free memory from a loaded model")
  const working = memoryMessage(admissionError({ reason: "accelerator-memory", poolId: "gpu-working-set" }))
  expect(working).toContain("Free memory from a loaded model, then try again.")
})
