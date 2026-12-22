// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** /v1/responses: stateless requests become chats, and chats come back as responses. */
import { createOpenAI } from "@ai-sdk/openai"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { generateText, stepCountIs, tool } from "ai"
import * as fs from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { asChat, ResponseOutput, type ToolNames } from "../../../src/gateway/infer/responses.ts"
import { cleanupStack } from "../../fixture.ts"
import { CHAT_MODEL, chatBody, type Gateway, newGateway } from "../gatewaytest.ts"

const RESPONSES = "/v1/responses"
const cleanup = cleanupStack()
afterAll(cleanup.run)

let g: Gateway
let sent: () => ReadonlyArray<{ readonly traceparent: string | null; readonly body: Record<string, unknown> }>
beforeAll(async () => {
  const log = join(cleanup.dir("lb-responses-"), "chats.jsonl")
  fs.writeFileSync(log, "")
  sent = () =>
    fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line))
  Object.assign(process.env, { GGML_FAKE_CHAT_LOG: log, GGML_FAKE_TOOL_CALLS: "1" })
  cleanup.add(() => ["GGML_FAKE_CHAT_LOG", "GGML_FAKE_TOOL_CALLS"].forEach((name) => delete process.env[name]))
  g = await newGateway({ fake: true, noAuth: true })
})

const respond = (body: object, headers: Record<string, string> = {}) =>
  g.send("POST", RESPONSES, { headers, body: { model: CHAT_MODEL, ...body } })

