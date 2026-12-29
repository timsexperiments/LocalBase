// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What of the engine's own fields a chat may use. */
import { expect, test } from "bun:test"
import { Result } from "effect"
import { prepareChat } from "../../../src/gateway/infer/chat.ts"
import {
  checkEngineFields,
  MAX_GRAMMAR_BYTES,
  MAX_GRAMMAR_DEPTH,
  prepareEngineSchema
} from "../../../src/gateway/infer/engineFields.ts"
import { Checker, type Obj } from "../../../src/gateway/infer/validate.ts"

const problems = (fields: Obj) => {
  const c = new Checker()
  checkEngineFields(c, fields)
  return c.issues.map(({ path }) => path)
}
const nested = (depth: number) => `root ::= ${"(".repeat(depth)}"a"${")".repeat(depth)}`

test.each<[string, Obj, Array<string>]>([
  ["no limit on the reply", { n_predict: -1 }, ["n_predict"]],
  ["a limit that is no number", { n_predict: "9" }, ["n_predict"]],
  ["an adapter", { lora: [{ id: 0, scale: 1 }] }, ["lora"]],
  ["a grammar that is no text", { grammar: {} }, ["grammar"]],
  ["a deep grammar", { grammar: nested(MAX_GRAMMAR_DEPTH + 1) }, ["grammar"]],
  ["a deep one behind a token", { grammar: `root ::= <"> ${"(".repeat(100)}` }, ["grammar"]],
  ["a deep one behind a comment", { grammar: `# "\nroot ::= ${"(".repeat(100)}` }, ["grammar"]],
  ["a long grammar", { grammar: "#".repeat(MAX_GRAMMAR_BYTES + 1) }, ["grammar"]]
])("a chat with %s is refused", (_, fields, paths) => {
  expect(problems(fields)).toEqual(paths)
})

test.each<[string, Obj]>([
  ["a limit", { n_predict: 128 }],
  ["no grammar", { grammar: null }],
  ["a grammar", { grammar: nested(MAX_GRAMMAR_DEPTH) }],
  ["many groups side by side", { grammar: `root ::= ${'("a") '.repeat(500)}` }],
  ["brackets that are text", { grammar: `root ::= "${"(".repeat(500)}" [\\]${"(".repeat(500)}] # ${"(".repeat(500)}` }]
])("a chat with %s is not", (_, fields) => {
  expect(problems(fields)).toEqual([])
})

test("what chooses among a shared engine's slots and prompts is left out, and sampling is passed on", () => {
  const kept = {
    ...{ top_k: 40, min_p: 0.05, typical_p: 1, repeat_penalty: 1.1, mirostat: 2, samplers: ["top_k"], seed: 1 },
    ...{ dry_multiplier: 0.5, dry_allowed_length: 30, dry_penalty_last_n: 1024, n_predict: 5, grammar: 'root ::= "a"' },
    ...{ chat_template_kwargs: { enable_thinking: false }, reasoning_format: "none", timings_per_token: true }
  }
  const req: Obj = { ...kept, id_slot: 1, cache_prompt: false, n_cache_reuse: 64, backend_sampling: true }
  expect(problems(req)).toEqual([])
  prepareChat(req)
  expect(req).toEqual(kept)
})

test("the engine's json_schema keeps to the rules of response_format", () => {
  let deep: Obj = { type: "string" }
  for (let i = 0; i < 300; i++) deep = { type: "object", properties: { a: deep }, required: ["a"] }
  const object = { type: "object", properties: {}, required: [], additionalProperties: false }
  const isRefused = (json_schema: unknown) => Result.isFailure(prepareEngineSchema({ json_schema }))
  expect([deep, "x", [], object, null, undefined].map(isRefused)).toEqual([true, true, true, false, false, false])
})
