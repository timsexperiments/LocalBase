// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { translateDecisions } from "../../../src/gateway/infer/decisions.ts"
const q = { type: "predicate", name: "flag", instructions: "Is it flagged?" }
test("decision adapters reject duplicate IDs, unsupported inputs and invalid predictions", () => {
  const base = { model: "test", questions: [q], input: "test" }
  for (const change of [
    { questions: [q, q] },
    { questions: [{ type: "other" }] },
    { input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.org/image.png" }] }] },
    { questions: [{ type: "choice", choices: [{ value: "x" }, { value: "x" }] }] }
  ]) {
    expect(typeof translateDecisions({ ...base, ...change })).toBe("string")
  }
  const parsed = translateDecisions(base)
  if (typeof parsed === "string") throw Error(parsed)
  for (const answers of [{}, { flag: { type: "noul", noul: 2 } }, { flag: { type: "score", score: 0 } }]) {
    expect(parsed.project({ model: "test", answers, usage: { input_tokens: 0, output_tokens: 1 } })).toBeUndefined()
  }
})
