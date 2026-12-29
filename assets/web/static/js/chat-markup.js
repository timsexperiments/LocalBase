// Tool calls that a model wrote as text. Its engine turns a call into one Chat can run only when the model was
// offered tools; else the model's own markup arrives as words. split() takes it out of what is shown and says
// which tools it named. Nothing here, or anywhere else, runs a call that was found in text.
//
// Only what has the whole shape of a call is taken out: a known opening, a tool's name and its arguments in that
// form. Neither the words around it nor what was asked decide, but code, quotes, tables and indented blocks are
// left alone. When in doubt the text stays: markup that shows is ugly, an answer that doesn't is worse.
//
// The text is read once, from its start. While it still arrives, reading goes on where all before was settled.

const literal = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const anyOf = (marks) => new RegExp(marks.toSorted((a, b) => b.length - a.length).map(literal).join("|"), "y");
const tags = ["tool_call", "tool_calls", "TOOLCALL", "minimax:tool_call", "function_calls", "｜DSML｜function_calls", "｜DSML｜tool_calls"];
/** How calls start and end, from the chat templates of the models. */
const opens = [
  ...tags.map((tag) => `<${tag}>`), // Qwen, Hermes, GLM, Granite 4, Nemotron, MiniMax, DeepSeek V3.2 and many more
  "<|tool_call>", // Gemma 4
  "<｜tool▁calls▁begin｜>", "<｜tool▁call▁begin｜>", // DeepSeek R1 and V3
  "[TOOL_CALLS]", // Mistral
  "<|python_tag|>", // Llama 3
  "<|tool_call|>", // Granite 3, Phi 4
  "<|tool_call_start|>", // LFM2
  "<|tool_calls_section_begin|>", "<|tool_call_begin|>", // Kimi K2
  "<|START_ACTION|>", // Command R7B
  "<|start|>assistant<|channel|>commentary to=", "<|channel|>commentary to=", // gpt-oss
];
const answers = "<|tool_response>"; // where Gemma 4 goes on with an answer of its own
/** What may follow a call, and goes with it. */
const closes = [
  ...tags.map((tag) => `</${tag}>`), "<tool_call|>", answers, "<tool_response|>", "<｜tool▁calls▁end｜>", "<｜tool▁call▁end｜>", "<|/tool_call|>", "<|tool_call_end|>",
  "<|tool_calls_section_end|>", "<|END_ACTION|>", "<|call|>", "</s>", "<|eom_id|>", "<|eot_id|>", "<|im_end|>", "<｜end▁of▁sentence｜>",
];
const opening = anyOf(opens), closing = anyOf(closes);
/** What a pattern finds at a place, or null. */
const at = (pattern, text, i) => {
  pattern.lastIndex = i;
  return pattern.exec(text);
};
const startsAny = (marks, end) => marks.some((mark) => mark.length > end.length && mark.startsWith(end));

const name = "[A-Za-z_][\\w.:-]{0,127}";
const isName = new RegExp(`^${name}$`);
const plainName = (s) => s.replace(/^functions\.|:\d+$|\.call$/g, "");

// Each reader below looks at one place and answers with one of these.
/** What is there is no call. `until` is how far that was read. */
const no = (until) => ({ no: true, until });
/** The text ends before that is known. `named` tells whether a tool was already named. */
const more = (named, names = []) => ({ more: true, named, names });
/** A call that ends at `end`. */
const call = (end, names) => ({ end, names });

const spaces = /\s*/y, words = /[\w.+-]*\w[\w.+-]*/y;
const skip = (text, i) => i + at(spaces, text, i)[0].length;

/** Where a mark is next. Asked for places further and further on, it reads the text once. */
function finder(text) {
  const known = new Map();
  return (mark, from) => {
    let place = known.get(mark);
    if (place === undefined || (place >= 0 && place < from)) known.set(mark, (place = text.indexOf(mark, from)));
    return place;
  };
}

/**
 * Reads the brackets that open at `i` as models write them between their marks: JSON, but with bare words, other
 * quotes and name=value too, and ending early where the call does. `watch` hears of what is in them and can say
 * that it is no call: open(depth, key, bracket), value(depth, key, text), key(depth, key), close(depth).
 */
