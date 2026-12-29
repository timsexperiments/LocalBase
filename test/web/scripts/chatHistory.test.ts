// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { expectWorkInStep } from "../../growth.ts"
import { chatOf, delta, events, MemoryStorage, script } from "./support.ts"

const core = await script("chat-core")
const sizes = await script("chat-context")
const folding = await script("chat-compact")
const files = await script("chat-backup")
const saving = await script("chat-saving")
const store = await script("chat-store")

const message = (id: string, role: "user" | "assistant", text: string, more: object = {}) => ({
  id,
  role,
  text,
  ...more
})
const file = { id: "f", name: "a.png", kind: "image", size: 3 }

describe("a saved chat", () => {
  const reread = (chat: object) => store.parseChat(JSON.parse(JSON.stringify(store.storedChat(chat))))

  test("keeps why a reply stopped early and whether its model thinks first, and nothing else for them", () => {
    const cut = (id: string, value: unknown) => message(id, "assistant", "part", { cut: value, rest: { text: "x" } })
    const back = reread(chatOf([cut("1", "room"), cut("2", "full"), cut("3", "else")], { think: "on" }))
    expect([back.think, ...back.all.map((m: any) => m.cut)]).toEqual(["on", "room", "full", undefined])
    expect(back.all[0].rest).toBeUndefined()
    const arriving = reread(chatOf([message("1", "assistant", "", { arriving: "" }), cut("2", "room")])).all
    expect(arriving.map((m: any) => m.arriving)).toEqual(["", undefined])
    expect(reread(chatOf([message("1", "user", "hi")], { think: "yes" })).think).toBeUndefined()
  })

  test("keeps the end of long thoughts that an answer is still to be made of, and else their start", () => {
    const reasoning = `first ${"x".repeat(60_000)} so: 4`
    const kept = (more: object) => {
      const once = reread(chatOf([message("1", "assistant", "", { reasoning, ...more })]))
      const [{ reasoning: back }] = reread(once).all
      expect([back.length, once.all[0].reasoning]).toEqual([20_001, back])
      return [back.startsWith("first"), back.endsWith("so: 4")]
    }
    expect(kept({ cut: "room" })).toEqual([false, true])
    expect(kept({ cut: "room", text: "It is" })).toEqual([true, false])
    expect(kept({})).toEqual([true, false])
  })

  test("comes back with every version, and names its files without their content", () => {
    const attached = message("1", "user", "see", { attachments: [{ ...file, url: "data:secret" }], extra: "x" })
    const chat = chatOf([], { pinned: true, extra: "x" })
    core.addMessage(chat, attached)
    core.addMessage(chat, message("2", "assistant", "first", { protocol: [{ role: "assistant" }] }))
    core.branchAt(chat, chat.messages[1])
    core.addMessage(chat, message("3", "assistant", "second"))
    expect(JSON.stringify(store.storedChat(chat))).not.toMatch(/secret|extra|protocol/)
    const back = reread(chat)
    expect(back.messages.map((m: any) => m.text)).toEqual(["see", "second"])
    expect(core.versionsOf(back, back.messages[1]).map((m: any) => m.text)).toEqual(["first", "second"])
    expect([back.pinned, back.updated, back.messages[0].attachments]).toEqual([true, 5, [file]])
  })

  test("keeps its settings, without any that make no sense", () => {
    const settings = {
      m: { llm: { temperature: 0.4, max_tokens: 0, top_p: 1 }, image: { size: "512x512", steps: 900 }, x: {} },
      n: "loud"
    }
    expect(reread(chatOf([], { settings })).settings).toEqual({
      m: { llm: { temperature: 0.4 }, image: { size: "512x512" }, video: {}, tts: {} }
    })
  })

  const stored = (messages: ReadonlyArray<object>, more: object = {}) => ({
    ...store.storedChat(chatOf(messages)),
    ...more
  })
  test.each([
    ["not a chat", "x"],
    ["one from a later version", stored([], { v: store.FORMAT + 1 })],
    ["a message from the system", stored([{ id: "1", role: "system", text: "" }])],
    ["a message under one that isn't there", stored([message("1", "user", "x", { parent: "9" })])],
    ["messages that lead to each other", stored([message("1", "user", "x", { parent: "1" })])],
    ["one id twice", stored([message("1", "user", "x"), message("1", "user", "y")])]
  ])("%s is refused", (_, value) => {
    expect(() => store.parseChat(value)).toThrow("could not be read")
  })
})

