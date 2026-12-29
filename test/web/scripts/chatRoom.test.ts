// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A reply's room: the limits Chat asks for, what it says of a reply that ran out, and going on from one. */
import { describe, expect, test } from "bun:test"
import { chatOf, delta, events, MemoryStorage, script } from "./support.ts"

const room = await script("chat-context")
const turn = await script("chat-run")
const replies = await script("chat-reply")

const TABLE = "| Fruit | Price |\n| --- | --- |\n| App"
const QUESTION = { role: "user", content: "Fruits?" }
const says = (tokens: number) => [{ role: "user", content: "x".repeat(Math.round(tokens * 3.5)) }]

describe("the limits of a reply", () => {
  test.each([
    ["the room that is left", { context: 32_768, messages: says(2768) }, 29_992, 8192],
    ["never more than a set most", { context: 262_144, messages: says(1000) }, 32_768, 8192],
    [
      "a little even when none seems left, as the engine knows better",
      { context: 8192, messages: says(8000) },
      4096,
      256
    ],
    ["thinking keeps to half of a small room", { context: 8192, messages: says(2184) }, 6000, 3000],
    ["what the person set, half of it for thinking", { context: 32_768, messages: says(10), chosen: 500 }, 500, 250]
  ])("%s", (_, given, limit, thinking) => {
    expect(room.replyLimits(given)).toEqual({ max_tokens: limit, reasoning_budget_tokens: thinking })
  })
})

describe("a reply that ran out of room", () => {
  const model = { id: "m", context: 32_768 }
  const cutOf = (more: object) => {
    const storage = new MemoryStorage()
    const given = {
      storage,
      model,
      messages: [QUESTION],
      answer: { text: "short" },
      did: [],
      limits: { max_tokens: 4096 },
      ...more
    }
    return [room.cutOf(given), room.contextWindow(storage, model)]
  }

  test("shows the model's real context when that is what ended it, and not otherwise", () => {
    const counts = { prompt_n: 90, cache_n: 10, predicted_n: 3996 }
    expect(cutOf({ counts })).toEqual(["room", 4096])
    expect(cutOf({ counts: { ...counts, predicted_n: 4096 } })).toEqual(["room", 32_768])
    expect(cutOf({})).toEqual(["room", 32_768])
  })

  test("can't be gone on with when it fills the context by itself", () => {
    const counts = { prompt_n: 96, cache_n: 0, predicted_n: 4000 }
    expect(cutOf({ counts, answer: { text: "x".repeat(14_000) } })).toEqual(["full", 4096])
  })
})

test("what a reply's tools said is kept to go on from, unless it is too much to send again", () => {
  const restOf = (length: number) => {
    const answer: any = { text: "It is" }
    const did = [{ role: "tool", tool_call_id: "1", content: "x".repeat(length) }]
    room.cutOf({
      storage: new MemoryStorage(),
      model: { id: "m", context: 8192 },
      messages: [QUESTION],
      answer,
      limits: {},
      did,
      text: "is"
    })
    return answer.rest && [answer.rest.did === did, answer.rest.text]
  }
  expect([restOf(100), restOf(40_000)]).toEqual([[true, "is"], undefined])
})

describe("what a reply is gone on from", () => {
  const rest = { did: [{ role: "tool", tool_call_id: "1", content: "20" }], text: "last words", reasoning: "why" }

  test("is its last words after what it did, or all its words when that isn't known", () => {
    const answer = { text: "first words. last words", reasoning: "all of it" }
    expect(room.goingOn({ ...answer, rest }, 8192)).toEqual({
      messages: rest.did,
      last: { role: "assistant", content: "last words", reasoning_content: "why" }
    })
    const whole = { messages: [], last: { role: "assistant", content: answer.text, reasoning_content: "all of it" } }
    expect(room.goingOn(answer, 8192)).toEqual(whole)
  })

  test("keeps the end of long thoughts, and none beside an answer that takes the room", () => {
    const { last } = room.goingOn({ text: "", reasoning: "a".repeat(50_000) + "so: 4" }, 8192)
    expect(last.reasoning_content).toHaveLength(8192 * 1.5)
    expect(last.reasoning_content).toEndWith("so: 4")
    expect(room.goingOn({ text: "x".repeat(20_000), reasoning: "why" }, 8192).last.reasoning_content).toBeUndefined()
  })
})

const ended = (reason: string, timings?: object) => ({
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
  timings
})
const call = (name: string, args: string) =>
  delta({ tool_calls: [{ index: 0, id: "x", function: { name, arguments: args } }] })

/** One reply with a tool of its own, whose streams come in turn. */
const reply = async (streams: ReadonlyArray<ReadonlyArray<unknown>>, more: object = {}) => {
  const sent: Array<any> = []
  const ran: Array<any> = []
  let text = ""
  let cut: any
  const left = [...streams]
  const kept = await turn.runChat({
    model: { id: "m", catalog: { features: ["tool-calling"] } },
    models: [],
    messages: [QUESTION],
    toolsEnabled: true,
    permissions: [],
    context: 8192,
    signal: new AbortController().signal,
    append: (part: string) => (text += part),
    cut: (what: object) => (cut = what),
    web: {
      tools: [{ type: "function", function: { name: "price", parameters: {} } }],
      rounds: 4,
      prompt: "",
      run: async (asked: any) => (ran.push(asked.function.arguments), "3"),
      shorten: () => false
    },
    post: async (body: object) => {
      sent.push(JSON.parse(JSON.stringify(body)))
      return events(...left.shift()!, "[DONE]")
    },
    ...more
  })
  return { sent, ran, text, cut, kept }
}