function brackets(text, i, find, watch = {}) {
  if (!/[{[(]/.test(text[i] ?? "")) return no(i);
  const stack = [];
  let last = "", said = "", key; // what came last: "" for nothing yet, "v" a value, or a sign
  const tell = (what, ...given) => watch[what]?.(stack.length, ...given) === false;
  for (; i < text.length; i++) {
    const c = text[i], top = stack.at(-1);
    if (c === " " || c === "\n" || c === "\t" || c === "\r") continue;
    if (c === "{" || c === "[" || c === "(") {
      if (last === "v" || (top?.sign === "{" && key === undefined) || tell("open", key, c)) return no(i);
      stack.push({ sign: c, key });
      key = undefined;
      last = "";
    } else if (c === "}" || c === "]" || c === ")") {
      if (!top || "{[(".indexOf(top.sign) !== "}])".indexOf(c) || ":=".includes(last || " ")) return no(i);
      if (c === "}" && last === "v" && key === undefined) return no(i);
      if (tell("close")) return no(i);
      key = stack.pop().key;
      last = "v";
      if (!stack.length) return { end: i + 1 };
    } else if (c === ",") {
      if (last !== "v" || (top.sign === "{" && key === undefined)) return no(i);
      key = undefined;
      last = c;
    } else if (c === ":" || c === "=") {
      if (last !== "v" || key !== undefined || top.sign !== (c === ":" ? "{" : "(") || tell("key", said)) return no(i);
      key = said;
      last = c;
    } else {
      if (c === "<") {
        if (at(closing, text, i)) return { end: i, damaged: true };
        if (startsAny([...closes, '<|"|>'], text.slice(i, i + 80))) return { more: true, key };
      }
      if (last === "v") return no(i);
      if (text.startsWith('<|"|>', i)) {
        const end = find('<|"|>', i + 5);
        if (end < 0) return { more: true, key };
        said = text.slice(i + 5, end);
        i = end + 4;
      } else if (c === '"' || c === "'") {
        const from = ++i;
        for (; text[i] !== c; i++) {
          if (i >= text.length) return { more: true, key, said: text.slice(from) };
          if (text[i] === "\n") return no(i);
          if (text[i] === "\\") i++;
        }
        said = text.slice(from, i);
      } else {
        const word = at(words, text, i)?.[0];
        if (!word) return no(i);
        if (i + word.length === text.length) return { more: true, key };
        said = word;
        i += word.length - 1;
      }
      last = "v";
      if (key !== undefined ? tell("value", key, said) : top.sign === "[" && tell("value", undefined, said)) return no(i);
    }
  }
  return { more: true, key };
}

const nameKeys = ["name", "tool_name"], inputKeys = ["arguments", "parameters"];
const otherKeys = ["type", "id", "index", "tool_call_id", "function"];
/**
 * A call as JSON, or a list of them: {"name": …, "arguments": {…}} and what else engines put there. Anything more,
 * such as a description or a schema, makes it a definition or data.
 */
function fromJson(text, i, find) {
  const names = [], isList = text[i] === "[";
  const level = isList ? 2 : 1;
  let one = {}, inner = 0;
  const isIn = (depth) => depth === level || depth === inner;
  const found = brackets(text, i, find, {
    key(depth, key) {
      if (isIn(depth)) return nameKeys.includes(key) || inputKeys.includes(key) || otherKeys.includes(key);
      return !(depth === one.inputs && one.by === "parameters" && /^(?:properties|\$schema)$/.test(key));
    },
    open(depth, key, sign) {
      if (depth === 0) return true;
      if (depth === level - 1) return sign === "{";
      if (!isIn(depth)) return true;
      if (sign !== "{") return false;
      if (key === "function" && depth === level) return !!(inner = depth + 1);
      if (!inputKeys.includes(key)) return false;
      one.by = key;
      one.inputs = depth + 1;
      return true;
    },
    value(depth, key, said) {
      if (depth < level) return false;
      if (!isIn(depth)) return true;
      if (nameKeys.includes(key) || key === "function") return isName.test((one.name = said));
      if (!inputKeys.includes(key)) return true;
      // An engine's own: the arguments as a string of JSON.
      one.by = key;
      return /^\s*\{/.test(said);
    },
    close(depth) {
      if (depth !== level) return true;
      if (!one.name || !one.by) return false;
      names.push(plainName(one.name));
      one = {};
      inner = 0;
      return true;
    },
  });
  if (found.no) return found;
  if (found.damaged || found.more) {
    if (one.name) names.push(plainName(one.name));
    if (found.damaged) return one.name && one.by ? call(found.end, names) : no(found.end);
    return more(names.length > 0 || (nameKeys.includes(found.key) && !!found.said), names);
  }
  return names.length ? call(found.end, names) : no(found.end);
}

const prefix = "(?:｜DSML｜|[\\w-]{1,20}:)?";
const tagged = new RegExp(`<(${prefix})(?:(function)=(${name})\\s{0,9}(?:>|(?=\\{))|(invoke|function|call)\\s{1,9}name\\s{0,9}=\\s{0,9}"(${name})"[^<>\\n]{0,99}>)`, "y");
const parameter = new RegExp(`<(${prefix}param(?:eter)?)(?:=[^<>\\n]{1,99}|\\s[^<>\\n]{1,199})>`, "y");
/** <function=name><parameter=key>…</parameter></function> and the like. */
function fromTags(text, i, find, marked) {
  const [head, before, a, called, b, quoted] = at(tagged, text, i);
  const names = [called ?? quoted], cut = () => more(marked || count > 0, names), close = `</${before}${a ?? b}>`;
  let count = 0;
  for (i += head.length; ; ) {
    const from = i;
    i = skip(text, i);
    if (i - from > 200) return count ? call(from, names) : no(i);
    if (text.startsWith(close, i)) return count || marked ? call(i + close.length, names) : no(i);
    if (i === text.length) return cut();
    if (text[i] === "{" && !count) {
      const inputs = brackets(text, i, find);
      if (!inputs.end) return inputs.more ? more(true, names) : inputs;
      count++;
      i = inputs.end;
      continue;
    }
    const one = at(parameter, text, i);
    if (one) {
      const inside = i + one[0].length, end = find(`</${one[1]}>`, inside), last = find(close, inside);
      if (end >= 0 && (last < 0 || end < last)) i = end + one[1].length + 3;
      else if (last >= 0) i = last;
      else return more(true, names);
      count++;
      continue;
    }
    if (/^<[^<>\n]{0,250}$/.test(text.slice(i, i + 252))) return cut();
    return count ? call(from, names) : no(i);
  }
}

const keyed = /\s{0,99}<arg_key>[^<\n]{1,99}<\/arg_key>\s{0,9}<arg_value>/y;
/** GLM: name<arg_key>key</arg_key><arg_value>…</arg_value> */
function fromPairs(text, i, find, names) {
  for (let end = -1; ; ) {
    const one = at(keyed, text, i);
    if (!one) {
      const rest = text.slice(i, i + 240).trimStart();
      if (startsAny(["<arg_key>"], rest) || (rest.length < 240 && /^<arg_key>(?!.*<arg_value>)[^\n]{0,99}\s{0,9}[^\n]{0,11}$/.test(rest))) return more(true, names);
      return end < 0 ? no(i) : call(end, names);
    }
    end = find("</arg_value>", i + one[0].length);
    if (end < 0) return more(true, names);
    end = i = end + 12;
  }
}

const invoked = new RegExp(`\\s{0,9}(${name})\\((?=\\s{0,9}(?:\\)|[A-Za-z_]\\w{0,60}\\s{0,9}=[^=]))`, "y");
/** [name(key=value), other()] or name.call(key=value) */
function fromPython(text, i, find) {
  const isList = text[i] === "[", names = [];
  if (isList) i++;
  for (;;) {
    const one = at(invoked, text, i);
    if (!one) return new RegExp(`^\\s{0,9}(?:${name}(?:\\(\\s{0,9}(?:[A-Za-z_]\\w{0,60}\\s{0,9}=?)?)?)?$`).test(text.slice(i, i + 220)) ? more(names.length > 0 || text.slice(i).includes("("), names) : no(i);
    names.push(plainName(one[1]));
    const inputs = brackets(text, i + one[0].length - 1, find);
    if (inputs.more) return more(true, names);
    if (inputs.no || inputs.damaged) return inputs.no ? inputs : call(inputs.end, names);
    if (!isList) return call(inputs.end, names);
    i = skip(text, inputs.end);
    if (i === text.length) return more(true, names);
    if (text[i] === "]") return call(i + 1, names);
    if (text[i] !== ",") return no(i);
    i++;
  }
}

const led = new RegExp(`(?:to=|call:|function<｜tool▁sep｜>)?(${name})`, "y");
const between = /(?:\[CALL_ID\]\w{0,99})?(?:\[ARGS\]|<｜tool▁sep｜>|<\|tool_call_argument_begin\|>|\s{0,9}(?:<\|channel\|>\w{1,20})?\s{0,9}(?:<\|constrain\|>)?\w{0,20}<\|message\|>)?\s{0,99}(?:```(?:json)?\s{0,9})?(?=\{)/y;
/** What may still become a name and what comes between it and its arguments. */
const mayLead = /^(?:[\w.:=[\]<>|｜▁`-]|\s(?=[\s`<{[(]|$))*$/;

/** What comes after an opening. */
function body(text, i, find, mark) {
  const c = text[i];
  if (c === "{" || c === "[") {
    const json = fromJson(text, i, find);
    return json.no && c === "[" ? fromPython(text, i, find) : json;
  }
  if (at(tagged, text, i)) return fromTags(text, i, find, true);
  const rest = text.slice(i, i + 400);
  if (startsAny(opens, rest)) return more(false);
  if (/^<[^<>\n]{0,250}$/.test(rest)) return more(/(?:function=|name=")[A-Za-z_]/.test(rest));
  const lead = at(led, text, i);
  if (lead) {
    const after = i + lead[0].length, names = [plainName(lead[1])];
    const gap = at(between, text, after);
    // A name and a bracket alone are how other languages look too.
    if (gap && (gap[0].trim() || lead[0].startsWith("call:") || (mark === "[TOOL_CALLS]" && !gap[0]))) {
      const inputs = brackets(text, after + gap[0].length, find);
      return inputs.end ? call(inputs.end, names) : inputs.more ? more(true, names) : inputs;
    }
    if (mark && /^\s{0,99}<arg_key>/.test(text.slice(after, after + 108))) return fromPairs(text, after, find, names);
    if (mark === "<|python_tag|>" && text[after] === "(") return fromPython(text, i, find);
  }
  if (rest.length === 400 || !mayLead.test(rest)) return no(i);
  const isNamed = mark.endsWith("to=") || /^(?:to=|call:)|sep｜>|^[\w.:-]+[[<]/.test(rest);
  return more(isNamed && !!lead, isNamed && lead ? [plainName(lead[1])] : []);
}

/** A call at `i`, where a mark may open. `last` is where the last mark before what is no call ends. */
function marked(text, i, find) {
  let mark = "", last = i;
  for (let m; (m = at(opening, text, i)); ) {
    mark = m[0];
    last = i + mark.length;
    i = skip(text, last);
    if (i - last > 200) return no(last);
  }
  if (!mark) {
    if (at(tagged, text, i)?.[3]) return fromTags(text, i, find, false);
    const rest = text.slice(i, i + 200);
    if (startsAny(opens, rest)) return more(false);
    const isHalf = new RegExp(`^<${prefix}function=[\\w.:-]*\\s{0,9}$`).test(rest) || startsAny(["<function="], rest);
    return isHalf ? more(/=\w/.test(rest)) : no(i + 1);
  }
  const found = i === text.length ? more(false) : body(text, i, find, mark);
  return found.end ? found : { ...found, until: last };
}

/** The names of Chat's own tools; a person's own have two underscores. */
const known = /^(?:search_web|read_page|generate_image|generate_video|synthesize_speech|[\w-]+__[\w-]+)$/;
/**
 * The tool that a whole reply asks for as bare JSON, as Llama does, or undefined. JSON is also what people ask
 * for, so nothing else may be in it, and the name must be that of a tool there is.
 */
function fromBare(text) {
  if (!/^\s*\{/.test(text)) return;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  const { name, arguments: given, parameters, ...rest } = value;
  const inputs = given ?? parameters;
  const isSchema = !inputs || typeof inputs !== "object" || Array.isArray(inputs) || inputs.type === "object" || "properties" in inputs || "$schema" in inputs;
  if (typeof name === "string" && known.test(name) && !isSchema && !(given && parameters) && Object.keys(rest).every((key) => key === "type" || key === "id")) return name;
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

const events = /\n|`+|<|\[(?=T|$)/g;
const fences = /[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})/y;
const mayFence = /[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:`+|~+|[-*+]|\d{1,9}[.)]?)?$/y;
const fenceEnds = /[ \t>]*(`{3,}|~{3,})[ \t]*(?=\n|$)/y;
/** What comes before a mark that is quoted, or that is a type's: List<tool_call>. */
const quoting = /["'“”„‘«]$|<(?:pre|code)>\s*$/i, isType = /\w<\w/y;
const blanks = /[ \t]*/y, extras = /[}\])`;,\s]*/y;
const ownAnswer = new RegExp(`response:${name}\\s{0,9}(?=\\{)`, "y"), mayAnswer = /^response:[\w.:-]*\s{0,9}$/;

/** Reads one text, as often as more of it has arrived. */
function reader() {
  let seen = "", finished = false, answer, s;
  const restart = () => {
    s = {
      at: 0, // all before is settled
      from: 0, // what follows the last call starts here
      out: "", gap: "", // what comes before it, and the white space that held at its end
      isStart: true, isShown: false, // of a line; whether the line is a quote, of a table or indented
      fence: "", ticks: 0, // the code that is open
      isAfter: false, isInside: false, // right after a call; within a mark that holds several
      calls: [], raw: [],
    };
  };

  const apart = (gap) => (/\n\s*\n/.test(gap) ? "\n\n" : gap.includes("\n") ? "\n" : gap && " ");
  /** What stands after the last call, up to `end`, as it goes on from the text before that call. */
  function rest(end) {
    const part = seen.slice(s.from, end), said = part.trimStart();
    return said && (s.out && apart(s.gap + part.slice(0, part.length - said.length))) + said;
  }
  function keep(end) {
    const next = rest(end), said = next.trimEnd();
    if (next) s.out += said;
    s.gap = next ? next.slice(said.length) : s.gap + seen.slice(s.from, end);
  }
  function take(start, end, names) {
    keep(start);
    s.raw.push(seen.slice(start, end));
    s.calls.push(...(names.length ? names.map((name) => ({ name, kind: kindOf(name) })) : [{ name: "", kind: "unclear" }]));
    s.at = s.from = end;
    s.isAfter = s.isInside = true;
    s.isStart = false;
  }

  function read(pending) {
    const end = seen.length, find = finder(seen);
    /** What to do with what was found at `i`: true when it was a call, false when not, or how the text is held back. */
    const settle = (i, found) => {
      if (found.end) return take(i, found.end, found.names), true;
      if (found.more && pending) return { hold: i, open: found.named };
      if (found.more && found.named) return take(i, end, found.names), true;
      return false;
    };
    while (s.at < end || s.isAfter) {
      if (s.isAfter) {
        // What may be left of a call: its end, a bracket too many, and an answer the model made up for itself.
        const i = skip(seen, s.at);
        const j = i + at(extras, seen, i)[0].length;
        const close = at(closing, seen, j)?.[0];
        const past = (to) => {
          s.raw[s.raw.length - 1] += seen.slice(s.at, to);
          s.at = s.from = to;
        };
        if (close) {
          past(j + close.length);
          s.isInside = false;
          continue;
        }
        if (s.raw.at(-1).trimEnd().endsWith(answers)) {
          const rest = seen.slice(i, i + 150);
          if (pending && (mayAnswer.test(rest) || startsAny(["response:"], rest))) return { hold: s.at };
          const own = at(ownAnswer, seen, i)?.[0];
          const inputs = own ? brackets(seen, i + own.length, find) : {};
          if (inputs.more && pending) return { hold: s.at };
          if (inputs.end || inputs.more) {
            past(inputs.end ?? end);
            continue;
          }
        }
        const isEnd = startsAny(closes, seen.slice(j, j + 80));
        if (pending && (j === end || isEnd)) return { hold: s.at };
        // It was stopped within its end.
        if (!pending && (j < end ? isEnd : /[}\]`]/.test(seen.slice(i, j)))) {
          past(end);
          continue;
        }
        const next = s.isInside && (seen[i] === "{" || at(tagged, seen, i) || (seen[i] === "<" && !at(opening, seen, i))) && settle(i, body(seen, i, find, ""));
        if (next === true) continue;
        if (next) return next;
        s.isAfter = s.isInside = false;
        s.isStart = seen.slice(s.at, i).includes("\n");
        if (s.isStart) s.at = seen.lastIndexOf("\n", i - 1) + 1;
        continue;
      }
      if (s.isStart) {
        const i = s.at + at(blanks, seen, s.at)[0].length;
        if (i === end) return {};
        if (s.fence) {
          const close = at(fenceEnds, seen, s.at);
          const line = seen.indexOf("\n", i);
          if (line < 0) return {};
          if (close && close[1].startsWith(s.fence)) s.fence = "";
          s.at = line + 1;
          continue;
        }
        if (seen[i] === "\n") {
          s.ticks = 0;
          s.at = i + 1;
          continue;
        }
        if (pending && !s.ticks && at(mayFence, seen, s.at)) return {};
        const fence = !s.ticks && at(fences, seen, s.at);
        if (fence) {
          const line = seen.indexOf("\n", s.at + fence[0].length);
          if (line < 0) return {};
          s.fence = fence[1];
          s.at = line + 1;
          continue;
        }
        s.isShown = i - s.at > 3 || seen.slice(s.at, i).includes("\t") || seen[i] === ">" || seen[i] === "|";
        s.isStart = false;
      }
      events.lastIndex = s.at;
      const event = events.exec(seen);
      if (!event) {
        s.at = end;
        break;
      }
      const i = event.index, what = event[0];
      s.at = i + what.length;
      if (what === "\n") s.isStart = true;
      else if (what[0] === "`") {
        if (s.at === end && pending) {
          s.at = i;
          return {};
        }
        if (!s.ticks) s.ticks = what.length;
        else if (s.ticks === what.length) s.ticks = 0;
      } else if (!s.isShown && !s.ticks) {
        if (i > s.from && (at(isType, seen, i - 1) || quoting.test(seen.slice(Math.max(s.from, i - 12), i)))) continue;
        const found = marked(seen, i, find);
        const next = settle(i, found);
        if (next === true) continue;
        if (next) {
          s.at = i;
          return next;
        }
        s.at = Math.max(s.at, found.until ?? 0);
      }
    }
    return {};
  }

  function parts(text, pending) {
    if (answer && text === seen && finished === !pending) return answer;
    if (!answer || finished || !text.startsWith(seen)) restart();
    seen = text;
    finished = !pending;
    const bare = !pending && fromBare(text);
    if (bare) return (answer = { text: "", calls: [{ name: bare, kind: kindOf(bare) }], raw: [text.trim()], open: false });
    const { hold = text.length, open = false } = read(pending);
    if (!s.calls.length) return (answer = { text: hold < text.length ? text.slice(0, hold) : text, calls: [], raw: [], open });
    const after = rest(hold).trimEnd();
    return (answer = { text: s.out + after, calls: [...s.calls], raw: s.raw.map((r) => r.trim()), open: pending && (open || !after) });
  }
  return (text, pending) => {
    try {
      return parts(text, pending);
    } catch (e) {
      // A fault here must never cost a chat: the reply shows as it is.
      console.warn(e);
      answer = undefined;
      return { text, calls: [], raw: [], open: false };
    }
  };
}