describe("two copies of a chat", () => {
  const base = () => [message("1", "user", "hi"), message("2", "assistant", "hello", { parent: "1" })]
  const copies = (more: object = {}) => [chatOf(base(), more), chatOf(base(), more)] as [any, any]
  const line = (chat: any) => chat.messages.map((m: any) => m.id).join(" ")

  test("have the messages of both, on the line that was used last", () => {
    const [here, there] = copies()
    core.addMessage(here, message("3", "user", "from here"))
    core.addMessage(there, message("4", "user", "from there"))
    there.at.leaf = here.at.leaf + 1
    expect(store.mergeInto(here, there, true)).toBe(true)
    expect([line(here), here.all.map((m: any) => m.id).join(" ")]).toEqual(["1 2 4", "1 2 3 4"])
    expect(store.mergeInto(here, there, true)).toBe(false)
    // The one being read isn't moved away from.
    const [reading, other] = copies()
    core.addMessage(reading, message("3", "user", "from here"))
    core.addMessage(other, message("4", "user", "from there"))
    other.at.leaf = reading.at.leaf + 1
    store.mergeInto(reading, other)
    expect(line(reading)).toBe("1 2 3")
    expect(core.versionsOf(reading, reading.messages[2])).toHaveLength(2)
  })

  test("a line that went on in the other goes on here", () => {
    const [here, there] = copies()
    core.addMessage(there, message("3", "user", "and?"))
    store.mergeInto(here, there)
    expect(line(here)).toBe("1 2 3")
  })

  const compaction = { through: "2", summary: "s", method: "summary", count: 2 }
  test.each([
    ["title", "Old", "New"],
    ["model", "m", "n"],
    ["pinned", undefined, true],
    ["pinned", true, undefined],
    ["instructions", "Be brief", undefined],
    ["settings", { m: { llm: { temperature: 1 } } }, { m: { llm: { temperature: 0.2 } } }],
    ["compaction", undefined, compaction]
  ])("the later change to %s wins, whichever copy is merged into the other", (field, before, after) => {
    const [older, newer] = copies({ [field]: before })
    newer[field] = after
    core.touch(newer, field)
    core.addMessage(older, message("3", "user", "used after"))
    older.updated = 99
    expect(store.mergeInto(newer, older, true)).toBe(true)
    expect(newer[field]).toEqual(after)
    store.mergeInto(older, newer, true)
    expect(older[field]).toEqual(after)
  })

  test("a reply that ended wins over the start of it, both ways", () => {
    const answered = (text: string, more: object = {}) =>
      chatOf([message("1", "user", "hi"), message("2", "assistant", text, { parent: "1", ...more })]) as any
    const whole = () => answered("hello there", { at: 7 })
    const text = (chat: any) => chat.messages[1].text
    for (const early of [answered(""), answered("hel"), answered("hello there and mor", { at: 6 })]) {
      const kept = whole()
      expect([store.mergeInto(kept, early), text(kept)]).toEqual([false, "hello there"])
      expect([store.mergeInto(early, whole()), text(early)]).toEqual([true, "hello there"])
    }
    const [short, long] = [answered("hel"), answered("hello")]
    store.mergeInto(short, long)
    store.mergeInto(long, answered("he"))
    expect([text(short), text(long)]).toEqual(["hello", "hello"])
    // One that is arriving here is followed here.
    const arriving = answered("he", { pending: true })
    store.mergeInto(arriving, whole())
    expect(text(arriving)).toBe("he")
  })

  test("a message taken out of one is not brought back by the other", () => {
    const [here, there] = copies()
    const answer = message("3", "assistant", "")
    core.branchAt(here, here.messages[1])
    core.addMessage(here, answer)
    store.mergeInto(there, here)
    core.dropMessage(here, answer, here.all[1])
    expect(store.mergeInto(here, there, true)).toBe(false)
    store.mergeInto(there, here, true)
    expect([line(here), line(there), here.all.length, there.all.length]).toEqual(["1 2", "1 2", 2, 2])
  })

  test("keep the objects of the page, with the files and pictures that aren't stored", () => {
    const held = { artifacts: [{ id: "a" }], attachments: [{ ...file, url: "data:here" }] }
    const here = chatOf([message("1", "user", "hi"), message("2", "assistant", "hel", { parent: "1", ...held })])
    const [, mine] = here.messages
    store.mergeInto(
      here,
      chatOf([message("1", "user", "hi"), message("2", "assistant", "hello", { parent: "1", at: 5 })])
    )
    expect(here.messages[1]).toBe(mine)
    expect(mine).toMatchObject({ text: "hello", ...held })
  })

  test("a time ahead of the clock doesn't win for ever", () => {
    const { at } = store.parseChat({ ...store.storedChat(chatOf(base())), at: { title: Date.now() + 1e9 } })
    expect(at.title).toBeLessThanOrEqual(Date.now())
  })
})

