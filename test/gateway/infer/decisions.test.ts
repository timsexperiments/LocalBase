// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** /v1/decisions is translated for the decision model, and only a sound prediction is passed on. */
import { expect, test } from "bun:test"
import { translateDecisions } from "../../../src/gateway/infer/decisions.ts"

const question = { type: "predicate", name: "flag", instructions: "Is it flagged?" }
const request = { model: "test", questions: [question], input: "test" }

test.each([
  ["a name used twice", { questions: [question, question] }],
  ["an unknown question", { questions: [{ type: "other" }] }],
  ["a choice used twice", { questions: [{ type: "choice", choices: [{ value: "x" }, { value: "x" }] }] }],
  [
    "an image",
    { input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.org/image.png" }] }] }
  ]
])("%s is refused", (_, change) => {
  expect(translateDecisions({ ...request, ...change })).toBeString()
})

test.each([
  ["no answer", {}],
  ["one out of range", { flag: { type: "noul", noul: 2 } }],
  ["one of another type", { flag: { type: "score", score: 0 } }]
])("%s from the model is not a prediction", (_, answers) => {
  const translated = translateDecisions(request)
  if (typeof translated === "string") throw new Error(translated)
  const usage = { input_tokens: 0, output_tokens: 1 }
  expect(translated.project({ model: "test", answers, usage })).toBeUndefined()
})