describe("one reply", () => {
  test("asks for its limits, and has a model that can switch think or not", async () => {
    const { sent } = await reply([[delta({ content: "Hi." }), ended("stop")]], { think: false })
    expect(sent[0]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } })
    expect(sent[0].max_tokens).toBeWithin(7000, 8192)
    expect(sent[0].reasoning_budget_tokens).toBe(Math.floor(sent[0].max_tokens / 2))
    const other = await reply([[delta({ content: "Hi." }), ended("stop")]])
    expect(other.sent[0]).not.toHaveProperty("chat_template_kwargs")
    expect(other.sent[0]).not.toHaveProperty("continue_final_message")
  })

  test("says that it ran out, with what it did before its last words", async () => {
    const { cut, kept, ran } = await reply([
      [delta({ content: "Let me look." }), call("price", "{}"), ended("tool_calls")],
      [delta({ reasoning: "3 it is" }), delta({ content: TABLE }), ended("length", { predicted_n: 9 })]
    ])
    expect(ran).toEqual(["{}"])
    expect(cut).toMatchObject({ text: TABLE, reasoning: "3 it is", counts: { predicted_n: 9 } })
    expect(cut.did.map((m: any) => m.role)).toEqual(["assistant", "tool"])
    expect(kept.at(-1)).toEqual({ role: "assistant", content: TABLE })
  })

  test("doesn't run a call that was cut off, nor asks again", async () => {
    const { ran, sent, cut, kept } = await reply([[call("price", `{"of":"app`), ended("length")]])
    expect([ran, sent.length, cut.text, kept]).toEqual([[], 1, "", []])
  })

  test("that said nothing leaves no message a model would refuse", async () => {
    const { kept, cut } = await reply([[delta({ reasoning: "hm" }), ended("stop")]])
    expect([kept, cut]).toEqual([[], undefined])
  })

  test("goes on from its last words, uses tools as before, and is one message", async () => {
    const goOn = room.goingOn({ text: TABLE }, 8192)
    const { sent, text, kept } = await reply(
      [
        [delta({ content: "le | " }), call("price", "{}"), ended("tool_calls")],
        [delta({ content: "3 |\n" }), ended("stop")]
      ],
      { goOn }
    )
    expect(sent[0].messages).toEqual([QUESTION, { role: "assistant", content: TABLE }])
    expect(sent[0]).toMatchObject({ continue_final_message: "content", add_generation_prompt: false })
    expect(sent[1]).not.toHaveProperty("continue_final_message")
    expect(sent[1].messages[1]).toMatchObject({ content: `${TABLE}le | `, tool_calls: [{}] })
    expect(text).toBe("le | 3 |\n")
    expect(kept.map((m: any) => m.role)).toEqual(["assistant", "tool", "assistant"])
  })
})

describe("the note on a reply", () => {
  const MODELS = [
    { id: "m", name: "Thinker", ready: true, thinks: true },
    { id: "plain", name: "Plain", ready: true }
  ]
  const noteOf = (m: object, chat: object = {}) =>
    replies.cutNote({ role: "assistant", text: "", ...m }, { chat: chatOf([], chat), models: MODELS })
  const stops = "This answer ran out of room and stops here."
  const thought = "The model used all its room for thinking, so there is no answer yet."

  test.each<[string, object, object, object | undefined]>([
    ["that is whole", { text: "Hi." }, {}, undefined],
    ["cut in its answer", { text: "Hi", cut: "room" }, {}, { line: stops, goOn: "Continue" }],
    ["stopped by the person", { text: "Hi", interrupted: true }, {}, { goOn: "Continue" }],
    ["stopped before any words", { interrupted: true, reasoning: "hm" }, {}, undefined],
    [
      "cut while thinking",
      { reasoning: "hm", cut: "room" },
      { think: "on" },
      { line: thought, goOn: "Answer now", plain: true }
    ],
    [
      "cut while thinking, by a model that always does",
      { reasoning: "hm", cut: "room" },
      { model: "plain", think: "on" },
      { line: thought, goOn: "Answer now", plain: false }
    ],
    [
      "cut by the person's own limit",
      { text: "Hi", cut: "room" },
      { settings: { m: { llm: { max_tokens: 1500 } } } },
      { line: `${stops} Chat settings allow 1,500 tokens for an answer, thinking included.`, goOn: "Continue" }
    ]
  ])("%s", (_, m, chat, note) => {
    expect(noteOf(m, chat)).toEqual(note)
  })

  test("offers only to try again once what its tools said is gone, and still says that it ran out", () => {
    const web = { steps: [{ kind: "page" }], sources: [] }
    const used = { text: "It costs", cut: "room", web }
    expect(noteOf(used)).toEqual({ line: stops, goOn: undefined })
    expect(noteOf({ ...used, rest: { did: [], text: "" } })).toEqual({ line: stops, goOn: "Continue" })
    expect(noteOf({ ...used, web: { steps: [], sources: [] } })?.goOn).toBe("Continue")
    expect(noteOf({ text: "It costs", interrupted: true, web })).toBeUndefined()
    expect(noteOf({ text: "Here it is", cut: "room", artifacts: [{ id: "1" }] })?.goOn).toBeUndefined()
    expect(noteOf({ reasoning: "hm", cut: "room", web }, { think: "on" })).toEqual({
      line: thought,
      goOn: undefined,
      plain: true
    })
  })

  test("never offers to go on where that can't work, but says why", () => {
    const full = noteOf({ text: "Hi", cut: "full" })
    expect([full.goOn, full.line]).toEqual([undefined, expect.stringContaining("can’t go on")])
    const nothing = noteOf({ cut: "room" })
    expect([nothing.goOn, nothing.line]).toEqual([undefined, expect.stringContaining("before it wrote an answer")])
  })
})
