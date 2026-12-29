// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { delta, events, script } from "./support.ts"

const chat = await script("chat-stream")
const { titleFrom } = await script("chat-core")

describe("inline reasoning", () => {
  test.each([
    ["<think>plan</think>The answer is 4.", "The answer is 4.", "plan"],
    ["  <think>a</think>\n\nb", "b", "a"],
    ["No thinking, but <think> is mentioned.", "No thinking, but <think> is mentioned.", ""],
    ["<think>unterminated", "", "unterminated"],
    ["<thi", "<thi", ""],
    ["Answer first <think>not reasoning</think>", "Answer first <think>not reasoning</think>", ""]
  ])("%j splits the same however it is chunked", (text, content, reasoning) => {
    for (let size = 1; size <= text.length; size++) {
      const splitter = chat.thinkSplitter()
      const parts: Array<{ content: string; reasoning: string }> = []
      for (let i = 0; i < text.length; i += size) parts.push(splitter.push(text.slice(i, i + size)))
      parts.push(splitter.flush())
      expect({
        // Blank lines after the reasoning survive when they arrive in a later chunk.
        content: parts
          .map((p) => p.content)
          .join("")
          .trimStart(),
        reasoning: parts.map((p) => p.reasoning).join("")
      }).toEqual({ content, reasoning })
    }
  })
})

const read = async (response: Response) => {
  let text = ""
  let reasoning = ""
  const calls = await chat.streamText(
    response,
    (part: string) => (text += part),
    (part: string) => (reasoning += part)
  )
  return { text, reasoning, calls }
}

describe("a chat stream", () => {
  test("content, reasoning and a tool call arriving in pieces", async () => {
    const got = await read(
      events(
        delta({ reasoning_content: "hm" }),
        delta({ content: "Hi" }),
        delta({ tool_calls: [{ index: 0, id: "call_", function: { name: "generate_", arguments: '{"a"' } }] }),
        delta({ tool_calls: [{ index: 0, id: "1", function: { name: "image", arguments: ":1}" } }] }),
        "[DONE]"
      )
    )
    expect(got).toEqual({
      text: "Hi",
      reasoning: "hm",
      calls: [{ id: "call_1", type: "function", function: { name: "generate_image", arguments: '{"a":1}' } }]
    })
  })

  test("says why the model stopped, with the engine's counts", async () => {
    const timings = { predicted_n: 9 }
    const said: Array<unknown> = []
    const end = { choices: [{ index: 0, delta: {}, finish_reason: "length" }], timings }
    const ended = (...why: Array<unknown>) => said.push(why)
    await chat.streamText(events(delta({ content: "Hi" }), end, "[DONE]"), () => {}, undefined, ended)
    expect(said).toEqual([["length", timings]])
  })

  test.each([
    ["an error event", events({ error: { message: "Out of memory.", code: "model_too_large" } }), "Out of memory."],
    ["a stream cut short", events(delta({ content: "Hi" })), "Connection ended before the response finished."],
    ["a tool call with no ID", events(delta({ tool_calls: [{ index: 0 }] }), "[DONE]"), "Malformed tool call"]
  ])("%s fails", async (_, response, message) => {
    await expect(read(response)).rejects.toThrow(message)
  })
})

test.each([
  ["Plan a three day trip with kids. Keep it cheap.", "Plan a three day trip"],
  ["Why not?", "Why not"],
  ["???", "???"],
  ["", "Attachments"],
  ["x".repeat(80), "x".repeat(60)]
])("a chat started with %j is named %j", (text, title) => {
  expect(titleFrom(text)).toBe(title)
})
