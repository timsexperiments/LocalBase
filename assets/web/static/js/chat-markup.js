// Tool calls that a model wrote as text. Its engine turns a call into one Chat can run only when the model was
// offered tools; else the model's own markup arrives as words. split() takes it out of what is shown and says
// which tools it named. Nothing here, or anywhere else, runs a call that was found in text.

/** How calls start and end, from the chat templates of the models. Without an end, the brackets say where it is. */
const forms = [
  ["<|tool_call>", "<tool_call|>"], // Gemma 4
  ["<tool_call>", "</tool_call>"], // Qwen, Hermes, GLM, Granite 4, MiniMax M3 and many more
  ["<tool_calls>", "</tool_calls>"],
  ["<tool_call:opensource>", "</tool_call:opensource>"],
  ["<tool_calls:opensource>", "</tool_calls:opensource>"], // Hunyuan
  ["<toolcalls>", "</toolcalls>"],
  ["<TOOLCALL>", "</TOOLCALL>"], // Nemotron Nano
  ["<seed:tool_call>", "</seed:tool_call>"],
  ["<minimax:tool_call>", "</minimax:tool_call>"],
  ["<ifm|tool_calls>", "</ifm|tool_calls>"],
  ["<atem:function_calls>", "</atem:function_calls>"],
  ["<function_calls>", "</function_calls>"],
  ["<｜DSML｜function_calls>", "</｜DSML｜function_calls>"], // DeepSeek V3.2
  ["<｜DSML｜tool_calls>", "</｜DSML｜tool_calls>"],
  ["<｜tool▁calls▁begin｜>", "<｜tool▁calls▁end｜>"], // DeepSeek R1 and V3
  ["<｜tool▁call▁begin｜>", "<｜tool▁call▁end｜>"],
  ["[TOOL_CALLS]"], // Mistral
  ["<|python_tag|>"], // Llama 3
  ["<|tool_call|>", "<|/tool_call|>"], // Granite 3, Phi 4
  ["<|tool_calls|>", "<|/tool_calls|>"],
  ["<|function_call|>"], // GigaChat
  ["<|tool_call_start|>", "<|tool_call_end|>"], // LFM2
  ["<|tool_calls_section_begin|>", "<|tool_calls_section_end|>"], // Kimi K2
  ["<|tool_call_begin|>", "<|tool_call_end|>"],
  ["<|tool_call:begin|>", "<|tool_call:end|>"],
  ["<|START_ACTION|>", "<|END_ACTION|>"], // Command R7B
  ["<|tools_prefix|>", "<|tools_suffix|>"], // Apertus
  ["<|content_invoke_tool_json|>"],
  ["<|start|>assistant<|channel|>commentary to=", "<|call|>"], // gpt-oss
  ["<|channel|>commentary to=", "<|call|>"],
  ["<function=", "</function>"],
  ["<function name=", "</function>"],
  ["<invoke name=", "</invoke>"],
  ["functools["], // Firefunction
];
/** What may be left over around a call: ends without a start, and answers the model made up for itself. */
const stray = ['<|"|>', "<|tool_response>", "<tool_response|>", "<|tool_response|>", ...forms.flatMap(([, close]) => close ?? [])];

const literal = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const starts = forms.map(([open]) => open);
// Code comes first, so nothing in it is ever taken for a call.
const scan = new RegExp([
  "^[ \\t>]*(?:[-*+] |\\d+[.)] )?[ \\t]*(`{3,}|~{3,})[^`\\n]*$", // a fence
  "(`+)", // code in a line
  `(${starts.map(literal).join("|")})`,
  "^[ \\t]*(call:[\\w.:-]+\\s*\\{)", // Gemma 4, having left out how it starts
  `(${stray.map(literal).join("|")})`,
].join("|"), "gm");

/** A mark that no one writes by chance, unlike a tag that looks like HTML. */
const isToken = (open) => /[|｜[]/.test(open);

/** Where the bracket at `at` is closed again, or -1. */
function balanced(text, at) {
  let depth = 0, quoted = false;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if ("{[(".includes(c)) depth++;
    else if ("}])".includes(c) && --depth <= 0) return i + 1;
  }
  return -1;
}

