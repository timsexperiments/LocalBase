// How a chat shows the web: the sheet that turns searching on, and in a reply what was searched for, the
// question "ask me first" asks, the numbers that lead to a source, and the sources. Loaded when needed.
import { keys } from "./chat-store.js";
import { hostOf, maxWords, otherModel, outsideText, sourcesOf, together, unavailable, webFor, whyNot } from "./chat-web.js";

export const make = (tag, className, ...content) => {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...content);
  return node;
};
export const button = (className, text, type = "button") => Object.assign(make("button", className, text), { type });
const linkTo = (url, className, ...content) => Object.assign(make("a", className, ...content), { href: url, target: "_blank", rel: "noopener noreferrer" });

// --- the sheet ------------------------------------------------------------------------

const managesModels = () => "managesModels" in document.querySelector("#composer").dataset;

let sheet;
function buildSheet() {
  sheet = make("dialog", "sheet lg:mb-auto lg:rounded-3xl lg:border-b");
  sheet.setAttribute("aria-labelledby", "web-title");
  sheet.addEventListener("click", (e) => {
    if (e.target === sheet) sheet.close();
  });
  document.body.append(sheet);
}

const modes = [
  ["auto", "Search by itself", "The model searches when it needs to. You see the words it used."],
  ["ask", "Ask me first", "You see the words before they leave, and can change them or say no. It then opens results without asking."],
];

function setDefault(mode) {
  try {
    if (mode) localStorage.setItem(keys().search, mode);
    else localStorage.removeItem(keys().search);
  } catch {
    // Storage is blocked: new chats start with it off.
  }
}

/** Opens the sheet for a chat, or says why it can't search. changed() keeps what was set. */
export function openWeb({ state, chat, model, models, standard, changed }) {
  if (!sheet) buildSheet();
  let mode = chat.search ?? standard ?? "auto";
  const close = button("btn btn-quiet w-full", "Done");
  close.addEventListener("click", () => sheet.close());

  const title = make("div", "px-4 pt-3 pb-2", Object.assign(make("h2", "text-lg font-bold", "Web search"), { id: "web-title" }));
  const show = (...content) => {
    sheet.replaceChildren(title, make("div", "grid gap-3 overflow-y-auto px-4 pb-3", ...content, close));
    sheet.showModal();
  };
  if (state !== "ready") {
    const { text, href, label } = unavailable(state);
    const next = href ? [Object.assign(make("a", "btn btn-primary w-full", label), { href })] : [];
    if (chat.search) {
      // Else every reply would go on saying that it comes without the web.
      const off = button("btn btn-quiet w-full", "Turn off in this chat");
      off.addEventListener("click", () => {
        chat.search = undefined;
        changed();
        sheet.close();
      });
      next.push(off);
    }
    return show(make("p", "wrap-anywhere", text), ...next);
  }

  const toggle = Object.assign(make("input", "switch"), { type: "checkbox", checked: !!chat.search });
  toggle.dataset.webSwitch = "";
  const row = make("label", "setting-row cursor-pointer px-0", make("span", "min-w-0 flex-1 font-semibold", "Search the web in this chat"), toggle);

  const choices = make("fieldset", "grid gap-2", make("legend", "sr-only", "How it searches"));
  for (const [value, name, about] of modes) {
    const radio = Object.assign(make("input", "tick mt-0.5"), { type: "radio", name: "web-mode", value, checked: value === mode });
    radio.addEventListener("change", () => {
      mode = value;
      set();
    });
    choices.append(make("label", "flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-bound p-3 has-[:checked]:border-accent has-[:checked]:bg-accent-soft",
      radio, make("span", "grid min-w-0", make("span", "font-semibold", name), make("span", "text-sm text-muted", about))));
  }

  const always = Object.assign(make("input", "tick"), { type: "checkbox", checked: !!standard });
  const alwaysRow = make("label", "flex min-h-11 cursor-pointer items-center gap-3", always, make("span", "", "Start new chats with this on"));

  const unable = make("p", "notice", `${model?.name ?? "This model"} can’t use tools, so it can’t search. ${otherModel(models, managesModels())}`);
  if (managesModels() && !models.some((m) => m.ready && m.tools !== false)) unable.append(" ", Object.assign(make("a", "text-link", "See models"), { href: "/app/models" }));
  unable.hidden = model?.tools !== false;
  const unknown = make("p", "text-sm text-muted", `It isn’t known yet whether ${model?.name} can use tools, which searching needs. LocalBase finds out when it first runs.`);
  unknown.hidden = !model || model.tools !== undefined;

  const set = () => {
    choices.hidden = alwaysRow.hidden = !toggle.checked;
    chat.search = toggle.checked ? mode : undefined;
    if (toggle.checked) setDefault(always.checked && mode);
    changed();
  };
  toggle.addEventListener("change", set);
  always.addEventListener("change", set);
  choices.hidden = alwaysRow.hidden = !toggle.checked;

  show(row, unable, unknown, choices, alwaysRow,
    make("p", "text-sm text-muted", "Only the search words leave this LocalBase, never the chat. The model writes them, so they can repeat something you said. The search service and each page it reads see this LocalBase’s internet address."));
}