test("a chat of 40,000 messages is read and joined without each looking through all the others", async () => {
  const stored = (length: number) => {
    const messages = Array.from({ length }, (_, i) =>
      message(`m${i}`, i % 2 ? "assistant" : "user", "x", { parent: i ? `m${i - 1}` : null })
    )
    return JSON.stringify(store.storedChat(chatOf(messages)))
  }
  const join = (text: string) => {
    const chat = store.parseChat(JSON.parse(text))
    store.mergeInto(chat, store.parseChat(JSON.parse(text)), true)
    return chat
  }
  expect(join(stored(40_000)).messages).toHaveLength(40_000)
  await expectWorkInStep(40_000, stored, join)
})

test("messages that lead to each other end the line instead of hanging the page", () => {
  const loop = [message("1", "user", "a", { parent: "2" }), message("2", "assistant", "b", { parent: "1" })]
  expect(core.pathTo(loop, loop[1])).toHaveLength(2)
  expect(core.lineThrough(loop, loop[1])).toHaveLength(2)
})

describe("versions", () => {
  const talk = () => {
    const chat = chatOf([])
    for (const id of ["u1", "a1", "u2", "a2"])
      core.addMessage(chat, message(id, id[0] === "u" ? "user" : "assistant", id))
    return chat
  }
  const line = (chat: any) => chat.messages.map((m: any) => m.id).join(" ")

  test("an edited message leaves the original, and what followed it as it was left", () => {
    const chat = talk()
    core.branchAt(chat, chat.messages[3])
    core.addMessage(chat, message("a2b", "assistant", "again"))
    core.showVersion(chat, chat.all[3])
    core.branchAt(chat, chat.messages[0])
    core.addMessage(chat, message("u1b", "user", "edited"))
    core.addMessage(chat, message("a1b", "assistant", "new"))
    expect(line(chat)).toBe("u1b a1b")
    core.showVersion(chat, core.versionsOf(chat, chat.messages[0])[0])
    expect(line(chat)).toBe("u1 a1 u2 a2")
  })

  test("another answer that never came leaves the one there was", () => {
    const chat = talk()
    const old = chat.messages[3]
    core.branchAt(chat, old)
    const answer = message("a2b", "assistant", "")
    core.addMessage(chat, answer)
    core.dropMessage(chat, answer, old)
    expect([line(chat), core.versionsOf(chat, old)]).toEqual(["u1 a1 u2 a2", [old]])
  })
})

