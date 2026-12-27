// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading what a client sent: every problem is named, and no shape makes a reader throw. */
import { expect, test } from "bun:test"
import { anchorPattern, toolParam } from "../../../src/gateway/infer/chat.ts"
import { validateSpeech } from "../../../src/gateway/infer/speech.ts"
import {
  validateChat,
  validateDecision,
  validateEmbeddings,
  validateImageGeneration
} from "../../../src/gateway/infer/validate.ts"
import { validateVideoCreate } from "../../../src/gateway/infer/videoContract.ts"

const chat = { model: "m", messages: [{ role: "user", content: "hi" }] }

test.each([
  ["nothing", { ...chat, mirostat: 2 }, ""],
  [
    "each field, in order",
    { model: 3, messages: "x", temperature: 3, top_p: -1, stream: "yes", max_tokens: 0 },
    "Validation failed: model: Invalid input: expected string, received number, " +
      "messages: Invalid input: expected array, received string, " +
      "temperature: Too big: expected number to be <=2, " +
      "top_p: Too small: expected number to be >=0, " +
      "stream: Invalid input: expected boolean, received string, " +
      "max_tokens: Too small: expected number to be >0"
  ],
  ["a missing field", { messages: chat.messages }, "model: Invalid input: expected string, received undefined"],
  ["no messages", { ...chat, messages: [] }, "messages: Too small: expected array to have >=1 items"],
  [
    "a role",
    { ...chat, messages: [{ role: "bot", content: "x" }] },
    'messages.0.role: Invalid input: expected "system" | "developer" | "user" | "assistant" | "tool"'
  ],
  [
    "an empty assistant message",
    { ...chat, messages: [{ role: "assistant" }] },
    "messages.0: assistant messages require content, reasoning, tool_calls, or refusal"
  ],
  [
    "a tool result for no call",
    { ...chat, messages: [{ role: "tool", content: "x" }] },
    "messages.0.tool_call_id: Too small: expected string to have >=1 characters"
  ],
  ["a stop word", { ...chat, stop: ["a", 1] }, "stop.1: Invalid input: expected string, received number"],
  ["a bias", { ...chat, logit_bias: { "1": "x" } }, "logit_bias.1: Invalid input: expected number, received string"],
  ["no more than a hundred", { ...chat, messages: Array(150).fill({ role: "nope" }) }, ", and more"]
])("a refused chat names %s", (_, request, says) => {
  const checked = validateChat(request)
  expect(checked.ok()).toBe(says === "")
  if (says !== "") expect(checked.message()).toContain(says)
})

test.each([
  ["", {}],
  ["", { tools: [] }],
  ["", { tool_choice: "none" }],
  ["tools", { tools: [{}] }],
  ["tool_choice", { tool_choice: "auto" }],
  ["messages[1]", { messages: [{ role: "user" }, { role: "tool" }] }]
])("%p is what asks for tools in %j", (param, extra) => {
  expect(toolParam({ ...chat, ...extra })).toBe(param)
})

test.each([
  ["a", "^a$"],
  ["^a$", "^a$"],
  ["a|b", "^(?:a|b)$"],
  ["a\\$", "^a\\$$"],
  ["^a", "^a$"]
])("the pattern %p is anchored as %p", (pattern, anchored) => {
  expect(anchorPattern(pattern)).toBe(anchored)
})

test("a prompt can't carry the image backend's own arguments", () => {
  expect(validateImageGeneration({ prompt: "a cat <SD_cpp_extra_args>{}" }).message()).toContain("must not contain")
})

test("no body makes a reader throw", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }
  const call = { id: "a", type: "function", function: { name: "n", arguments: "{}" } }
  for (const body of [
    {},
    { model: "" },
    { model: "m", messages: [{ role: "user", content: [image] }] },
    { model: "m", messages: [{ role: "assistant", tool_calls: [call] }] },
    { messages: [1, null, [], {}], stop: [1], tools: [1, { type: "function" }], tool_choice: call },
    { response_format: { type: "json_schema", json_schema: { name: "a", schema: { type: "object" } } } },
    { questions: { q: { type: "score", criteria: [1, 2] }, r: { type: "choice", criteria: { "": 1 } } }, files: [1] },
    { questions: { s: { type: "noul", criteria: { x: 1 } } } },
    { model: "m", input: [[1], ["a"], 1] },
    { model: "m", prompt: "x", n: 1, size: "1x1" },
    { model: "m", input: "x", voice: "v", speed: 1, instructions: "y", z: 1 }
  ]) {
    for (const validate of [validateChat, validateEmbeddings, validateDecision, validateImageGeneration]) {
      const checked = validate(body)
      if (!checked.ok()) expect(checked.error().status).toBe(400)
    }
    validateSpeech(body)
    validateVideoCreate(body)
  }
  for (const value of [null, [], 1]) {
    validateSpeech(value)
    validateVideoCreate(value)
  }
})
