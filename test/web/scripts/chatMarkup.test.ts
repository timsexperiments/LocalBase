// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Tool calls that a model wrote as text, as the chat templates of the models write them. */
import { describe, expect, test } from "bun:test"
import { script } from "./support.ts"

const { kindOf, split } = await script("chat-markup")

const GEMMA = `<|tool_call>call:google_search:search{queries:["most recent lighthouse film 2024", "lighthouse {new} film"]}<tool_call|>`
const JSON_CALL = `{"name": "search_web", "arguments": {"query": "tides at \\"Harbor\\" {today}"}}`
const XML = `<function=search_web>\n<parameter=query>\ntides (today)\n\nand tomorrow\n</parameter>\n</function>`

/** Each form, and the tools it names. */
const FORMS: ReadonlyArray<[model: string, call: string, ...names: Array<string>]> = [
  ["Gemma 4", GEMMA, "google_search:search"],
  ["Gemma 4, quoting its way", `<|tool_call>call:search_web{query:<|"|>tides, today<|"|>}<tool_call|>`, "search_web"],
  [
    "Gemma 4, two",
    `<|tool_call>call:search_web{query:<|"|>a<|"|>}<tool_call|><|tool_call>call:read_page{source:1}<tool_call|>`,
    "search_web",
    "read_page"
  ],
  [
    "Gemma 4, answering itself",
    `${GEMMA}<|tool_response>response:google_search{value:<|"|>Beacon<|"|>}<tool_response|>`,
    "google_search:search"
  ],
  ["Qwen 2.5 and Hermes", `<tool_call>\n${JSON_CALL}\n</tool_call>`, "search_web"],
  ["Qwen 3.5", `<tool_call>\n${XML}\n</tool_call>`, "search_web"],
  ["Seed OSS", `<seed:tool_call>\n${XML}\n</seed:tool_call>`, "search_web"],
  [
    "GLM 4.6",
    `<tool_call>search_web\n<arg_key>query</arg_key>\n<arg_value>tides (today)</arg_value>\n</tool_call>`,
    "search_web"
  ],
  [
    "Mistral Nemo",
    `[TOOL_CALLS][{"name": "search_web", "arguments": {"query": "tides"}, "id": "abcdefghi"}]`,
    "search_web"
  ],
  ["Mistral Small 3.2", `[TOOL_CALLS]search_web[CALL_ID]abcdefghi[ARGS]{"query": "tides"}`, "search_web"],
  [
    "Ministral 3",
    `[TOOL_CALLS]search_web[ARGS]{"query": "tides"}[TOOL_CALLS]read_page[ARGS]{"source": 1}`,
    "search_web",
    "read_page"
  ],
  ["Llama 3.1", `<|python_tag|>brave_search.call(query="tides (today)")`, "brave_search"],
  ["Llama 3.2", `{"type": "function", "name": "search_web", "parameters": {"query": "tides"}}`, "search_web"],
  ["Functionary 3.1", `<function=search_web>{"query": "tides"}</function>`, "search_web"],
  [
    "MiniMax M2",
    `<minimax:tool_call>\n<invoke name="search_web">\n<parameter name="query">tides</parameter>\n</invoke>\n</minimax:tool_call>`,
    "search_web"
  ],
  ["Granite 3.3", `<|tool_call|>[{"name": "search_web", "arguments": {"query": "tides"}}]`, "search_web"],
  [
    "Phi 4",
    `<|tool_call|>[{"type":"function","function":{"name":"search_web","arguments":{"query":"tides"}}}]<|/tool_call|>`,
    "search_web"
  ],
  [
    "Kimi K2",
    `<|tool_calls_section_begin|><|tool_call_begin|>functions.search_web:0<|tool_call_argument_begin|>{"query":"tides"}<|tool_call_end|><|tool_calls_section_end|>`,
    "search_web"
  ],
  [
    "LFM2",
    `<|tool_call_start|>[search_web(query="tides, now(ish)"), read_page(source=1)]<|tool_call_end|>`,
    "search_web",
    "read_page"
  ],
  [
    "DeepSeek R1",
    '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>search_web\n```json\n{"query": "tides"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>',
    "search_web"
  ],
  [
    "DeepSeek V3.1",
    `<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>search_web<｜tool▁sep｜>{"query":"tides"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>`,
    "search_web"
  ],
  [
    "DeepSeek V3.2",
    `<｜DSML｜function_calls>\n<｜DSML｜invoke name="search_web">\n<｜DSML｜parameter name="query" string="true">tides</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>`,
    "search_web"
  ],
  [
    "Command R7B",
    `<|START_ACTION|>[\n    {"tool_call_id": "0", "tool_name": "search_web", "parameters": {"query": "tides"}}\n]<|END_ACTION|>`,
    "search_web"
  ],
  [
    "gpt-oss",
    `<|channel|>commentary to=functions.search_web <|constrain|>json<|message|>{"query":"tides"}<|call|>`,
    "search_web"
  ],
  ["Apertus", `<|tools_prefix|>[{"search_web": {"query": "tides"}}]<|tools_suffix|>`, "search_web"],
  ["Nemotron Nano", `<TOOLCALL>[{"name": "search_web", "arguments": {"query": "tides"}}]</TOOLCALL>`, "search_web"],
  ["Firefunction", `functools[{"name": "search_web", "arguments": {"query": "tides"}}]`, "search_web"]
]
/** Any piece of a call: none of these forms' prose has one. */
const MARKUP = /<[|｜/a-z]|[|｜]>|[{}]|\[(?:TOOL|ARGS|CALL|\{)|call:|functools|search_web|google_search|"query"/i
const names = (s: { calls: Array<{ name: string }> }) => s.calls.map((c) => c.name)

describe.each(FORMS)("%s", (_model, call, ...wanted) => {
  test("is taken out whole, and nothing else is", () => {
    const alone = split(call)
    expect([alone.text, names(alone), alone.open]).toEqual(["", wanted, false])
    if (call.startsWith("{")) return // without a mark, only a reply that is nothing else counts
    const among = split(`I will look that up.\n\n${call}\n\nThat is all.`)
    expect([among.text, names(among)]).toEqual(["I will look that up.\n\nThat is all.", wanted])
  })

  test("never shows while it arrives, nor when it is cut off", () => {
    const lead = call.startsWith("{") ? "" : "I will look that up.\n"
    const text = lead + call
    const shown = []
    for (let i = 0; i <= text.length; i++) {
      const arriving = split(text.slice(0, i), { pending: true }).text
      const cut = split(text.slice(0, i)).text
      if (MARKUP.test(arriving) || !lead.startsWith(arriving.trimEnd())) shown.push(["arriving", i, arriving])
      // Of a mark's first few letters nobody can tell what they were to be.
      if (i > (lead === "" ? 45 : lead.length + 5) && MARKUP.test(cut)) shown.push(["cut", i, cut])
    }
    expect(shown.slice(0, 3)).toEqual([])
  })
})

test.each([
  ["no end", `<|tool_call>call:google_search{queries:["tides"]}`],
  ["no closing bracket", `<|tool_call>call:google_search{queries:["tides"]<tool_call|>`],
  ["a bracket too many", `<|tool_call>call:google_search{queries:["tides"]}}<tool_call|>`],
  ["a quote left open", `<|tool_call>call:google_search{queries:["tides]}<tool_call|>`],
  ["no start", `call:google_search{queries:["tides"]}<tool_call|>`],
  ["its start twice", `<|tool_call><|tool_call>call:google_search{queries:["tides"]}<tool_call|>`],
  ["JSON inside", `<|tool_call>{"name":"google_search","arguments":{"queries":["tides"]}}<tool_call|>`],
  ["no name", `<|tool_call>{queries:["tides"]}<tool_call|>`],
  ["nothing in it", `<|tool_call><tool_call|>`],
  ["words in it", `<|tool_call>I want to search the web<tool_call|>`],
  ["nothing after it", `<|tool_call>`]
])("Gemma's call with %s doesn't show, and the words around it stay", (_what, call) => {
  const text = `Let me check.\n\n${call}\n\nHere is what I know.`
  const got = split(text)
  expect(got.text).toBe("Let me check.\n\nHere is what I know.")
  expect(got.calls.length).toBeGreaterThan(0)
  for (let i = 0; i <= text.length; i++)
    expect([i, MARKUP.test(split(text.slice(0, i), { pending: true }).text)]).toEqual([i, false])
})

test.each([
  ["in a fence", "```\n" + GEMMA + "\n```"],
  ["in a fence that is still open", "Like so:\n\n```xml\n<tool_call>\n" + JSON_CALL],
  ["in a list's fence", "- Write:\n  ~~~\n  " + GEMMA + "\n  ~~~"],
  ["in code in a line", "Gemma writes `" + GEMMA + "`."],
  ["in an explanation", `A tool call in Gemma's format:\n\n${GEMMA}`],
  ["explained after it", `<tool_call>\n${JSON_CALL}\n</tool_call>\n\nThis is the syntax that Qwen uses.`],
  ["as an example", `For example:\n\n<tool_call>\n${JSON_CALL}\n</tool_call>`],
  ["as a tag that is named", "<tool_call> is the tag Qwen uses.\nMistral has [TOOL_CALLS] tokens."],
  ["as other JSON", `{"name": "Ada", "parameters": {"age": 36}}`],
  ["as other HTML", "<function>x</function> and <table><tr><td>{1}</td></tr></table>"]
])("markup stays %s", (_where, text) => {
  expect(split(text)).toEqual({ text, calls: [], raw: [], open: false })
})

test("who asks how a call is written sees one", () => {
  const asked = "What does a Gemma 4 tool call look like?"
  expect(split(GEMMA, { asked }).text).toBe(GEMMA)
  expect(split(GEMMA, { asked: "Try now!" }).text).toBe("")
})

test("what a call was for is known by its name", () => {
  const kinds = {
    search: [
      "google_search:search",
      "search_web",
      "webSearch",
      "brave_search",
      "browser.search",
      "functions.web_search_tool",
      "search",
      "google"
    ],
    page: ["read_page", "fetch_url", "web_fetch", "open_url"],
    image: ["generate_image", "dalle"],
    video: ["generate_video"],
    speech: ["synthesize_speech", "text_to_speech"],
    code: ["python"],
    other: ["search_files", "get_weather", "google_maps", "send_email", "notes__search"]
  }
  for (const [kind, all] of Object.entries(kinds))
    for (const name of all) expect([name, kindOf(name)]).toEqual([name, kind])
})
