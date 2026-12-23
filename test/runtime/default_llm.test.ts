// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The chat model used when a request names none: MODEL_A is preferred, MODEL_B the fallback.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { AdmissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { DEFAULT_DWELL_MS, UPGRADE_MARGIN, UPGRADE_SAMPLES } from "../../src/runtime/defaultModel.ts"
import type { LLM } from "../../src/runtime/llm.ts"
import type { Config } from "../../src/store/config.ts"
import { controller, installSparse, MODEL_A, MODEL_B, newTestLLM, run, StepHost, use } from "./llmtest.ts"
import { capture } from "./logs.ts"

/** A runtime with these defaults, and the memory levels where only MODEL_B fits and where both do easily. */
const choosing = async (defaultLlms: Config["defaultLlms"]) => {
  const host = new StepHost(50)
  const logs = capture()
  const { m } = await newTestLLM(controller(host), {}, logs.layer)
  let now = 1_000_000_000
  m.setClock(() => now)
  m.setConfig({ ...m.config(), defaultLlms })
  const fits = async (availableBytes: number, id: string, margin = 0) => {
    host.avail = availableBytes
    return (await run(m.fitsNow(id, margin))) === undefined
  }
  const lowest = async (holds: (bytes: number) => Promise<boolean>) => {
    for (let bytes = 4 * GIB; bytes <= 64 * GIB; bytes += GIB / 4) if (await holds(bytes)) return bytes
    throw new Error("no memory level separates the models")
  }
  const tight = await lowest(async (bytes) => !(await fits(bytes, MODEL_A)) && (await fits(bytes, MODEL_B)))
  const roomy = GIB + (await lowest((bytes) => fits(bytes, MODEL_A, UPGRADE_MARGIN)))
  const barely = await lowest(
    async (bytes) => (await fits(bytes, MODEL_A)) && !(await fits(bytes, MODEL_A, UPGRADE_MARGIN))
  )
  const decide = async (availableBytes: number, waitMs = DEFAULT_DWELL_MS + 1000) => {
    host.avail = availableBytes
    now += waitMs
    return run(m.defaultModel(true).pipe(Effect.provide(logs.layer)))
  }
  return { m, logs, tight, roomy, barely, decide }
}

const resolve = async (m: LLM, model: string) => (await run(m.resolve(model))).modelId

test("the first default that fits is used, and falling back says why", async () => {
  const f = await choosing([MODEL_A, MODEL_B])
  expect(await f.decide(f.roomy)).toEqual({ modelId: MODEL_A, preferred: MODEL_A, reason: "" })
  expect(await resolve(f.m, "")).toBe(MODEL_A)
  const reason = "Using Qwen3.5 4B: Qwen3.5 9B needs more free memory than is available."
  expect(await f.decide(f.tight)).toMatchObject({ modelId: MODEL_B, reason })
  expect(await resolve(f.m, "")).toBe(MODEL_B)
  const ann = f.logs.events("model.default-selected").at(-1)!.ann
  expect(ann).toMatchObject({ preferred_model_id: MODEL_A, reason: "insufficient_memory" })
}, 30_000)

test("the preferred default returns once it has fitted easily for a while", async () => {
  const f = await choosing([MODEL_A, MODEL_B])
  await f.decide(f.tight)
  expect((await f.decide(f.roomy, 0)).modelId).toBe(MODEL_B)
  const samples = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const choice = await f.decide(f.roomy)
      expect(choice.modelId).toBe(MODEL_B)
      expect(choice.reason).toContain("fits again")
    }
  }
  await samples(UPGRADE_SAMPLES - 1)
  expect((await f.decide(f.barely)).modelId).toBe(MODEL_B)
  await samples(UPGRADE_SAMPLES - 1)
  expect(await f.decide(f.roomy)).toMatchObject({ modelId: MODEL_A, reason: "" })
}, 30_000)

test("when no default fits the last one is used, and refused as any model is", async () => {
  const f = await choosing([MODEL_A, MODEL_B])
  expect((await f.decide(GIB)).modelId).toBe(MODEL_B)
  expect(await use(f.m, MODEL_B)).toBeInstanceOf(AdmissionError)
}, 30_000)

test("a model asked for by name is never replaced", async () => {
  const f = await choosing([MODEL_A, MODEL_B])
  await f.decide(f.tight)
  expect(await resolve(f.m, MODEL_A)).toBe(MODEL_A)
  const refused = await use(f.m, MODEL_A)
  expect(refused).toBeInstanceOf(AdmissionError)
  expect(refused).toMatchObject({ permanent: false })
}, 30_000)

test("the default stays with the running model, busy or idle", async () => {
  const f = await choosing([MODEL_A, MODEL_B])
  await f.decide(f.roomy)
  const lease = await run(f.m.acquire(MODEL_A))
  expect((await f.decide(GIB)).modelId).toBe(MODEL_A)
  lease.release()
  expect((await f.decide(f.tight)).modelId).toBe(MODEL_A)
}, 30_000)

test("without a list of defaults the active model is used, whether it fits or not", async () => {
  const f = await choosing(undefined)
  expect(await f.decide(f.tight)).toMatchObject({ modelId: MODEL_A, reason: "" })
  expect(await resolve(f.m, "")).toBe(MODEL_A)
  expect(f.logs.events("model.default-selected")).toEqual([])
}, 30_000)

test("a decision model never becomes the default", async () => {
  const decision = "clef-flash-q4_k_m"
  const activated: Array<string> = []
  const { m, models } = await newTestLLM(controller(new StepHost(50)), {
    activate: (kind, id) =>
      Effect.sync(() => {
        activated.push(id)
        m.setConfig({ ...m.config(), active: { ...m.config().active, [kind]: id } })
      })
  })
  installSparse(models, m.d.catalog.byId(decision)!)
  m.setConfig({ ...m.config(), selected: { llm: [MODEL_A, MODEL_B, decision] } })
  for (const id of [MODEL_B, decision]) expect(await use(m, id)).toBeUndefined()
  expect(activated).toEqual([MODEL_B])
  expect((await run(m.defaultModel(true))).modelId).toBe(MODEL_B)
  m.setConfig({ ...m.config(), active: { llm: decision } })
  expect((await run(m.defaultModel(true))).modelId).toBe(MODEL_A)
}, 30_000)
