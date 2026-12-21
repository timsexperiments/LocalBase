// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The chat request checks (internal/gateway/infer validate.go), as the earlier Effect slice pinned them.
import { describe, expect, test } from "bun:test"
import { toolParam } from "../../../src/gateway/infer/chat.ts"
import { validateChat } from "../../../src/gateway/infer/validate.ts"

const ok = { model: "m", messages: [{ role: "user", content: "hi" }] }

describe("validateChat", () => {
  test("accepts a minimal request and unknown fields", () => {
    expect(validateChat({ ...ok, mirostat: 2 }).ok()).toBe(true)
  })

  test("reports issues in order, with Go's wording", () => {
    const r = validateChat({
      model: 3,
      messages: "x",
      temperature: 3,
      top_p: -1,
      stream: "yes",
      max_tokens: 0
    })
    expect(r.message()).toBe(
      "Validation failed: model: Invalid input: expected string, received number, " +
        "messages: Invalid input: expected array, received string, " +
        "temperature: Too big: expected number to be <=2, " +
        "top_p: Too small: expected number to be >=0, " +
        "stream: Invalid input: expected boolean, received string, " +
        "max_tokens: Too small: expected number to be >0"
    )
  })

  test("missing fields say undefined", () => {
    expect(validateChat({}).message()).toContain("model: Invalid input: expected string, received undefined")
  })

  test("empty messages names the param", () => {
    const r = validateChat({ model: "m", messages: [] })
    expect(r.error().param).toBe("messages")
    expect(r.message()).toBe("Validation failed: messages: Too small: expected array to have >=1 items")
  })

  test("checks roles and assistant content", () => {
    const r = validateChat({
      model: "m",
      messages: [{ role: "bot", content: "x" }, { role: "assistant" }]
    })
    expect(r.message()).toContain(
      'messages.0.role: Invalid input: expected "system" | "developer" | "user" | "assistant" | "tool"'
    )
    expect(r.message()).toContain("messages.1: assistant messages require content, reasoning, tool_calls, or refusal")
  })

  test("tool messages need a tool_call_id", () => {
    expect(validateChat({ model: "m", messages: [{ role: "tool", content: "x" }] }).message()).toContain(
      "messages.0.tool_call_id: Too small: expected string to have >=1 characters"
    )
  })

  test("stop and logit_bias", () => {
    const r = validateChat({ ...ok, stop: ["a", 1], logit_bias: { "1": "x" } })
    expect(r.message()).toContain("stop.1: Invalid input: expected string, received number")
    expect(r.message()).toContain("logit_bias.1: Invalid input: expected number, received string")
  })

  test("caps the issue list at 100", () => {
    const messages = Array.from({ length: 150 }, () => ({ role: "nope" }))
    expect(validateChat({ model: "m", messages }).message().endsWith(", and more")).toBe(true)
  })
})

describe("toolParam", () => {
  test("names the first tool field", () => {
    expect(toolParam(ok)).toBe("")
    expect(toolParam({ ...ok, tools: [] })).toBe("")
    expect(toolParam({ ...ok, tools: [{}] })).toBe("tools")
    expect(toolParam({ ...ok, tool_choice: "none" })).toBe("")
    expect(toolParam({ ...ok, tool_choice: "auto" })).toBe("tool_choice")
    expect(toolParam({ model: "m", messages: [{ role: "user" }, { role: "tool" }] })).toBe("messages[1]")
  })
})
