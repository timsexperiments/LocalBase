// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What Chat says of the tools in a reply: those that were used, and those its model asked for in vain. */
import { expect, test } from "bun:test"
import { chatOf, delta, events, script } from "./support.ts"

const reply = await script("chat-reply")
const steps = await script("chat-steps")
const turn = await script("chat-run")
const backup = await script("chat-backup")

const ABLE = { id: "able", name: "Able", ready: true, tools: true }
const PLAIN = { id: "plain", name: "Plain", ready: true, tools: false }
const PAINTER = {
  id: "painter",
  catalog: { kind: "image", features: [], capabilities: { kind: "image" } },
  device: { installed: true, selected: true }
}
const SEARCH = { name: "google_search:search", kind: "search" }
const CALL = `<|tool_call>call:google_search:search{queries:["tides"]}<tool_call|>`

test.each<[string, object, object, string]>([
  ["off", SEARCH, {}, "The model tried to search the web, but web search is off in this chat."],
  [
    "on",
    SEARCH,
    { chat: { model: "able", search: "auto" } },
    "The model tried to search the web, but wrote the request as text, so nothing was searched."
  ],
  [
    "a page",
    { name: "read_page", kind: "page" },
    {},
    "The model tried to open a web page, but web search is off in this chat."
  ],
  [
    "not set up",
    SEARCH,
    { web: "unset" },
    "The model tried to search the web. Web search isn’t set up on this LocalBase. Whoever runs this LocalBase can set it up."
  ],
  [
    "not allowed",
    SEARCH,
    { web: "denied" },
    "The model tried to search the web. Web search isn’t allowed for this account. Whoever runs this LocalBase can allow it."
  ],
  [
    "a model without tools",
    SEARCH,
    { chat: { model: "plain" } },
    "The model tried to search the web, but Plain can’t use tools. Choose one that “Uses tools”, such as Able."
  ],
  [
    "a picture, with a model for it",
    { name: "generate_image", kind: "image" },
    { catalog: [PAINTER] },
    "The model tried to make a picture, but wrote the request as text, so nothing was made."
  ],
  [
    "a picture this person may not make",
    { name: "generate_image", kind: "image" },
    { catalog: [PAINTER], permissions: [] },
    "The model tried to make a picture, but there is no model here that you can use for that."
  ],
  ["code", { name: "python", kind: "code" }, {}, "The model tried to run code, which Chat doesn’t do."],
  [
    "a tool that doesn't exist",
    { name: "get_weather\u202e", kind: "other" },
    {},
    "The model asked for a tool called “get_weather\\u{202e}”, which this chat doesn’t have."
  ],
  [
    "a person's own tool",
    { name: "notes__add", kind: "other" },
    { chat: { model: "able", own: ["s1/add"] } },
    "The model asked for a tool called “notes__add”, but wrote the request as text, so it wasn’t used."
  ],
  [
    "one that can't be read",
    { name: "", kind: "unclear" },
    {},
    "The model started to ask for a tool, but the request can’t be read, so nothing was done."
  ]
])("a call written as text says what was tried and why nothing happened: %s", (_, call, more, line) => {
  const page = {
    chat: { model: "able" },
    models: [ABLE, PLAIN],
    catalog: [],
    permissions: ["inference:image"],
    web: "ready",
    ...more
  }
  expect(reply.noteOf(call, page, false).line).toBe(line)
})

test("only what turning web search on would help offers that", () => {
  const page = { chat: { model: "able" }, models: [ABLE], catalog: [], permissions: [], web: "ready" }
  expect(reply.noteOf(SEARCH, page, false).search).toBe(true)
  expect(reply.noteOf(SEARCH, { ...page, web: "denied" }, false).search).toBeUndefined()
  expect(reply.noteOf(SEARCH, { ...page, web: "manage" }, true).link.href).toBe("/app/settings#web-search")
  expect(reply.noteOf({ name: "python", kind: "code" }, page, false).search).toBeUndefined()
})

