// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Tool calls that a model wrote as text, as the chat templates of the models write them. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { script } from "./support.ts"

const { kindOf, partsOf, split, withoutCalls } = await script("chat-markup")
// A fault in it is caught there, and the text shown as it is. Here it must fail the test.
const warn = console.warn
beforeAll(() => {
  console.warn = (e) => {
    throw e
  }
})
afterAll(() => {
  console.warn = warn
})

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
  ["Nemotron Nano", `<TOOLCALL>[{"name": "search_web", "arguments": {"query": "tides"}}]</TOOLCALL>`, "search_web"]
]
/** Any piece of a call: none of these forms' prose has one. */
const MARKUP =
  /<[|\uFF5C/a-z]|[|\uFF5C]>|[{}]|\[(?:TOOL|ARGS|CALL|\{)|call:|functools|search_web|google_search|"query"/i
const names = (s: { calls: Array<{ name: string }> }) => s.calls.map((c) => c.name)
const plain = (text: string) => text.replace(/\s+/g, " ").trim()

/** Checks a text at every split: nothing that was shown goes again, and reading on is like reading it all. */
const arrive = (text: string, look?: (shown: string, i: number) => void) => {
  const message = { role: "assistant", text: "", pending: true }
  let before = ""
  for (let i = 1; i <= text.length; i++) {
    message.text = text.slice(0, i)
    const shown = partsOf(message).text
    if (shown !== split(message.text, { pending: true }).text) throw new Error(`read otherwise at ${i}`)
    if (!plain(shown).startsWith(before))
      throw new Error(`\u201C${before}\u201D became \u201C${plain(shown)}\u201D at ${i}`)
    look?.(shown, i)
    before = plain(shown)
  }
  const whole = split(text)
  expect(partsOf({ ...message, pending: false }).text).toBe(whole.text)
  message.pending = false
  expect(partsOf(message).text).toBe(whole.text)
  // Bare JSON goes only when the reply has ended.
  if (!plain(whole.text).startsWith(before) && !(whole.text === "" && /^\s*\{/.test(text)))
    throw new Error(`\u201C${before}\u201D ended as \u201C${plain(whole.text)}\u201D`)
  return whole
}

describe.each(FORMS)("%s", (_model, call, ...wanted) => {
  test("is taken out whole, and nothing else is", () => {
    const alone = split(call)
    expect([alone.text, names(alone), alone.open]).toEqual(["", wanted, false])
    const among = split(`I will look that up.\n\n${call}\n\nThat is all.`)
    expect([among.text, names(among)]).toEqual(["I will look that up.\n\nThat is all.", wanted])
  })

  test("never shows while it arrives", () => {
    const shown: Array<[number, string]> = []
    arrive(`I will look that up.\n${call}\nThat is all.`, (text, i) => {
      if (MARKUP.test(text)) shown.push([i, text])
    })
    expect(shown.slice(0, 3)).toEqual([])
  })

  test("doesn't show when it is cut off within its arguments", () => {
    const lead = "I will look that up."
    const inputs = call.search(/tides|today|recent|"\|>a/)
    for (let i = inputs; i <= call.length; i++) {
      // Where a second call has only begun, its mark alone is no call yet.
      const { text } = split(`${lead}\n${call.slice(0, i)}`)
      expect([i, text.replace(/\s*(?:<\|tool_call>[cal:]*|\[[A-Z_]*\]?\w*|re?s?p?o?n?s?e?:?\w*)$/, "")]).toEqual([
        i,
        lead
      ])
    }
  })
})

test.each([
  ["no end", `<|tool_call>call:google_search{queries:["tides"]}`],
  ["no closing bracket", `<|tool_call>call:google_search{queries:["tides"]<tool_call|>`],
  ["a bracket too many", `<|tool_call>call:google_search{queries:["tides"]}}<tool_call|>`],
  ["its start twice", `<|tool_call><|tool_call>call:google_search{queries:["tides"]}<tool_call|>`],
  ["JSON inside", `<|tool_call>{"name":"google_search","arguments":{"queries":["tides"]}}<tool_call|>`]
])("Gemma's call with %s doesn't show, and the words around it stay", (_what, call) => {
  const got = arrive(`Let me check.\n\n${call}\n\nHere is what I know.`, (text) => expect(text).not.toMatch(MARKUP))
  expect([got.text, names(got)]).toEqual(["Let me check.\n\nHere is what I know.", ["google_search"]])
})

const FENCE = "```"
const HERMES = `<tool_call>\n${JSON_CALL}\n</tool_call>`
/** What is no call, or stands where it is meant to be read. */
test.each([
  ["a call in a fence", `${FENCE}\n${GEMMA}\n${FENCE}`],
  ["a call in a fence that is still open", `Like so:\n\n${FENCE}xml\n<tool_call>\n${JSON_CALL}`],
  ["a call in a list's fence", `- Write:\n  ~~~\n  ${GEMMA}\n  ~~~`],
  ["a call in a fence in a fence", `${FENCE}\`md\n${FENCE}\n${HERMES}\n${FENCE}\n${FENCE}\``],
  ["a call in code in a line", "Gemma writes `" + GEMMA + "`."],
  ["a call in a line's three ticks", `Text ${FENCE} ${GEMMA} ${FENCE} end`],
  [
    "a call in a quoted log",
    'Your log says:\n\n> <tool_call>\n> {"name":"search_web","arguments":{}}\n> </tool_call>\n\nThat means the server never parsed it.'
  ],
  [
    "a call in an indented block",
    `Like so:\n\n    <tool_call>\n    {"name":"x","arguments":{}}\n    </tool_call>\n\nEnd.`
  ],
  ["a call as JSON in a fence", `${FENCE}json\n${JSON_CALL}\n${FENCE}`],
  ["JSON for a tool Chat doesn't know", '{"name": "get_weather", "arguments": {"city": "Rome"}}'],
  ["JSON that sorts", '{"name":"sort","arguments":{"list":[3,1,2]}}'],
  ...["google", "tts", "python", "web", "browser"].map(
    (name) => [`settings for ${name}`, `{"name":"${name}","parameters":{"api_key":"abc","region":"eu"}}`] as const
  ),
  [
    "a list of signatures",
    '[{"name":"add","arguments":{"a":"int","b":"int"}},{"name":"sub","arguments":{"a":"int","b":"int"}}]'
  ],
  ["a list of calls", `[${JSON_CALL}]`],
  [
    "a definition without properties",
    '{"type":"function","name":"get_weather","parameters":{"type":"object","required":["city"]}}'
  ],
  ["a definition of Chat's own tool", '{"name":"search_web","parameters":{"type":"object","required":["query"]}}'],
  ["an event", 'Here is the event:\n{"name": "page_view", "arguments": {"page": "/home"}}\nSend it to the queue.'],
  ["settings that are cut off", '{"name":"train","parameters":{'],
  ["a call that is cut off", '{"name":"search_web","arguments":{"query":"a"'],
  ["JSON after other words", `I will search.\n${JSON_CALL}`],
  ["JSON before other words", `${JSON_CALL}\nDone.`],
  ["JSON, two of it", `${JSON_CALL}; ${JSON_CALL}`],
  ["a type of a list", 'List<tool_call> parse(json={"a":1})'],
  ["a type of a list of calls", `List<tool_call>${JSON_CALL}</tool_call>`],
  ["a tag before CSS", "In <tool_call> body {color: red} is CSS"],
  ["a call in quotation marks", `It wrote \u201C${GEMMA}\u201D there.`],
  ["a call in straight quotation marks", `It wrote "${GEMMA}" there.`],
  ["a call in a table", `| Model | Writes |\n| --- | --- |\n| Gemma | ${GEMMA} |`],
  ["a call in HTML's code", `<pre><code>${HERMES}</code></pre>`],
  ["a call in HTML's code, on its own line", `<pre>\n${HERMES}\n</pre>`],
  ["a list of records", '[{"name":"Python","year":1991},{"name":"Go","year":2009}]'],
  ["a list of companies", '[{"name":"Google","founded":1998},{"name":"Apple","founded":1976}]'],
  ...["Google", "Search", "Browser", "web", "search_engine"].map(
    (name) => [`a record named ${name}, cut off`, `[{"name":"${name}","year":1991},{"na`] as const
  ),
  ["a record with parameters", '{"name": "Ada", "parameters": {"age": 36}}'],
  ["settings", '{"name": "my_model", "parameters": {"rate": 0.1}}'],
  [
    "a tool's definition",
    '{"name": "web_search", "description": "Search the web", "parameters": {"type":"object","properties":{"query":{"type":"string"}}}}'
  ],
  [
    "a tool's definition without a description",
    '{"name": "web_search", "parameters": {"type": "object", "properties": {"query": {"type": "string"}}}}'
  ],
  [
    "a tool's definition after a mark",
    '<tool_call>{"name": "web_search", "parameters": {"type": "object", "properties": {}}}</tool_call>'
  ],
  ["a picture tool's definition", '{"type":"function","name":"generate_image","description":"x","parameters":{}}'],
  ["a list of tools", '[{"name":"search","parameters":{"q":"string"}},{"name":"delete_user","parameters":{}}]'],
  ["a call within other JSON", '{\n"method": "tools/call",\n"params":\n{"name": "search_web", "arguments": {}}\n}'],
  ["JSON with words after it", `${JSON_CALL} is what it sent.`],
  [
    "Llama's mark in prose",
    "Llama 3 writes <|python_tag|> before Python it wants run, and <|eom_id|> after it. That is how it differs from Llama 2, which had nothing like it."
  ],
  [
    "Mistral's mark in prose",
    "The parser looks for [TOOL_CALLS] and reads JSON until the end. Then it runs the thing and returns."
  ],
  [
    "Mistral's marks in prose",
    "Mistral puts [TOOL_CALLS] before the name of what it wants to run. [INST] marks what you say.\nIt is all quite simple.\n\nNext part."
  ],
  ["Gemma's marks in prose", "Gemma 4 begins with <|tool_call> and closes with <tool_call|>, unlike Qwen."],
  [
    "gpt-oss's marks in prose",
    "In gpt-oss the header is <|start|>assistant<|channel|>commentary to=functions.x and the end is <|call|>. The final channel is for you."
  ],
  ["a tag in prose", "<tool_call> is the tag Qwen uses.\nMistral has [TOOL_CALLS] tokens."],
  ["tags around a list", "<tool_calls> holds a list {a, b} and closes with </tool_calls>"],
  ["Python's functools", "Try functools[0] and then carry on (really)."],
  ["functools in code", 'import functools\nx = functools["a"]\nprint(x)\n\nok'],
  ["functions in XML", '<functions>\n<function name="add">\n  <arg>a</arg>\n</function>\n</functions>'],
  [
    "a function in XML",
    'Put this in the file:\n\n<function name="add" returns="int"><param>a</param></function>\n\nThen restart.'
  ],
  ["NAnt's invoke", 'Use NAnt:\n\n<invoke name="build">\n  <arg value="x"/>\n</invoke>\n\nDone.'],
  ["an old dialect", "<function=main> is how that old dialect writes it.\n\nRest of the answer."],
  ["other HTML", "<function>x</function> and <table><tr><td>{1}</td></tr></table>"],
  ["escaped tags", '&lt;tool_call&gt;{"name":"x"}&lt;/tool_call&gt;'],
  ["settings that say call", "call: {a}\ncall:foo {\n  bar: 1\n}\nMore text"],
  ["a line of another language", "call:setup { x }\nThen press play."],
  ["a mark with only a name", "<tool_call>search_web\nThe answer is 42 (really).\nMore words."],
  ["Mistral's mark with only a name", "[TOOL_CALLS]search_web\nThe answer is 42.\nMore (yes)."],
  ["arguments that make no sense", `<|tool_call>call:search{q:"it's 5" long"}\nThe answer is 42.\nMore`],
  ["a mark with words in it", "<|tool_call>I want to search the web<tool_call|>"],
  ["a mark with no name in it", `<|tool_call>{queries:["tides"]}<tool_call|>`],
  ["a tool's answer", '<tool_response>\n{"a":1}\n</tool_response>'],
  ...[
    "The type is List<func",
    "Use List<tool",
    "Write <tool",
    "Prefix is <minim",
    "It ends in <|",
    "It ends in <tool_call",
    "It ends in <tool_call>",
    "if a <",
    "He dialled the last one:\ncall:",
    "Type this:\ncall",
    "The end of the c\nc",
    "I like fun"
  ].map((text) => [`\u201C${text}\u201D at the end`, text] as const)
])("stays: %s", (_what, text) => {
  expect(split(text)).toEqual({ text, calls: [], raw: [], open: false })
  arrive(text)
})

const ONE = '<tool_call>{"name":"search_web","arguments":{"query":"a"}}</tool_call>'
const TWO = '<tool_call>{"name":"read_page","arguments":{"source":1}}</tool_call>'
/** What is a call, whatever is said around it. */
test.each<[string, string, string, ...Array<string>]>([
  [
    "after words on formats",
    `Image formats change often.\n\n${GEMMA}`,
    "Image formats change often.",
    "google_search:search"
  ],
  [
    "after words on tokens",
    `The newest JWT token library, checking.\n${GEMMA}`,
    "The newest JWT token library, checking.",
    "google_search:search"
  ],
  ["before words on formats", `${GEMMA}\n\nThe date format is ISO.`, "The date format is ISO.", "google_search:search"],
  [
    "after \u201Cfollowing\u201D",
    `Following up on ferries:\n${GEMMA}`,
    "Following up on ferries:",
    "google_search:search"
  ],
  [
    "after \u201Cexamples\u201D",
    `Here are examples of ferries: ${GEMMA}`,
    "Here are examples of ferries:",
    "google_search:search"
  ],
  ["two on a line", `Let me look.${ONE}${TWO}`, "Let me look.", "search_web", "read_page"],
  ["two on a line, apart", `Let me look. ${ONE} ${TWO}`, "Let me look.", "search_web", "read_page"],
  ["between words", `Let me look. ${ONE} One moment.`, "Let me look. One moment.", "search_web"],
  [
    "without an end, before an answer",
    '<tool_call>{"name":"search_web","arguments":{"q":1}} Here is the real answer: 42.',
    "Here is the real answer: 42.",
    "search_web"
  ],
  [
    "with marks in its words",
    '<tool_call><tool_call>{"name":"search_web","arguments":{"q":"how to close </tool_call> tags"}}</tool_call></tool_call>',
    "",
    "search_web"
  ],
  [
    "several in one mark",
    '<function_calls>\n<invoke name="search_web">\n<parameter name="query">a</parameter>\n</invoke>\n<invoke name="read_page">\n<parameter name="source">1</parameter>\n</invoke>\n</function_calls>\nDone.',
    "Done.",
    "search_web",
    "read_page"
  ],
  ["before the end marks of its model", `Let me look.\n${GEMMA}</s><|eom_id|>`, "Let me look.", "google_search:search"],
  ["before DeepSeek's end mark", `${ONE}<\uFF5Cend\u2581of\u2581sentence\uFF5C>`, "", "search_web"],
  ...["\nThe ferry leaves at nine.", " The ferry leaves at nine.", " 42", "42", " Yes", "\nresponse: nine"].map(
    (answer): [string, string, string, string] => [
      `before an answer after Gemma's mark: ${JSON.stringify(answer)}`,
      `${GEMMA}<|tool_response>${answer}`,
      answer.trim(),
      "google_search:search"
    ]
  ),
  // Nothing in its shape tells a whole call that is explained, outside of code, from one that was meant.
  [
    "explained, outside of code",
    'So schreibt Qwen das:\n\n<tool_call>\n{"name":"suche","arguments":{"q":"x"}}\n</tool_call>\n\nDanach antwortet der Server.',
    "So schreibt Qwen das:\n\nDanach antwortet der Server.",
    "suche"
  ]
])("goes: a call %s", (_what, text, left, ...wanted) => {
  const got = arrive(text)
  expect([got.text, names(got)]).toEqual([left, wanted])
})

/** JSON without a mark: only a whole reply that is one complete call of a tool there is. */
test.each([
  ["search_web", '{"name": "search_web", "arguments": {"query": "Rome"}}'],
  ["search_web", '{"type": "function", "name": "search_web", "parameters": {"query": "tides"}}\n'],
  ["read_page", '{\n  "name": "read_page",\n  "parameters": {"source": 1}\n}'],
  ["notes__add", '{"name": "notes__add", "parameters": {"text": "Rome"}}']
])("goes: a whole reply that calls %s as JSON", (name, text) => {
  const { calls, open, ...whole } = split(text)
  expect([whole.text, whole.raw, names({ calls }), open]).toEqual(["", [text.trim()], [name], false])
  // While it arrives it may be anything.
  for (let i = 1; i <= text.length; i++) expect(split(text.slice(0, i), { pending: true }).text).toBe(text.slice(0, i))
  for (let i = 1; i < text.trim().length; i++) expect(split(text.slice(0, i)).text).toBe(text.slice(0, i))
})

test("a fault in reading a reply shows it as it is", () => {
  const throwing = console.warn
  const exec = RegExp.prototype.exec
  console.warn = () => {}
  RegExp.prototype.exec = () => {
    throw new Error("a fault")
  }
  let parts, sent
  try {
    parts = partsOf({ role: "assistant", text: GEMMA, reasoning: ONE })
    sent = withoutCalls([{ role: "assistant", text: GEMMA }])
  } finally {
    RegExp.prototype.exec = exec
    console.warn = throwing
  }
  expect(parts).toEqual({ text: GEMMA, reasoning: ONE, calls: [], raw: [], open: false })
  expect(sent).toEqual([{ role: "assistant", text: GEMMA }])
})

test("ordinary replies come through unchanged at every split", async () => {
  const texts = await Promise.all(
    ["README.md", "docs/web-search.md", "docs/internals/threat-model.md"].map((file) =>
      Bun.file(`${import.meta.dir}/../../../${file}`).text()
    )
  )
  for (const text of texts) {
    const part = text.slice(0, 6000)
    expect(arrive(part)).toEqual({ text: part, calls: [], raw: [], open: false })
    expect(split(text).text).toBe(text)
  }
}, 60_000)

test("any mix of marks reads the same however it arrives, and none is a fault", () => {
  const pieces = [
    "Word and more. ",
    "\n",
    "\n\n",
    "`",
    FENCE,
    "```js\n",
    "~~~\n",
    "    ",
    "> ",
    "- ",
    "{",
    "}",
    "[",
    "]",
    '"',
    "<",
    "<tool",
    "</tool_call>",
    "<tool_call>",
    "<|tool_call>",
    "<tool_call|>",
    "[TOOL_CALLS]",
    "call:",
    JSON_CALL,
    ONE,
    GEMMA,
    "<function=a>",
    "<parameter=b>",
    "</parameter>",
    "</function>",
    ";",
    ",",
    ":",
    "search_web",
    "(",
    '<|"|>',
    "<function_calls>",
    '<invoke name="a">',
    "</invoke>",
    "[a(b=1)]",
    "<|tool_response>response:a{b:1}<tool_response|>",
    "\u00E9 \u{1f642}",
    '{"name":"x",',
    "\r\n"
  ]
  let seed = 7
  const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n
  for (let i = 0; i < 1000; i++) {
    const text = Array.from({ length: 1 + next(9) }, () => pieces[next(pieces.length)]).join("")
    const { calls, text: left } = arrive(text)
    if (!calls.length) expect(left).toBe(text)
  }
}, 60_000)

test("every form reads the same however it is split", () => {
  let seed = 11
  const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n
  const marks = [
    "<|channel|>commentary to=f <|message|>",
    "<tool_call>",
    "[TOOL_CALLS]",
    "<|tool_call>",
    "<|tool_response>",
    " One moment. ",
    "\n\n",
    "</s>"
  ]
  for (let i = 0; i < 600; i++) {
    const some = () => (next(3) ? FORMS[next(FORMS.length)]![1] : marks[next(marks.length)]!)
    const whole = Array.from({ length: 1 + next(4) }, some).join("")
    const text = next(2) ? whole : whole.slice(0, next(whole.length))
    const once = split(text)
    for (let k = 0; k < 4; k++) {
      const message = { role: "assistant", text: "", pending: true }
      while (message.text.length < text.length) {
        message.text = text.slice(0, message.text.length + 1 + next(1 + 20 * k))
        partsOf(message)
      }
      message.pending = false
      const { text: left, calls } = partsOf(message)
      expect([text, left, calls]).toEqual([text, once.text, once.calls])
    }
  }
}, 60_000)

test("the time to read a text grows as its length does", () => {
  const units = [
    " ",
    "\n",
    "\t",
    "<",
    "`",
    "{",
    "[",
    "> \t",
    "a `b\n",
    "~~~x\n",
    "<tool_call> is a tag\n\n",
    "<tool_call>",
    "<tool_call>\n",
    "<|tool_call>",
    "<|tool_call>{",
    "[TOOL_CALLS]",
    "call:",
    "<function=a>",
    "<function=a><parameter=b>",
    '<tool_call>{"a":1}\n',
    '<tool_call>{"name":"a","arguments":{"b":',
    '{"name":"a","arguments":{"b":\n',
    '{"name":"a","arguments":{"b":[1,\n',
    "<|tool_call>call:a{x:1}\n\n",
    `${ONE}\n`,
    '<|"|>',
    "<|tool_response>",
    "<tool_call> [TOOL_CALLS] {\n\n",
    "Word and more words here.\n\n"
  ]
  // The work of this process alone, not how long it had to wait for a busy machine.
  const work = (text: string, times: number, pending: boolean) => {
    const from = process.cpuUsage()
    for (let i = 0; i < times; i++) split(text, { pending })
    const { user, system } = process.cpuUsage(from)
    return (user + system) / 1000
  }
  // Ended in two ways: some of these are only found to be no call by what comes last.
  for (const [unit, end, pending] of units.flatMap((unit) =>
    ["", " !"].flatMap((end) => [true, false].map((pending) => [unit, end, pending] as const))
  )) {
    // As much text in 32 pieces as in one: that is as much work, or 32 times as much if it grew as the square.
    const [piece, whole] = [2000, 64_000].map((length) => unit.repeat(length / unit.length) + end) as [string, string]
    let growth = Infinity
    for (let i = 0; i < 5 && growth >= 8; i++) {
      const pieces = work(piece, 32, pending)
      growth = Math.min(growth, work(whole, 1, pending) / Math.max(1, pieces))
    }
    expect([unit, end, pending, growth < 8 ? "fine" : growth]).toEqual([unit, end, pending, "fine"])
  }
}, 60_000)

test("what is settled isn't read again while a reply arrives", () => {
  const message = {
    role: "assistant",
    text: `Words, \`code\` and [links](x).\n\n${ONE}\n\n`.repeat(200),
    pending: true
  }
  partsOf(message)
  // Where each pattern starts to read the message: never before what had arrived already, but for the last line.
  const exec = RegExp.prototype.exec
  const starts: Array<number> = []
  RegExp.prototype.exec = function (text) {
    if (text === message.text) starts.push(this.lastIndex)
    return exec.call(this, text)
  }
  try {
    for (const piece of ["More ", "words, ", "\n\nand ", ONE.slice(0, 20), ONE.slice(20), " so.\n", "- a\n", "Fine."]) {
      const line = message.text.trimEnd().lastIndexOf("\n") + 1
      starts.length = 0
      message.text += piece
      partsOf(message)
      expect(starts.length).toBeGreaterThan(0)
      expect(Math.min(...starts)).toBeGreaterThanOrEqual(line)
    }
  } finally {
    RegExp.prototype.exec = exec
  }
  expect(partsOf(message).text).toBe(split(message.text, { pending: true }).text)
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