// --- asking first ---------------------------------------------------------------------

const questions = new WeakMap(); // a step's form: the same one however often its reply is drawn, so nothing typed is lost

/**
 * Asks something of a person at a step: build(end) gives the form, and end(answer) settles it. Rejects when
 * the reply is stopped.
 */
export function question(step, signal, build) {
  return new Promise((resolve, reject) => {
    const settle = (how, value) => {
      signal.removeEventListener("abort", stop);
      questions.delete(step);
      // The form goes, so the focus would be nowhere. The message box would open a phone's keyboard.
      if (form.contains(document.activeElement)) document.querySelector("#chat-log").focus({ preventScroll: true });
      how(value);
    };
    const stop = () => settle(reject, signal.reason);
    signal.addEventListener("abort", stop);
    const form = build((answer) => settle(resolve, answer));
    questions.set(step, form);
  });
}

/** Shows the words of a search and resolves to those the person allows, or to null. Rejects when the reply is stopped. */
export function ask(step, signal) {
  return question(step, signal, (end) => {
    const words = Object.assign(make("textarea", "input"), { value: step.text, maxLength: maxWords, required: true, enterKeyHint: "search" });
    words.rows = Math.ceil(step.text.length / 26); // on the narrowest phone too, all of it shows
    words.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      form.requestSubmit();
    });
    const no = button("btn btn-quiet", "Don’t search");
    const form = make("form", "card mb-2 grid gap-2 px-4 py-3",
      make("label", "grid gap-1 font-semibold", "Search the web for this?", words),
      make("p", "text-sm text-muted", "These words go to your search service, and you can change them. The model may then open pages it finds."),
      make("div", "flex flex-wrap gap-2", button("btn btn-primary", "Search", "submit"), no));
    form.dataset.webAsk = "";
    no.addEventListener("click", () => end(null));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const said = words.value.replace(/\s+/g, " ").trim();
      if (said) end(said);
    });
    return form;
  });
}

/** What a reply may use from outside: the web (see webFor), the person's own tools, both or neither. A warning says why not. */
export async function webOrWhy({ ready, models, warn, ...given }) {
  const reply = { ...given, outside: outsideText(given) };
  let web;
  if (reply.chat.search) {
    const why = whyNot(ready, reply.model, models, managesModels());
    if (why) warn(why);
    else web = webFor({ ...reply, ask });
  }
  if (!reply.chat.own) return web;
  const [{ ownFor }, { askOwn }] = await Promise.all([import("./chat-own.js"), import("./chat-own-view.js")]);
  return together(web, await ownFor({ ...reply, warn, ask: askOwn }));
}

// --- in a reply -----------------------------------------------------------------------

const says = {
  search: {
    working: (t) => `Searching for “${t}”…`, asking: (t) => `Wants to search for “${t}”`, done: (t) => `Searched for “${t}”`,
    failed: (t) => `Couldn’t search for “${t}”`, declined: (t) => `Didn’t search for “${t}”`, stopped: (t) => `Stopped searching for “${t}”`,
  },
  tool: {
    working: (t) => `Using ${t}…`, asking: (t) => `Wants to use ${t}`, done: (t) => `Used ${t}`,
    failed: (t) => `${t} failed`, declined: (t) => `Didn’t use ${t}`, stopped: (t) => `Stopped using ${t}`,
  },
  page: { working: (t) => `Reading ${t}…`, done: (t) => `Read ${t}`, failed: (t) => `Couldn’t read ${t}`, stopped: (t) => `Stopped reading ${t}` },
};
/** What a step did, in a line. */
export const stepLine = ({ kind, text, state, note }) => (says[kind][state] ?? says[kind].stopped)(text) + (note ? `: ${note}` : "");