test.each([
  "Search the web for the tallest lighthouse.",
  "can you please search the internet for ferry times?",
  "What is the newest film of theirs? Look it up online.",
  "Ok, google it",
  "look up the opening hours on the web"
])("asks for a search: %s", (text) => expect(reply.wantsSearch(text)).toBe(true))

test.each([
  "How do I search the web from a script?",
  "Don't search the web, answer from memory.",
  "Write a function that can search the web.",
  "Search this text for typos.",
  "Look at my code and check it.",
  "Google was founded in 1998, wasn't it?",
  "Is it safe to shop online?",
  "Try now!",
  `Summarize this: ${"word ".repeat(100)}. Search the web for more.`
])("doesn't ask for a search: %s", (text) => expect(reply.wantsSearch(text)).toBe(false))

const step = (kind: string, state: string, text = "x") => ({ kind, state, text })
test.each<[ReadonlyArray<object>, string]>([
  [
    [step("search", "done"), step("search", "done"), step("page", "done"), step("page", "done"), step("page", "done")],
    "Searched 2 times, read 3 pages"
  ],
  [[step("search", "done"), step("page", "done")], "Searched the web, read 1 page"],
  [[step("tool", "done", "add · Notes"), step("tool", "done", "add · Notes")], "Used add · Notes 2 times"],
  [[step("tool", "done", "add · Notes"), step("tool", "done", "list · Notes")], "Used 2 tools"],
  [[step("search", "failed"), step("tool", "declined"), step("page", "stopped")], "1 failed, 1 not allowed, 1 stopped"]
])("several steps in a line", (done, line) => expect(steps.groupLine(done)).toBe(line))

test("the model isn't sent a call it wrote as text, nor is one exported", () => {
  const messages = [
    { id: "1", role: "user", text: "Tides?" },
    { id: "2", role: "assistant", text: `Let me look.\n\n${CALL}`, protocol: [{ role: "assistant", content: CALL }] },
    { id: "3", role: "user", text: "Try now!" },
    { id: "4", role: "assistant", text: "Fine.", protocol: [{ role: "assistant", content: "Fine." }] }
  ]
  const sent = reply.withoutCalls(messages)
  expect(sent[1]).toEqual({ id: "2", role: "assistant", text: "Let me look.", protocol: undefined })
  expect([sent[0], sent[2], sent[3]]).toEqual([messages[0], messages[2], messages[3]])
  expect(messages[1]!.text).toContain(CALL)
  const file = backup.markdown(chatOf(messages), "Able")
  expect(file).toContain("Let me look.\n\n*The model asked for a tool here, and nothing ran.*")
  expect(file).not.toContain("tool_call")
})

test("calls in a reply's thoughts count only when it says nothing else", () => {
  const asked = { id: "1", role: "user", text: "Tides?" }
  const thought = { id: "2", role: "assistant", text: "", reasoning: `I should look. ${CALL}` }
  const alone = reply.partsOf(thought, [asked, thought])
  expect([alone.reasoning, alone.calls.length]).toEqual(["I should look.", 1])
  const answered = { ...thought, text: "At noon." }
  const both = reply.partsOf(answered, [asked, answered])
  expect([both.text, both.reasoning, both.calls]).toEqual(["At noon.", "I should look.", []])
})

test("a call from the engine that no tool was offered for doesn't run, and reads like one written as text", async () => {
  let requests = 0
  const answer = { id: "2", role: "assistant", text: "" }
  const kept = await turn.runChat({
    model: { id: "m", catalog: { features: [] } },
    models: [],
    messages: [{ role: "user", content: "Tides?" }],
    toolsEnabled: true,
    permissions: [],
    signal: new AbortController().signal,
    append: (text: string) => void (answer.text += text),
    post: async () => {
      requests++
      const call = { index: 0, id: "a", function: { name: "search_web", arguments: '{"query":"tides"}' } }
      return events(delta({ tool_calls: [call] }), "[DONE]")
    }
  })
  expect([requests, kept.length, kept[0].tool_calls]).toEqual([1, 1, undefined])
  const { text, calls } = reply.partsOf(answer, [{ id: "1", role: "user", text: "Tides?" }, answer])
  expect([text, calls]).toEqual(["", [{ name: "search_web", kind: "search" }]])
})
