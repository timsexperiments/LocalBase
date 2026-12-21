// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime/output_redact_test.go and the admission events (admission_events.go).
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { admissionApiError, redactOutputURLs, settleAfterStop } from "../../src/runtime/events.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { controllerOf, demand, FakeHost, unsampled } from "../memory/memorytest.ts"

test("TestBackendOutputRedactsURLs", () => {
  const got = [
    "0.03.012 I srv  handle_media: downloading image from 'https://user:hunter2pw@example.test/a.png?sig=SECRETTOKEN&x=1#frag'",
    "listening on http://127.0.0.1:8080"
  ]
    .map(redactOutputURLs)
    .join("\n")
  for (const secret of ["hunter2pw", "SECRETTOKEN", "user:", "frag"]) expect(got).not.toContain(secret)
  for (const kept of ["example.test/a.png", "sig=REDACTED", "http://127.0.0.1:8080"]) expect(got).toContain(kept)
})

test("TestRedactOutputLeavesOtherTextAlone", () => {
  const line = "0.00.705 I load_tensors: offloaded 0/29 layers to GPU; ratio 1:2, see foo://"
  expect(redactOutputURLs(line)).toBe(line)
})

const host = (availGiB: number) =>
  new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 52 * GIB }, availGiB * GIB)

test("settleAfterStop waits for memory to come back", async () => {
  const h = host(10)
  const c = controllerOf(unsampled(h))
  setTimeout(() => (h.avail = 40 * GIB), 150)
  const began = Date.now()
  await Effect.runPromise(settleAfterStop(c, demand(20), 2000, 20))
  expect(Date.now() - began).toBeGreaterThanOrEqual(100)
})

test("settleAfterStop gives up at its limit with the refusal, as a 503", async () => {
  const c = controllerOf(unsampled(host(10)))
  const err = await Effect.runPromise(Effect.flip(settleAfterStop(c, demand(20), 100, 20)))
  expect(err.permanent).toBe(false)
  const api = admissionApiError(err)
  expect(api.status).toBe(503)
  expect(api.code).toBe("insufficient_memory")
  expect(api.headers?.["retry-after"]).toBe("5")
})

test("settleAfterStop answers a permanent shortfall at once, as a 422", async () => {
  const c = controllerOf(unsampled(host(10)))
  const began = Date.now()
  const err = await Effect.runPromise(Effect.flip(settleAfterStop(c, demand(100), 5000, 20)))
  expect(Date.now() - began).toBeLessThan(1000)
  expect(err.permanent).toBe(true)
  const api = admissionApiError(err)
  expect(api.status).toBe(422)
  expect(api.code).toBe("model_too_large")
  expect(api.headers).toBeUndefined()
})
