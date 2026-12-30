// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { GIB } from "../../src/memory/estimate.ts"
import { admissionApiError, redactOutputURLs, settleAfterStop } from "../../src/runtime/events.ts"
import { demand } from "../memory/memorytest.ts"
import { controller, StepHost } from "./llmtest.ts"

test.each([
  [
    "handle_media: downloading image from 'https://user:hunter2pw@example.test/a.png?sig=SECRETTOKEN&x=1#frag'",
    /^handle_media: downloading image from 'https:\/\/example\.test\/a\.png\?(?!.*(SECRETTOKEN|frag)).*sig=REDACTED.*'$/
  ],
  ["listening on http://127.0.0.1:8080", /^listening on http:\/\/127\.0\.0\.1:8080$/],
  ["offloaded 0/29 layers to GPU; ratio 1:2, see foo://", /^offloaded 0\/29 layers to GPU; ratio 1:2, see foo:\/\/$/]
])("backend output keeps its text but not its URLs' secrets: %s", (line, want) => {
  expect(redactOutputURLs(line)).toMatch(want)
})

test("a stop's memory is waited for", async () => {
  const host = new StepHost(10)
  setTimeout(() => (host.avail = 40 * GIB), 150)
  const began = Date.now()
  await Effect.runPromise(settleAfterStop(controller(host), demand(20), 2000, 20))
  expect(Date.now() - began).toBeGreaterThanOrEqual(100)
})

test.each([
  ["may fit later", 20],
  ["never fits", 100]
])("a refusal for a peak seen here says how to clear it, when the model %s", async (_, neededGiB) => {
  const refused = async (confidence: string) => {
    const admission = controller(new StepHost(10)).checkAdmission({ ...demand(neededGiB), confidence })
    return admissionApiError(await Effect.runPromise(Effect.flip(admission))).message
  }
  expect(await refused("observed")).toContain("local-base models forget-peaks")
  expect(await refused("measured")).not.toContain("forget-peaks")
})

test.each([
  ["that may fit later, at the limit", 20, 100, { status: 503, code: "insufficient_memory", retryAfter: "5" }],
  ["that never fits, at once", 100, 60_000, { status: 422, code: "model_too_large", retryAfter: undefined }]
])("waiting for memory gives up on a model %s", async (_, neededGiB, limitMs, want) => {
  const settling = settleAfterStop(controller(new StepHost(10)), demand(neededGiB), limitMs, 20)
  const { status, code, headers } = admissionApiError(await Effect.runPromise(Effect.flip(settling)))
  expect({ status, code, retryAfter: headers?.["retry-after"] }).toEqual(want)
})
