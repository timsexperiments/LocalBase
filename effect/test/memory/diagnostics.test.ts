// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Every refusal carries the recorded runtime.memory-admission-rejected attributes. */
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { join } from "node:path"
import { AdmissionError, admissionAttributes } from "../../src/memory/admission.ts"
import type { Reservation } from "../../src/memory/controller.ts"
import { type Demand, GIB } from "../../src/memory/estimate.ts"
import { controllerOf, failure, FakeHost, run, unsampled } from "./memorytest.ts"

interface GoldenDemand {
  readonly unifiedGiB: number
  readonly acceleratorGiB: number
  readonly confidence: string
}

interface Op {
  readonly op: string
  readonly gib?: number | null
  readonly id?: string
  readonly demand?: GoldenDemand
  readonly materialize?: boolean
  readonly releasing?: ReadonlyArray<string>
}

const recorded = (await Bun.file(join(import.meta.dir, "testdata/admission-diagnostics.json")).json()) as {
  readonly scenarios: Readonly<
    Record<string, { readonly ops: ReadonlyArray<Op>; readonly results: ReadonlyArray<unknown> }>
  >
}

const toDemand = (g: GoldenDemand | undefined): Demand => {
  const b = (v: number) => Math.round(v * GIB)
  return {
    unifiedBytes: b(g?.unifiedGiB ?? 0),
    hostBytes: b(g?.unifiedGiB ?? 0),
    acceleratorBytes: b(g?.acceleratorGiB ?? 0),
    confidence: g?.confidence ?? ""
  }
}

/** An error's attributes as JSON would carry them, with the timestamps reduced to their type. */
const attributeMap = (err: unknown): Record<string, unknown> => {
  if (!(err instanceof AdmissionError)) throw new Error(`not an admission error: ${String(err)}`)
  const m: Record<string, unknown> = {}
  for (const [k, v] of admissionAttributes(err)) m[k] = v
  for (const k of ["sample_captured_at_ms", "sample_age_ms"]) if (typeof m[k] === "number") m[k] = "number"
  return m
}

test.each(Object.entries(recorded.scenarios))("%s", async (_name, sc) => {
  const h = new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }, 0)
  const c = controllerOf(unsampled(h))
  const reservations = new Map<string, Reservation>()
  const got: Array<unknown> = []
  const result = (err: unknown) => got.push(err === undefined ? null : attributeMap(err))
  for (const op of sc.ops) {
    switch (op.op) {
      case "available":
        h.avail = op.gib === undefined || op.gib === null ? -1 : Math.round(op.gib * GIB)
        break
      case "poll":
        await run(c.poll())
        break
      case "reserve": {
        const r = await run(c.reserve(op.id ?? "", toDemand(op.demand)))
        if (op.materialize === true) r.materialize(4242)
        reservations.set(op.id ?? "", r)
        break
      }
      case "release":
        reservations.get(op.id ?? "")?.release()
        break
      case "check":
        result(await failure(c.checkAdmission(toDemand(op.demand), op.releasing ?? [])))
        break
      case "start": {
        const r = await run(Effect.result(c.reserve(op.id ?? "", toDemand(op.demand))))
        if (Result.isSuccess(r)) r.success.release()
        result(Result.isSuccess(r) ? undefined : r.failure)
        break
      }
    }
  }
  expect(got).toEqual([...sc.results])
})