/**
 * A model's text without the calls in it: {text, calls: [{name, kind}], raw, open}. `raw` is what was taken out.
 * While the reply is `pending`, `open` says that a call is being written, and what may be the start of one is
 * held back.
 */
export const split = (text, { pending = false } = {}) => reader()(text, pending);

const readers = new WeakMap(); // by message
/**
 * What a message says without the calls its model wrote as text: {text, reasoning, calls, raw, open}, as split()
 * has them. Calls in its thoughts count only when it says nothing else.
 */
export function partsOf(m) {
  if (m.role !== "assistant") return { text: m.text, reasoning: m.reasoning, calls: [], raw: [], open: false };
  if (!readers.has(m)) readers.set(m, { words: reader(), thoughts: reader() });
  const { words, thoughts } = readers.get(m);
  const said = words(m.text, !!m.pending);
  if (!m.reasoning) return { ...said, reasoning: m.reasoning };
  const { text: reasoning, ...thought } = thoughts(m.reasoning, !!m.pending && !m.text);
  const isAll = !said.text.trim() && !said.calls.length && !said.open && !m.web && !m.artifacts?.length;
  return { ...said, ...(isAll ? thought : {}), reasoning };
}

/** Messages as a model is sent them: a call it wrote as text would teach it to write more. Those that ran stay. */
export const withoutCalls = (messages) => messages.map((m) => {
  const { text } = partsOf(m);
  if (text === m.text) return m;
  const protocol = m.protocol?.flatMap((item) => {
    if (item.role !== "assistant" || typeof item.content !== "string") return [item];
    const content = split(item.content).text;
    return content.trim() || item.tool_calls ? [{ ...item, content: content.trim() ? content : null }] : [];
  });
  return { ...m, text, protocol: protocol?.length ? protocol : undefined };
});