describe("a backup", () => {
  const chat = chatOf([message("1", "user", "see", { attachments: [file] })])
  const picture = { ...file, chat: "c", data: "data:image/png;base64,AAAA" }
  const looped = {
    ...store.storedChat(chatOf([])),
    messages: [message("1", "user", "a", { parent: "2" }), message("2", "assistant", "b", { parent: "1" })]
  }
  const backup = (more: object = {}) =>
    JSON.stringify({
      app: "localbase",
      kind: "chats",
      version: 1,
      chats: [store.storedChat(chat)],
      files: [picture],
      ...more
    })

  test("gives back chats with their files", () => {
    const [entry] = files.parseBackup(backup())
    expect([entry.chat.messages[0].text, entry.files]).toEqual(["see", [picture]])
  })

  test.each([
    ["another file", "[1]", "isn’t a backup"],
    ["text", "hello", "isn’t a backup"],
    ["one from a newer version", backup({ version: 2 }), "newer version"],
    ["a chat that makes no sense", backup({ chats: [{ id: "c" }] }), "damaged"],
    ["messages that lead to each other", backup({ chats: [looped], files: [] }), "damaged"],
    [
      "a picture that is a web address",
      backup({ files: [{ ...picture, data: "https://example.test/a.png" }] }),
      "damaged"
    ],
    [
      "a picture that is a drawing with scripts",
      backup({ files: [{ ...picture, data: "data:image/svg+xml;base64,AAAA" }] }),
      "damaged"
    ],
    ["a file no message names", backup({ files: [{ ...picture, id: "other" }] }), "damaged"]
  ])("%s is refused whole", (_, text, says) => {
    expect(() => files.parseBackup(text)).toThrow(says)
  })
})

test("an exported chat reads as it does on the page", () => {
  const talk = chatOf(
    [
      message("1", "user", "see", { attachments: [file] }),
      message("2", "assistant", "A **dog**", { interrupted: true })
    ],
    { title: "Pets\n# x", instructions: "Be brief" }
  )
  expect(files.markdown(talk, "Small")).toBe(
    "# Pets # x\n\nModel: Small\n\n## Instructions\n\nBe brief\n\n## You\n\nsee\n\nFiles: a.png\n\n## Reply\n\nA **dog**\n\n*The reply was cut off here.*\n"
  )
})

describe("the list kept before", () => {
  const old = (id: string, messages: ReadonlyArray<object>) => ({
    id,
    title: id,
    workspace: "chat",
    mode: "llm",
    model: "m",
    messages
  })

  test("is read whole, in its order, with its messages on one line", () => {
    const messages = [
      message("1", "user", "see", { attachmentsMissing: true }),
      message("2", "assistant", "cut", { interrupted: true, reasoning: "hm" }),
      message("3", "user", "and?")
    ]
    const compaction = { through: "2", summary: "s", method: "summary", count: 2 }
    const { chats, bad } = saving.parseOldHistory(
      JSON.stringify([{ ...old("new", messages), compaction }, old("empty", []), old("b", [messages[0]!])])
    )
    const [first, second] = chats
    expect([chats.length, bad]).toEqual([2, []])
    expect(first.messages.map((m: any) => [m.id, m.parent])).toEqual([
      ["1", null],
      ["2", "1"],
      ["3", "2"]
    ])
    expect(first).toMatchObject({
      compaction,
      messages: [{ attachmentsMissing: true }, { interrupted: true, reasoning: "hm" }, {}]
    })
    expect(first.updated).toBeGreaterThan(second.updated)
    expect(core.groupChats([second, first])).toEqual([{ label: "Earlier", chats: [first, second] }])
  })

  test.each([
    ["not JSON", "{"],
    ["not a list", "{}"]
  ])("%s is refused, not emptied", (_, raw) => {
    expect(() => saving.parseOldHistory(raw)).toThrow()
  })
})