/** Whether what follows a mark can still become a call. */
const couldBe = (body) => /^\s*(?:$|[{[<]|(?:call:)?[\w.:-]+\s*(?:$|[\n{[(<]))/.test(body);

/** Where the brackets of a call without an end are closed; else where the model went on with other words. */
function endOf(text, from) {
  // Mistral: [TOOL_CALLS]name[CALL_ID]1[ARGS]{…}
  from += /^[ \t]*[\w.-]+(?:\[CALL_ID\]\w*)?(?:\[ARGS\])?/.exec(text.slice(from))?.[0].length ?? 0;
  const at = text.slice(from).search(/[{[(]/);
  const lead = at < 0 ? "" : text.slice(from, from + at);
  // Between tags, a bracket is part of what is said.
  let end = at < 0 || /<|\n\s*\n/.test(lead) ? -1 : balanced(text, from + at);
  if (end > 0) return { end, closed: true };
  for (const gap of text.slice(from).matchAll(/\n\s*\n/g)) {
    const rest = text.slice(from + gap.index + gap[0].length);
    if (/</.test(lead) && text[from + gap.index - 1] !== ">") continue; // inside what a tag holds
    if (/^[^\s}\]"'<]/.test(rest) && !/<\||\|>|｜>/.test(rest)) return { end: from + gap.index, closed: false };
  }
  return { end: text.length, closed: false };
}

const all = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1]);

function fromJson(text) {
  const at = text.search(/[{[]/);
  if (at < 0) return [];
  try {
    const value = JSON.parse(text.slice(at, balanced(text, at)));
    return [value].flat().flatMap((v) => {
      if (!v || typeof v !== "object") return [];
      const name = v.name ?? v.tool_name ?? v.function?.name ?? v.function;
      const keys = Object.keys(v);
      return typeof name === "string" ? [name] : keys.length === 1 && v[keys[0]] && typeof v[keys[0]] === "object" ? keys : [];
    });
  } catch {
    return all(text, /"(?:name|tool_name)"\s*:\s*"([^"]+)"/g).slice(0, 1);
  }
}

/** The names of the tools in a call, whatever form it has. */
function namesIn(raw, open) {
  const body = raw.startsWith(open) ? raw.slice(open.length) : raw;
  for (const names of [
    () => all(raw, /call:([\w.:-]*\w)/g),
    () => all(raw, /<(?:[\w｜]*[:｜])?(?:invoke|function|call)\s+name\s*=\s*"([^"]+)"/g),
    () => all(raw, /<function=([^>\s]+)>?/g),
    () => all(raw, /to=(?:functions\.)?([\w.-]+)/g),
    () => all(raw, /functions\.([\w-]+):\d+/g),
    () => all(raw, /begin｜>\s*(?:function<｜tool▁sep｜>)?([\w.-]+)/g),
    () => all(raw, /\[TOOL_CALLS\]\s*([\w.-]+)/g),
    () => all(raw, /<\|tool_call(?:_begin|:begin)\|>\s*(?:id\S*<\|tool_call:name\|>)?([\w.-]+)/g),
    () => all(body, /^\s*([\w.-]+?)\.call\(/g),
    () => all(body, /(?:^|<tool_call>)\s*([\w.:-]+)\s*(?=[{<\n])/g),
    () => fromJson(body),
    () => all(body.replace(/"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/g, '""'), /(?:^\s*\[?|,)\s*([A-Za-z_][\w.]*)\(/g),
    () => all(body, /^\s*([\w.:-]+)\s*(?=<|$)/g),
  ]) {
    const found = names();
    if (found.length) return found;
  }
  return [];
}

const searches = /^(?:(?:web|google|bing|brave|duckduckgo|ddg|internet|browser|online|tavily)_)?search(?:_(?:the|web|internet|online|google|engine|query|search|retrieval))*$|^(?:google|web|browse|browser|web_browser|browse_web|browse_internet)$/;
const reads = /^(?:read|fetch|open|visit|get|load|browse|scrape)_(?:the_)?(?:web_?)?(?:page|url|site|website|link)s?(?:_content)?$|^(?:web|url|page)_?(?:fetch|read|reader|extract|scrape)$/;
const makes = {
  image: /^(?:generate|create|make|draw)_(?:an_)?(?:image|picture|photo)s?$|^(?:image_gen\w*|dall_?e\w*|text_to_image|text2im)$/,
  video: /^(?:generate|create|make)_(?:a_)?video$|^(?:video_gen\w*|text_to_video)$/,
  speech: /^(?:synthesize|generate|create|make)_(?:speech|audio)$|^(?:text_to_speech|tts)$/,
};
/** What a tool with this name is for: "search", "page", "image", "video", "speech", "code" or "other". */
export function kindOf(name) {
  const plain = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^(?:functions|tools|default_api|browser_tools)_|^_|_(?:tool)?$/g, "");
  return searches.test(plain) ? "search" : reads.test(plain) ? "page" : /^(?:python|code_interpreter|ipython|run_code|execute_code)$/.test(plain) ? "code"
    : Object.keys(makes).find((kind) => makes[kind].test(plain)) ?? "other";
}

const topic = /\b(?:tool|function)[- _]?call|\b(?:syntax|markup|tags?|tokens?|templates?|formats?)\b/i;
const intent = /(?:\b(?:i['’]?ll|i will|let me|i['’]m going to|i need to|i should)\b)(?! (?:show|give|explain|write|describe))/i;
const example = /\b(?:examples?|looks? like|like this|as follows|following)\b[^.\n]{0,60}:\s*$/i;
/** Whether the words around a call are about how calls are written. */
const explains = (before, after) => (topic.test(before + after) && !intent.test(before)) || example.test(before);
const near = 240;
/** The words after a call, without another call's. */
const after = (text, at) => text.slice(at, at + near).split(/<\/?[\w|｜]*:?(?:tool|func|invoke)|\[TOOL|call:/i)[0];

/** Two parts of a text with a call gone from between them, and no more than one empty line there. */
function joined(a, b) {
  if (!a.trim() || !b.trim()) return a + b;
  const gap = /\s*$/.exec(a)[0] + /^\s*/.exec(b)[0];
  const lines = gap.split("\n").length - 1;
  return a.trimEnd() + (lines > 1 ? "\n\n" : lines ? "\n" : gap && " ") + b.trimStart();
}

/** A reply that is nothing but the inputs of a call, as Llama writes it. */
const wholeJson = /^\s*\[?\s*\{\s*(?:"type"\s*:\s*"function"\s*,\s*)?"name"\s*:\s*"([\w.:-]+)"/;
const mayBecomeJson = /^\s*\[?\s*(?:\{\s*(?:"type"\s*:\s*"function"\s*,?\s*)?(?:"[a-z]{0,4}"?\s*(?::\s*(?:"[\w.:-]*)?)?)?)?$/;

/** How much of the end of a text may be the start of a mark. */
function partial(text) {
  const tail = text.slice(-60);
  for (let i = 0; i < tail.length; i++) {
    const end = tail.slice(i);
    if ([...starts, ...stray].some((mark) => mark.length > end.length && mark.startsWith(end))) return end.length;
  }
  return /(?:^|\n)[ \t]*(c(?:a(?:l(?:l(?::[\w.:-]*)?)?)?)?)$/.exec(tail)?.[1].length ?? 0;
}

/**
 * A model's text without the calls in it: {text, calls: [{name, kind}], raw, open}. `raw` is what was taken out.
 * While the reply is `pending`, `open` says that a call is being written, and what may be the start of one is
 * held back. `asked` is the message it answers: who asks how a call is written gets to see one.
 */
export function split(text, { pending = false, asked = "" } = {}) {
  const whole = { text, calls: [], raw: [], open: false };
  if (/\b(?:tool|function)[- _]?call(?:s|ing)?\b|<\|?tool|markup/i.test(asked)) return whole;
  const calls = [], raw = [], kept = [];
  let from = 0, open = false, isCode = false;
  const take = (start, end, names, fallback) => {
    kept.push(text.slice(from, start));
    from = end;
    raw.push(text.slice(start, end).trim());
    calls.push(...(names.length ? names.map((name) => ({ name, kind: kindOf(name) })) : [{ name: "", kind: fallback }]));
  };

  const json = wholeJson.exec(text);
  if (json && kindOf(json[1]) !== "other") {
    const at = text.search(/[{[]/), end = balanced(text, at);
    if (end < 0 ? true : !text.slice(end).trim() && /"(?:arguments|parameters)"\s*:/.test(text))
      return { text: "", calls: pending && end < 0 ? [] : fromJson(text).map((name) => ({ name, kind: kindOf(name) })), raw: [text.trim()], open: pending && end < 0 };
  }
  if (pending && text.trim() && mayBecomeJson.test(text)) return { ...whole, text: "" };

  scan.lastIndex = 0;
  for (let m; (m = scan.exec(text)); ) {
    const [mark, fence, ticks, start, bare, left] = m;
    if (fence) {
      const close = new RegExp(`^[ \\t>]*${fence[0]}{${fence.length},}[ \\t]*$`, "gm");
      close.lastIndex = m.index + mark.length;
      isCode = !close.exec(text);
      if (isCode) break;
      scan.lastIndex = close.lastIndex;
      continue;
    }
    if (ticks) {
      const gap = /\n[ \t]*\n/g;
      gap.lastIndex = scan.lastIndex;
      const rest = text.slice(scan.lastIndex, gap.exec(text)?.index);
      const close = new RegExp(`(?<!\`)${ticks}(?!\`)`).exec(rest);
      if (close) scan.lastIndex += close.index + ticks.length;
      else if (pending && rest.length === text.length - scan.lastIndex) {
        isCode = true;
        break;
      }
      continue;
    }
    const at = m.index + (bare ? mark.length - bare.length : 0);
    const before = text.slice(Math.max(0, at - near, from), at);
    if (left) {
      if (explains(before, after(text, at + left.length)) || (!isToken(left) && !calls.length)) continue;
      kept.push(text.slice(from, at));
      from = scan.lastIndex;
      // An answer that the model made up for its own call.
      if (left.startsWith("<|tool_response")) {
        const rest = text.slice(from), close = rest.indexOf("<tool_response|>");
        if (close >= 0) from += close;
        else if ("response:".startsWith(rest.trim().slice(0, 9))) from = text.length;
        scan.lastIndex = from;
      }
      continue;
    }
    const mine = start ?? "", inside = at + mine.length;
    const close = bare ? "<tool_call|>" : forms.find(([o]) => o === start)[1];
    let end = close ? text.indexOf(close, inside) : -1;
    const again = mine ? text.indexOf(mine, inside) : -1;
    if (end >= 0 && again >= 0 && again < end) end = -1;
    let closed = end >= 0;
    if (closed) end += close.length;
    else ({ end, closed } = endOf(text, start?.endsWith("[") ? inside - 1 : inside));
    const body = text.slice(inside, end);
    const token = !!bare || isToken(mine);
    const rest = text.slice(end).split("\n")[0].trim();
    const line = text.slice(text.lastIndexOf("\n", at) + 1, at).trim();
    const isCall = token || mine === "<|python_tag|>" || mine.endsWith("=")
      || (closed ? /[{<[(]/.test(body) : couldBe(body)) || (closed && !rest && !line);
    if (!isCall || (!token && line && rest) || explains(before, closed ? after(text, end) : "")) continue;
    if (pending && (!closed || (close && !text.slice(0, end).endsWith(close)))) {
      kept.push(text.slice(from, at));
      from = text.length;
      open = true;
      break;
    }
    take(at, end, namesIn(text.slice(at, end), mine), mine === "<|python_tag|>" ? "code" : "unclear");
    scan.lastIndex = end;
  }

  if (!open && !isCode) {
    const held = partial(text.slice(from));
    if (pending && held) {
      kept.push(text.slice(from, text.length - held));
      from = text.length;
    } else if (held && calls.length) {
      kept.push(text.slice(from, text.length - held));
      from = text.length;
    } else if (held >= 5) take(text.length - held, text.length, [], "unclear"); // it was stopped there
  }
  if (!kept.length) return whole;
  kept.push(text.slice(from));
  const clean = kept.reduce(joined);
  return { text: calls.length || open ? clean.trimEnd() : clean, calls, raw, open };
}

const read = new WeakMap(); // by message, as it was when it was last read
/**
 * What a message says without the calls its model wrote as text: {text, reasoning, calls, raw, open}, as split()
 * has them. `messages` are those of its chat. Calls in its thoughts count only when it says nothing else.
 */
export function partsOf(m, messages) {
  const none = { text: m.text, reasoning: m.reasoning, calls: [], raw: [], open: false };
  if (m.role !== "assistant") return none;
  const asked = messages.slice(0, messages.indexOf(m)).findLast(({ role }) => role === "user")?.text ?? "";
  const pending = !!m.pending;
  const known = read.get(m);
  if (known && known.text === m.text && known.reasoning === m.reasoning && known.asked === asked && known.pending === pending) return known.parts;
  const words = split(m.text, { pending, asked });
  const thoughts = m.reasoning ? split(m.reasoning, { pending: pending && !m.text, asked }) : none;
  const isAll = !words.text.trim() && !words.calls.length && !words.open && !m.web && !m.artifacts?.length;
  const parts = { ...words, reasoning: thoughts.text, ...(isAll ? { calls: thoughts.calls, raw: thoughts.raw, open: thoughts.open } : {}) };
  if (!m.reasoning) parts.reasoning = m.reasoning;
  read.set(m, { text: m.text, reasoning: m.reasoning, asked, pending, parts });
  return parts;
}

/** Messages as a model is sent them: a call it wrote as text would teach it to write more. */
export const withoutCalls = (messages) => messages.map((m) => {
  const { text } = partsOf(m, messages);
  return text === m.text ? m : { ...m, text, protocol: undefined };
});