/** Text with what can't be seen spelled out, so nothing in it goes unnoticed: also spaces that look like the usual one. */
export const legible = (text) => text.replace(/[\u007f-\u009f\u2800\ufff9-\ufffb\ufffe\uffff\p{Cs}\p{Default_Ignorable_Code_Point}]|[^\S \n\u3000]/gu,
  (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

const parts = new WeakMap(); // a tool's step, opened or not: the same one however often its reply is drawn
/** What a tool was sent and what it said, behind its line. */
function toolNode(step) {
  const line = stepLine(step);
  const known = parts.get(step);
  if (known?.line === line) return known.node;
  const part = (name, text) => {
    const pre = make("pre", "max-h-60 overflow-auto rounded-lg bg-surface-muted p-3 text-sm whitespace-pre-wrap text-ink wrap-anywhere", text);
    pre.tabIndex = 0;
    pre.setAttribute("role", "group");
    pre.setAttribute("aria-label", name);
    return [make("p", "mt-2 text-sm font-semibold", name), pre];
  };
  const node = make("details", "reasoning", make("summary", "wrap-anywhere", line), ...part("Sent", legible(step.input ?? "")), ...(step.result ? part("Answered", step.result) : []));
  parts.set(step, { line, node });
  return node;
}

function stepsNode(steps) {
  const list = make("ul", "mb-2 grid gap-1 text-sm text-muted");
  list.setAttribute("aria-label", "What was done");
  for (const step of steps) {
    const asked = questions.get(step);
    const item = make("li", "min-w-0 wrap-anywhere", asked ?? (step.kind === "tool" ? toolNode(step) : stepLine(step)));
    if (step.state === "working") {
      item.className = "flex items-center gap-2";
      item.replaceChildren(make("span", "run-dot"), make("span", "min-w-0 wrap-anywhere", stepLine(step)));
    }
    list.append(item);
  }
  return list;
}

const cited = /[[【](\d{1,4}(?:\s*[,、]\s*\d{1,4})*)[^\]】\d]{0,2}[\]】]/g;

/** Makes the numbers in a text into links to their sources. Resolves the ones it knows, and notes them in `used`. */
function linkNumbers(node, sources, used) {
  const parts = [];
  let from = 0;
  for (const m of node.data.matchAll(cited)) {
    const numbers = m[1].split(/\D+/).map(Number);
    if (!numbers.every((n) => sources.has(n))) continue;
    const before = node.data.slice(from, m.index);
    if (before) parts.push(before);
    for (const n of new Set(numbers)) {
      if (parts.at(-1) instanceof Node) parts.push("\u2009"); // or two numbers would touch
      const { url, title } = sources.get(n);
      const link = linkTo(url, "text-sm", `[${n}]`);
      link.setAttribute("aria-label", `Source ${n}: ${title}`);
      link.title = `${title} · ${hostOf(url)}`;
      parts.push(link);
      used.add(n);
    }
    from = m.index + m[0].length;
  }
  if (from) node.replaceWith(...parts, node.data.slice(from));
}

/** An address without the place on its page. */
const pageOf = (href) => href.replace(/#.*/, "");

function sourceNode({ n, title, url }) {
  const { pathname, search } = new URL(url);
  const address = make("span", "block truncate text-sm text-muted", make("span", "text-ink", hostOf(url)), pathname === "/" && !search ? "" : pathname + search);
  address.title = url;
  return make("li", "flex min-w-0 items-baseline gap-2",
    make("span", "text-sm tabular-nums text-muted", String(n)),
    make("span", "min-w-0 flex-1", linkTo(url, "text-link wrap-anywhere", title), address));
}
const sourceList = (sources) => make("ul", "grid gap-2", ...sources.map(sourceNode));

/**
 * Adds to a reply's article what it did on the web, and links its numbers. A chat that has searched may
 * hold a page's instructions, and a link can carry words to whoever wrote them: from there on an address
 * is a link only if a search found it, and leads where the search said, without what the model put after
 * a "#". Any other is shown as text.
 */
export function decorate(article, m, messages) {
  const line = messages.slice(0, messages.indexOf(m) + 1);
  if (!line.some((x) => x.web)) return;
  const body = article.querySelector(".reply");
  const sources = sourcesOf(line);
  if (m.web?.steps.length) body.before(stepsNode(m.web.steps));
  const addresses = new Set([...sources.values()].map(({ url }) => url));
  for (const a of body.querySelectorAll("a")) {
    const page = pageOf(a.href);
    if (addresses.has(page)) {
      a.href = page;
      continue;
    }
    const shown = a.textContent === a.getAttribute("href") ? "" : ` (${a.getAttribute("href")})`;
    a.replaceWith(...a.childNodes, shown);
  }
  const used = new Set(), texts = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) if (!walker.currentNode.parentElement.closest("a, code, pre, .md-code")) texts.push(walker.currentNode);
  for (const text of texts) linkNumbers(text, sources, used);
  if (m.pending) return;
  const first = [...sources.values()].filter((s) => used.has(s.n) || (s.read && m.web?.sources.includes(s))).sort((a, b) => a.n - b.n);
  const rest = (m.web?.sources ?? []).filter((s) => !first.includes(s));
  if (!first.length && !rest.length) return;
  const section = make("section", "mt-3 grid gap-2");
  section.setAttribute("aria-label", "Sources");
  if (first.length) section.append(make("h3", "text-sm font-semibold text-muted", "Sources"), sourceList(first));
  if (rest.length) section.append(make("details", "reasoning", make("summary", "", first.length ? `Also found · ${rest.length}` : `Found · ${rest.length}`), sourceList(rest)));
  (article.querySelector(".message-actions") ?? body).before(section);
}
