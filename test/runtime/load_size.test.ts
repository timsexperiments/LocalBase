// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A chat model loads smaller, then into the reserve, before it is refused for memory.
import { expect, test } from "bun:test"
import { AdmissionError } from "../../src/memory/admission.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { Config } from "../../src/store/config.ts"
import { controller, MODEL_A, newTestLLM, run, StepHost, use } from "./llmtest.ts"

class Mac extends StepHost {
  readonly reportsPressure = true
}

/** How MODEL_A loads with this much available: its context, whether it is reduced, and whether it took from the reserve. */
const loadWith = async (host: StepHost, settings: Partial<Config> = {}) => {
  const memory = controller(host)
  const { m } = await newTestLLM(memory)
  m.setConfig({ ...m.config(), ctxSize: 32768, ...settings })
  const refused = await use(m, MODEL_A)
  if (refused !== undefined) return refused
  const { plan } = m.running()
  return [plan!.ctxSize, plan!.reduced, plan!.promptCacheMiB, memory.tight()]
}

test.each([
  ["plenty", 48, [32768, false, 2048, false]],
  ["too little for the prompt cache", 22, [32768, true, 0, false]],
  ["too little for the whole context", 19, [16384, true, 0, false]],
  ["less than any size leaves the reserve", 14, [8192, true, 0, true]]
])("with %s free", async (_, available, want) => {
  expect(await loadWith(new Mac(available))).toEqual(want)
})

test("a context someone fixed is kept, in the reserve if need be", async () => {
  expect(await loadWith(new Mac(16), { ctxMode: "explicit" })).toEqual([32768, true, 0, true])
})

test("a refusal gives the figures of the smallest load", async () => {
  const refused = await loadWith(new Mac(8))
  expect(refused).toBeInstanceOf(AdmissionError)
  const { permanent, requestedBytes, reserveBytes } = refused as AdmissionError
  expect([permanent, requestedBytes < 9 * GIB, reserveBytes]).toEqual([false, true, Math.trunc((9.6 * GIB) / 3)])
})

test("a system that doesn't report its pressure keeps the whole reserve", async () => {
  expect(await loadWith(new StepHost(14))).toBeInstanceOf(AdmissionError)
})

test("a preview answers as the load would", async () => {
  const { m } = await newTestLLM(controller(new Mac(14)))
  const { preview, demand } = await run(m.previewAdmission(MODEL_A, false))
  expect([preview.err, demand.tight]).toEqual([undefined, true])
})
