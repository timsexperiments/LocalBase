// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/gateway/infer video_test.go (TestVideoGolden): the /v1/videos contract pinned to TS
// (tools/golden/video.ts), from the same testdata/video.json. Create-request validation messages,
// native input validation, qualification and mismatch messages for every catalog video model, and
// the job projections with their failure codes and messages.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { builtInCatalog } from "../../../src/catalog/catalog.ts"
import type { Checker } from "../../../src/gateway/infer/validate.ts"
import {
  projectVideoJob,
  qualifiedVideoInput,
  validateVideoCreate,
  videoProfileMismatchMessage
} from "../../../src/gateway/infer/videoContract.ts"
import { validVideoInput } from "../../../src/gateway/infer/videoInput.ts"
import { type AdmissionDiagnostics, admissionError } from "../../../src/memory/admission.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import { NotInstalledError } from "../../../src/runtime/errors.ts"
import { videoError } from "../../../src/video/errors.ts"
import type { Job } from "../../../src/video/jobs.ts"
import { REPO } from "../../fixture.ts"

interface Golden {
  readonly requests: Record<string, { readonly body: unknown; readonly message: string | null }>
  readonly inputs: { readonly cases: Record<string, unknown>; readonly valid: Record<string, boolean> }
  readonly models: ReadonlyArray<{
    readonly modelId: string
    readonly cases: ReadonlyArray<{
      readonly name: string
      readonly body: unknown
      readonly schema?: string | null
      readonly qualified?: unknown
      readonly mismatch?: string | null
    }>
  }>
  readonly projections: Record<string, unknown>
}

const golden = JSON.parse(readFileSync(join(REPO, "internal/gateway/infer/testdata/video.json"), "utf8")) as Golden // the golden file's shape

const message = (c: Checker): string | null => (c.ok() ? null : c.message())
const canonical = (v: unknown): unknown => JSON.parse(JSON.stringify(v))
const asObj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {} // checked

describe("video golden", () => {
  test("requests", () => {
    for (const [name, c] of Object.entries(golden.requests)) {
      expect([name, message(validateVideoCreate(c.body))]).toEqual([name, c.message])
    }
  })

  test("inputs", () => {
    for (const [name, body] of Object.entries(golden.inputs.cases)) {
      expect([name, validVideoInput(asObj(body))]).toEqual([name, golden.inputs.valid[name] ?? false])
    }
  })

  test("models", () => {
    const cat = builtInCatalog()
    expect(golden.models.length).toBeGreaterThan(0)
    for (const m of golden.models) {
      const spec = cat.byId(m.modelId)
      for (const c of m.cases) {
        const label = `${m.modelId} ${c.name}`
        if (c.schema !== undefined && c.schema !== null) {
          expect([label, message(validateVideoCreate(c.body))]).toEqual([label, c.schema])
          continue
        }
        expect([label, message(validateVideoCreate(c.body))]).toEqual([label, null])
        const req = asObj(c.body)
        const q = qualifiedVideoInput(req, spec)
        expect([label, q === undefined ? null : canonical(q)]).toEqual([label, c.qualified ?? null])
        const mismatch = q === undefined ? videoProfileMismatchMessage(req, spec) : null
        expect([label, mismatch]).toEqual([label, c.mismatch ?? null])
      }
    }
  })

  test("projections", () => {
    const created = 1_760_000_000_123
    const terminal = 1_760_000_042_999
    const id = "6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab"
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
    const base: Job = {
      id,
      state: "queued",
      createdAt: created,
      terminalAt: undefined,
      artifact: undefined,
      failure: undefined,
      reason: ""
    }
    const jobs: Record<string, Job> = {
      queued: base,
      in_progress: { ...base, state: "in_progress" },
      completed: {
        ...base,
        state: "completed",
        terminalAt: terminal,
        artifact: { bytes: 123_456, mimeType: "video/mp4", format: "mp4", fps: 16, frames: 33 }
      }
    }
    for (const r of ["backend", "cancelled", "deadline", "shutdown"]) {
      jobs["cancelled-" + r] = { ...base, state: "cancelled", terminalAt: terminal, reason: r }
    }
    for (const [name, f] of Object.entries(failures)) {
      jobs["failed-" + name] = { ...base, state: "failed", terminalAt: terminal, failure: f }
    }
    expect(Object.keys(jobs).length).toBe(Object.keys(golden.projections).length)
    for (const [name, j] of Object.entries(jobs)) {
      expect([name, canonical(projectVideoJob(j))]).toEqual([name, golden.projections[name]])
    }
  })
})
