// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { delta, events, MemoryStorage, script } from "./support.ts"

const chat = await script("chat-core")

const message = (id: string, role: "user" | "assistant", text: string, more: object = {}) => ({
  id,
  role,
  text,
  ...more
})
const conversation = (messages: ReadonlyArray<object>, more: object = {}) => ({
  id: "c",
  title: "t",
  workspace: "chat",
  mode: "llm",
  model: "m",
  messages,
  ...more
})

describe("saved history", () => {
  test("keeps text and drops attached files and anything unknown", () => {
    const storage = new MemoryStorage()
    const attached = message("1", "user", "see", { attachments: [{ url: "data:secret" }], extra: "x" })
    chat.writeHistory(storage, [conversation([attached], { extra: "x" })])
    expect(storage.getItem(chat.historyKey)).not.toContain("secret")
    expect(chat.readHistory(storage)).toEqual([
      conversation([message("1", "user", "see", { attachmentsMissing: true })])
    ])
  })

  test("is off when there is no key", () => {
    expect(chat.readHistory(new MemoryStorage())).toBeNull()
  })

  test.each([
    ["not JSON", "{"],
    ["not a list", "{}"],
    ["an unknown workspace", JSON.stringify([conversation([], { workspace: "x" })])],
    ["a message from the system", JSON.stringify([conversation([{ id: "1", role: "system", text: "" }])])],
    ["31 conversations", JSON.stringify(Array.from({ length: 31 }, () => conversation([])))]
  ])("%s is refused", (_, raw) => {
    const storage = new MemoryStorage()
    storage.setItem(chat.historyKey, raw)
    expect(() => chat.readHistory(storage)).toThrow()
  })
})

describe("the request context", () => {
  const messages = [
    message("1", "user", "Hello"),
    message("2", "assistant", "Hi"),
    message("3", "user", "First"),
    message("4", "user", "Second"),
    message("5", "assistant", "Partial ", { interrupted: true }),
    message("6", "assistant", "  ", { interrupted: true })
  ]

  test("merges consecutive user messages and marks a reply that was cut off", () => {
    expect(chat.chatContext(messages)).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" },
      { role: "user", content: "First\n\nSecond" },
      { role: "assistant", content: `Partial\n\n${chat.interruptedNote}` }
    ])
  })

  test("a summary stands in for what it covers", () => {
    const sent = chat.chatContext(messages, { through: "4", summary: "They greeted.", method: "summary", count: 4 })
    expect(sent.map((m: any) => m.role)).toEqual(["user", "assistant", "assistant"])
    expect(sent[0].content).toContain("They greeted.")
  })

  test("a message whose files are gone cannot be sent", () => {
    expect(() => chat.chatContext([message("1", "user", "x", { attachmentsMissing: true })])).toThrow(
      "missing its attachments"
    )
  })
})

describe("compaction", () => {
  const turns = ["1", "2", "3"].flatMap((n) => [
    message(`u${n}`, "user", "word ".repeat(200)),
    message(`a${n}`, "assistant", "word ".repeat(200))
  ])

  test("folds nothing while the prompt fits", () => {
    expect(chat.planCompaction({ messages: turns, budget: 100_000 })).toBeNull()
  })

  test("keeps the newest turns word for word", () => {
    const plan = chat.planCompaction({ messages: turns, budget: 500 })
    expect(plan.through.id).toBe("a2")
    expect(plan.covered.map((m: any) => m.id)).toEqual(["u1", "a1", "u2", "a2"])
  })

  const compact = (post: () => Promise<Response>, signal = new AbortController().signal) =>
    chat.compact({
      model: { id: "m" },
      messages: turns,
      covered: turns.slice(0, 2),
      through: turns[1],
      context: 8192,
      signal,
      post
    })

  test("stores the model's summary without its reasoning", async () => {
    const got = await compact(async () => events(delta({ content: "<think>hm</think>- short" }), "[DONE]"))
    expect(got).toEqual({ compaction: { through: "a1", summary: "- short", method: "summary", count: 2 } })
  })

  test("drops the turns when the summary fails", async () => {
    const got = await compact(async () => events("[DONE]"))
    expect(got.compaction).toEqual({ through: "a1", summary: "", method: "dropped", count: 2 })
    expect(got.error).toBe("The model returned an empty summary.")
  })

  test("changes nothing when cancelled", async () => {
    const abort = new AbortController()
    abort.abort()
    await expect(compact(() => Promise.reject(new Error("aborted")), abort.signal)).rejects.toThrow()
  })

  test("learns the context size an overflow reports", () => {
    const storage = new MemoryStorage()
    const model = { id: "m", context: 131_072 }
    expect(chat.contextWindow(storage, model)).toBe(chat.assumedRuntimeContext)
    const size = chat.overflowContext("exceeds the available context size (8192 tokens)")
    expect(chat.learnContext(storage, "m", size)).toBe(true)
    expect(chat.contextWindow(storage, model)).toBe(8192)
  })
})
