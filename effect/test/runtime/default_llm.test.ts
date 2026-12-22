// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The fit-aware default chat model: modelA (9B) is preferred, modelB (4B) is the fallback.
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { AdmissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { cloneConfig } from "../../src/store/config.ts"
import { DEFAULT_DWELL_MS, UPGRADE_MARGIN, UPGRADE_SAMPLES } from "../../src/runtime/defaultModel.ts"
import type { LLM } from "../../src/runtime/llm.ts"
import { capture } from "./logs.ts"
import { catalog, controller, installSparse, MODEL_A, MODEL_B, newTestLLM, run, StepHost } from "./llmtest.ts"

const newFixture = async (defaults: Array<string> | undefined) => {
  const host = new StepHost(50)
  const logs = capture()
  const { m } = await newTestLLM(controller(host), {}, logs.layer)
  let now = 1_000_000_000
  m.setClock(() => now)
  const cfg = cloneConfig(m.config())
  cfg.defaultLlms = defaults
  m.setConfig(cfg)
  const fits = async (id: string, margin: number) => (await run(m.fitsNow(id, margin))) === undefined
  // Find the memory levels from the admission check itself.
  let tight = 0
  let roomy = 0
  for (let g = 4; g <= 64 * 4; g++) {
    host.avail = (g * GIB) / 4
    const a = await fits(MODEL_A, 0)
    const b = await fits(MODEL_B, 0)
    if (tight === 0 && !a && b) tight = (g * GIB) / 4
    if (a && (await fits(MODEL_A, UPGRADE_MARGIN))) {
      roomy = (g * GIB) / 4 + GIB
      break
    }
  }
  if (tight === 0 || roomy === 0) throw new Error(`no memory level separates the models (${tight}, ${roomy})`)
  const decide = () => {
    now += DEFAULT_DWELL_MS + 1000
    return run(m.defaultModel(true).pipe(Effect.provide(logs.layer)))
  }
  return { m, host, logs, tight, roomy, decide, fits }
}

const resolve = async (m: LLM, model: string) => (await run(m.resolve(model))).modelId

test("default preferred fits", async () => {
  const f = await newFixture([MODEL_A, MODEL_B])
  f.host.avail = f.roomy
  expect(await f.decide()).toEqual({ modelId: MODEL_A, preferred: MODEL_A, reason: "" })
  expect(await resolve(f.m, "")).toBe(MODEL_A)
}, 30_000)

test("default falls back with reason", async () => {
  const f = await newFixture([MODEL_A, MODEL_B])
  f.host.avail = f.tight
  const c = await f.decide()
  expect(c.modelId).toBe(MODEL_B)
  expect(c.reason).toBe("Using Qwen3.5 4B: Qwen3.5 9B needs more free memory than is available.")
  expect(await resolve(f.m, "")).toBe(MODEL_B)
  const e = f.logs.events("model.default-selected")
  expect(e.length).toBeGreaterThan(0)
  expect(e[0]!.ann["preferred_model_id"]).toBe(MODEL_A)
  expect(e[0]!.ann["reason"]).toBe("insufficient_memory")
}, 30_000)

test("default moves back after hysteresis", async () => {
  const f = await newFixture([MODEL_A, MODEL_B])
  f.host.avail = f.tight
  expect((await f.decide()).modelId).toBe(MODEL_B)
  f.host.avail = f.roomy
  // Within the dwell nothing is re-evaluated.
  expect((await run(f.m.defaultModel(true))).modelId).toBe(MODEL_B)
  for (let i = 1; i < UPGRADE_SAMPLES; i++) {
    const c = await f.decide()
    expect(c.modelId).toBe(MODEL_B)
    expect(c.reason).toContain("fits again")
  }
  expect(await f.decide()).toMatchObject({ modelId: MODEL_A, reason: "" })
  // A sample that fits without the margin resets the count.
  f.host.avail = f.tight
  await f.decide()
  f.host.avail = f.roomy
  await f.decide()
  f.host.avail = f.tight + (f.roomy - f.tight) / 100 // A fits, not by the margin
  if ((await f.fits(MODEL_A, 0)) && !(await f.fits(MODEL_A, UPGRADE_MARGIN))) {
    await f.decide()
    f.host.avail = f.roomy
    await f.decide()
    expect((await f.decide()).modelId).toBe(MODEL_B)
  }
}, 30_000)

test("default none fits uses last", async () => {
  const f = await newFixture([MODEL_A, MODEL_B])
  f.host.avail = GIB
  expect((await f.decide()).modelId).toBe(MODEL_B)
  // The last default then gets the normal admission error.
  const r = await run(Effect.result(f.m.acquire(MODEL_B)))
  expect(Result.isFailure(r) && r.failure).toBeInstanceOf(AdmissionError)
}, 30_000)

test("explicit request is never substituted", async () => {
  const f = await newFixture([MODEL_A, MODEL_B])
  f.host.avail = f.tight
  await f.decide()
  expect(await resolve(f.m, MODEL_A)).toBe(MODEL_A)
  const r = await run(Effect.result(f.m.acquire(MODEL_A)))
  const err = Result.isFailure(r) ? r.failure : undefined
  expect(err).toBeInstanceOf(AdmissionError)
  expect(err instanceof AdmissionError && err.permanent).toBe(false)
}, 30_000)

test("default does not change mid stream", async () => {
  const f = await newFixture([MODEL_A, MODEL_B])
  f.host.avail = f.roomy
  expect((await f.decide()).modelId).toBe(MODEL_A)
  const l = await run(f.m.acquire(MODEL_A))
  f.host.avail = GIB // A could not start now, but it is streaming
  expect((await f.decide()).modelId).toBe(MODEL_A)
  l.release()
  // The resident, idle model is credited: it still fits where it runs.
  f.host.avail = f.tight
  expect((await f.decide()).modelId).toBe(MODEL_A)
}, 30_000)

test("single default is the active model", async () => {
  const f = await newFixture(undefined)
  f.host.avail = f.tight // even when it does not fit
  expect(await f.decide()).toMatchObject({ modelId: MODEL_A, reason: "" })
  expect(await resolve(f.m, "")).toBe(MODEL_A)
  expect(f.logs.events("model.default-selected")).toEqual([])
}, 30_000)

test("decision request does not become default", async () => {
  const decision = "clef-flash-q4_k_m"
  const activated: Array<string> = []
  let m!: LLM
  const f = await newTestLLM(controller(new StepHost(50)), {
    activate: (kind, id) =>
      Effect.sync(() => {
        activated.push(id)
        const next = cloneConfig(m.config())
        next.active[kind] = id
        m.setConfig(next)
      })
  })
  m = f.m
  installSparse(f.models, (await catalog()).byId(decision)!)
  const cfg = cloneConfig(m.config())
  cfg.selected["llm"] = [...(cfg.selected["llm"] ?? []), decision]
  m.setConfig(cfg)
  for (const id of [MODEL_B, decision]) (await run(m.acquire(id))).release()
  expect(activated).toEqual([MODEL_B])
  expect((await run(m.defaultModel(true))).modelId).toBe(MODEL_B)
  // A decision model already saved as the active LLM is never the default: the first selected chat
  // model is.
  const next = cloneConfig(m.config())
  next.active["llm"] = decision
  m.setConfig(next)
  expect((await run(m.defaultModel(true))).modelId).toBe(MODEL_A)
}, 30_000)
