// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { asChat, ResponseOutput, type ToolNames } from "../../../src/gateway/infer/responses.ts"

const chunk = (delta: unknown, finish_reason: string | null = null) =>
  "data: " + JSON.stringify({ choices: [{ delta, finish_reason }] }) + "\n\n"
const done = "data: [DONE]\n\n"
test("function argument deltas preserve call IDs, ordering and the final reusable output", () => {
  const a = new ResponseOutput("local", 10000)
  const first = a.encode(
    chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: "{" } }] })
  )
  expect(first).toContain("response.function_call_arguments.delta")
  expect(first).not.toContain("response.completed")
  const last = a.encode(chunk({ tool_calls: [{ index: 0, function: { arguments: "}" } }] }, "tool_calls") + done)
  const events = (first + last)
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5)))
  const item = events.at(-1).response.output[0]
  expect(item).toMatchObject({ type: "function_call", name: "lookup", call_id: "call_1", arguments: "{}" })
  expect(events.find((e) => e.type === "response.function_call_arguments.done").item_id).toBe(item.id)
  expect(a.encode(done)).toBe("")
})
test("failed, malformed, oversized and truncated responses cannot report completion", () => {
  for (const s of [
    chunk({ content: "hi" }) + done,
    'data: {"error":{}}\n\n',
    chunk({ content: ".".repeat(512) }, "stop") + done,
    chunk({}, "tool_calls") + done
  ]) {
    const a = new ResponseOutput("local", 300)
    const out = a.encode(s)
    expect(out).toContain("response.failed")
    expect(out).not.toContain("response.completed")
    expect(a.failed).toBe(true)
  }
  const a = new ResponseOutput("local", 1000)
  expect(a.encode(chunk({ content: "part" }, "length") + done)).toContain("response.incomplete")
})

test("Codex namespaces round-trip in streamed and buffered calls without leaking metadata", () => {
  const names: ToolNames = new Map()
  const req = asChat(
    {
      model: "local",
      store: false,
      reasoning: { effort: "none" },
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "private",
      client_metadata: { session_id: "private" },
      input: [
        { role: "developer", content: "one" },
        { role: "developer", content: [{ type: "input_text", text: "two" }] },
        { role: "user", content: "read" },
        { type: "function_call", namespace: "files", name: "read", call_id: "c", arguments: "{}" },
        { type: "function_call_output", call_id: "c", output: [{ type: "input_text", text: "ok" }] }
      ],
      tools: [{ type: "namespace", name: "files", tools: [{ type: "function", name: "read" }] }],
      tool_choice: { type: "function", namespace: "files", name: "read" }
    },
    names
  )
  expect(req).toMatchObject({
    messages: [
      { role: "system", content: "one\n\ntwo" },
      { role: "user", content: "read" },
      { role: "assistant", tool_calls: [{ function: { name: "files__read" } }] },
      { role: "tool", content: "ok" }
    ],
    chat_template_kwargs: { enable_thinking: false },
    tools: [{ function: { name: "files__read" } }],
    tool_choice: { function: { name: "files__read" } }
  })
  expect(JSON.stringify(req)).not.toContain("private")
  const message = { tool_calls: [{ id: "c", index: 0, function: { name: "files__read", arguments: "{}" } }] }
  const want = { type: "function_call", namespace: "files", name: "read", call_id: "c", arguments: "{}" }
  expect(
    new ResponseOutput("local", 10000, names).json({ choices: [{ message, finish_reason: "tool_calls" }] })?.output[0]
  ).toMatchObject(want)
  const stream = new ResponseOutput("local", 10000, names).encode(chunk(message, "tool_calls") + done)
  const events = stream
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5)))
  expect(events.find((e) => e.type === "response.output_item.added").item.namespace).toBe("files")
  expect(events.at(-1).response.output[0]).toMatchObject(want)
})

test("Responses rejects ambiguous names, hosted tools, nontext results and unsupported reasoning", () => {
  const group = { type: "namespace", name: "files", tools: [{ type: "function", name: "read" }] }
  for (const fields of [
    { tools: [group, { type: "function", name: "files__read" }] },
    { tools: [{ ...group, tools: [{ type: "web_search" }] }] },
    { reasoning: { effort: "high" } },
    { include: ["unknown"] },
    { input: [{ type: "function_call_output", call_id: "c", output: [{ type: "input_image" }] }] }
  ])
    expect(typeof asChat({ model: "local", input: "hello", ...fields }, new Map())).toBe("string")
})