test("chats are listed by when they were last used, pinned ones first", () => {
  const now = new Date(2026, 11, 28, 9)
  const used = (id: string, ...date: [number, number, number, number?]) => ({
    id,
    updated: new Date(...date).getTime()
  })
  const chats = [
    used("november", 2026, 10, 3),
    used("late yesterday", 2026, 11, 27, 23),
    { ...used("kept", 2025, 0, 1), pinned: true },
    used("early today", 2026, 11, 28, 0),
    used("last week", 2026, 11, 22),
    used("later today", 2026, 11, 28, 8)
  ]
  expect(core.groupChats(chats, now).map((g: any) => [g.label, ...g.chats.map((c: any) => c.id)])).toEqual([
    ["Pinned", "kept"],
    ["Today", "later today", "early today"],
    ["Yesterday", "late yesterday"],
    ["Last 7 days", "last week"],
    ["November 2026", "november"]
  ])
})

test("an answer that failed stays when another tab went on from it", () => {
  const chat = chatOf([])
  core.addMessage(chat, message("1", "user", "hi"))
  const answer = message("2", "assistant", "") as any
  core.addMessage(chat, answer)
  core.addMessage(chat, message("3", "user", "from there"))
  core.dropMessage(chat, answer)
  expect([chat.all.length, answer.interrupted, store.parseChat(store.storedChat(chat)).messages.length]).toEqual([
    3,
    true,
    3
  ])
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
    expect(core.chatContext(messages)).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" },
      { role: "user", content: "First\n\nSecond" },
      { role: "assistant", content: `Partial\n\n${core.interruptedNote}` }
    ])
  })

  test("a summary stands in for what it covers", () => {
    const sent = core.chatContext(messages, { through: "4", summary: "They greeted.", method: "summary", count: 4 })
    expect(sent.map((m: any) => m.role)).toEqual(["user", "assistant", "assistant"])
    expect(sent[0].content).toContain("They greeted.")
  })

  test("a message whose file is gone still goes, and says so to the model", () => {
    const attachments = [
      { ...file, gone: true },
      { id: "g", name: "b.md", kind: "text", size: 1, text: "kept" }
    ]
    const [sent] = core.chatContext([message("1", "user", "look", { attachments })])
    expect(sent.content).toHaveLength(2)
    expect(sent.content[0].text).toMatch(/^look\n\n.*no longer available: a\.png/)
    expect(core.chatContext([message("1", "user", "x", { attachmentsMissing: true })])[0].content).toContain(
      "no longer available"
    )
  })
})

describe("compaction", () => {
  const turns = ["1", "2", "3"].flatMap((n) => [
    message(`u${n}`, "user", "word ".repeat(200)),
    message(`a${n}`, "assistant", "word ".repeat(200))
  ])

  test("folds nothing while the prompt fits", () => {
    expect(sizes.planCompaction({ messages: turns, budget: 100_000 })).toBeNull()
  })

  test("keeps the newest turns word for word", () => {
    const plan = sizes.planCompaction({ messages: turns, budget: 500 })
    expect(plan.through.id).toBe("a2")
    expect(plan.covered.map((m: any) => m.id)).toEqual(["u1", "a1", "u2", "a2"])
  })

  const compact = (post: () => Promise<Response>, signal = new AbortController().signal) =>
    folding.compact({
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
    expect(got.warning).toContain("(The model returned an empty summary.)")
  })

  test("changes nothing when cancelled", async () => {
    const abort = new AbortController()
    abort.abort()
    await expect(compact(() => Promise.reject(new Error("aborted")), abort.signal)).rejects.toThrow()
  })

  test("learns the context size an overflow reports", () => {
    const storage = new MemoryStorage()
    const model = { id: "m", context: 131_072 }
    expect(sizes.contextWindow(storage, model)).toBe(sizes.assumedRuntimeContext)
    const size = sizes.overflowContext("exceeds the available context size (8192 tokens)")
    expect(sizes.learnContext(storage, "m", size)).toBe(true)
    expect(sizes.contextWindow(storage, model)).toBe(8192)
  })
})