/** A stream's events; `response.completed` and the like carry the whole response. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const eventsOf = (stream: string): Array<any> =>
  stream
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))

test("text, tool history and limits reach the model, and its answer and usage come back", async () => {
  const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
  const { status, json } = await respond(
    {
      store: false,
      instructions: "Be brief",
      max_output_tokens: 50,
      tools: [{ type: "function", name: "ping", parameters: { type: "object" } }],
      input: [
        { role: "user", content: [{ type: "input_text", text: "fake:reply hello" }] },
        { type: "function_call", call_id: "abc", name: "ping", arguments: "{}" },
        { type: "function_call_output", call_id: "abc", output: "ok" }
      ]
    },
    { traceparent }
  )
  expect([status, json.model, json.output[0].content[0].text]).toEqual([200, CHAT_MODEL, "hello"])
  expect(json.usage).toMatchObject({ input_tokens: 3, output_tokens: 5, total_tokens: 8 })
  expect(sent().at(-1)).toMatchObject({
    traceparent,
    body: {
      max_tokens: 50,
      messages: [
        { role: "system", content: "Be brief" },
        { role: "user", content: "fake:reply hello" },
        { role: "assistant", tool_calls: [{ id: "abc" }] },
        { role: "tool", content: "ok", tool_call_id: "abc" }
      ]
    }
  })
})

test("a chat that names one of its tools must call it, and is offered no other", async () => {
  const tools = ["f", "g"].map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } }))
  const tool_choice = { type: "function", function: { name: "g" } }
  expect((await g.post("/v1/chat/completions", chatBody("hi", { tools, tool_choice }))).status).toBe(200)
  expect(sent().at(-1)?.body).toMatchObject({ tools: [{ function: { name: "g" } }], tool_choice: "required" })
})

test("a stream is numbered, typed events ending in the whole response", async () => {
  const events = eventsOf((await respond({ input: "fake:reply hi", stream: true })).body)
  expect(events[0].type).toBe("response.created")
  expect(events.find((e) => e.type === "response.output_text.delta").delta).toBe("hi ")
  expect(events.at(-1)).toMatchObject({
    type: "response.completed",
    response: { output: [{ content: [{ text: "hi " }] }] }
  })
  expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i))
})

test("the AI SDK runs a tool and gets the answer in the next step", async () => {
  const provider = createOpenAI({ apiKey: "fixture", baseURL: g.url + "/v1" })
  const reply = await generateText({
    model: provider(CHAT_MODEL),
    maxRetries: 0,
    prompt: `fake:call ping {"id":"example"}`,
    providerOptions: { openai: { store: false } },
    tools: { ping: tool({ inputSchema: z.object({ id: z.string() }), execute: async ({ id }) => "pong " + id }) },
    stopWhen: stepCountIs(2)
  })
  expect([reply.steps.length, reply.text]).toEqual([2, expect.stringContaining("hello")])
  expect((sent().at(-1)?.body["messages"] as Array<object>).at(-1)).toMatchObject({
    role: "tool",
    tool_call_id: "call_fake",
    content: "pong example"
  })
})

test("what stateless responses can't do is refused before the model sees it", async () => {
  const before = sent().length
  const group = { type: "namespace", name: "files", tools: [{ type: "function", name: "read" }] }
  for (const extra of [
    { store: true },
    { previous_response_id: "x" },
    { input: [null] },
    { tools: [{ type: "web_search" }] },
    { tools: [group, { type: "function", name: "files__read" }] },
    { tools: [{ ...group, tools: [{ type: "web_search" }] }] },
    { reasoning: { effort: "high" } },
    { include: ["unknown"] },
    { input: [{ type: "function_call_output", call_id: "c", output: [{ type: "input_image" }] }] }
  ])
    expect([extra, (await respond({ input: "hi", ...extra })).status]).toEqual([extra, 400])
  expect(sent().length).toBe(before)
})

const chunk = (delta: unknown, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`
const DONE = "data: [DONE]\n\n"

describe("a chat's stream", () => {
  test("keeps a tool call's id and joins its arguments", () => {
    const output = new ResponseOutput("local", 10000)
    const part = (args: string, more: object = {}) => ({
      tool_calls: [{ index: 0, function: { arguments: args, ...more }, ...(args === "{" ? { id: "call_1" } : {}) }]
    })
    const first = output.encode(chunk(part("{", { name: "lookup" })))
    expect(first).toContain("response.function_call_arguments.delta")
    expect(first).not.toContain("response.completed")
    const events = eventsOf(first + output.encode(chunk(part("}"), "tool_calls") + DONE))
    const [item] = events.at(-1).response.output
    expect(item).toMatchObject({ type: "function_call", name: "lookup", call_id: "call_1", arguments: "{}" })
    expect(events.find((e) => e.type === "response.function_call_arguments.done").item_id).toBe(item.id)
    expect(output.encode(DONE)).toBe("")
  })

  test.each([
    ["without a finish", chunk({ content: "hi" }) + DONE, "failed"],
    ["with an error", 'data: {"error":{}}\n\n', "failed"],
    ["over the limit", chunk({ content: ".".repeat(512) }, "stop") + DONE, "failed"],
    ["that calls no tool after all", chunk({}, "tool_calls") + DONE, "failed"],
    ["cut at its length", chunk({ content: "part" }, "length") + DONE, "incomplete"]
  ])("%s never reports completion", (_, stream, outcome) => {
    const written = new ResponseOutput("local", outcome === "failed" ? 300 : 1000).encode(stream)
    expect(written).toContain(`response.${outcome}`)
    expect(written).not.toContain("response.completed")
  })
})

test("a namespaced tool comes back in its namespace, and client metadata goes nowhere", () => {
  const names: ToolNames = new Map()
  const request = asChat(
    {
      model: "local",
      reasoning: { effort: "none" },
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "private",
      client_metadata: { session_id: "private" },
      input: [
        { role: "developer", content: "one" },
        { role: "developer", content: [{ type: "input_text", text: "two" }] },
        { role: "user", content: "read" },
        { type: "function_call", namespace: "files", name: "read", call_id: "c", arguments: "{}" }
      ],
      tools: [{ type: "namespace", name: "files", tools: [{ type: "function", name: "read" }] }],
      tool_choice: { type: "function", namespace: "files", name: "read" }
    },
    names
  )
  const read = { function: { name: "files__read" } }
  expect(request).toMatchObject({
    messages: [
      { role: "system", content: "one\n\ntwo" },
      { role: "user", content: "read" },
      { role: "assistant", tool_calls: [read] }
    ],
    chat_template_kwargs: { enable_thinking: false },
    tools: [read],
    tool_choice: read
  })
  expect(JSON.stringify(request)).not.toContain("private")
  const message = { tool_calls: [{ id: "c", index: 0, function: { name: "files__read", arguments: "{}" } }] }
  const call = { type: "function_call", namespace: "files", name: "read", call_id: "c", arguments: "{}" }
  const buffered = new ResponseOutput("local", 10000, names).json({
    choices: [{ message, finish_reason: "tool_calls" }]
  })
  expect(buffered?.output[0]).toMatchObject(call)
  const streamed = eventsOf(new ResponseOutput("local", 10000, names).encode(chunk(message, "tool_calls") + DONE))
  expect(streamed.find((e) => e.type === "response.output_item.added").item.namespace).toBe("files")
  expect(streamed.at(-1).response.output[0]).toMatchObject(call)
})
