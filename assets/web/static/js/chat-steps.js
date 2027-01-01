// What a reply did besides writing: one row for each search, page, tool, picture, clip or note, and one line
// for several. Whatever a chat shows of its tools is made of these. patch() draws a changed reply over the one
// on the page, so what is open, focused, selected or playing stays so. Loaded when needed.

export const make = (tag, className, ...content) => {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...content);
  return node;
};
export const button = (className, text, type = "button") => Object.assign(make("button", className, text), { type });
/** Names a node, so that patch() changes it in place. */
export const keyed = (key, node) => {
  node.dataset.key = key;
  return node;
};

// --- in words -------------------------------------------------------------------------

const made = (doing, done, thing) => ({ working: () => `${doing}…`, done: () => done, failed: () => `Couldn’t make ${thing}`, stopped: () => `Stopped making ${thing}` });
const says = {
  search: {
    working: (t) => `Searching the web for “${t}”…`, asking: () => "Wants to search the web", done: (t) => `Searched the web for “${t}”`,
    failed: (t) => `Couldn’t search the web for “${t}”`, declined: (t) => `Didn’t search the web for “${t}”`, stopped: (t) => `Stopped searching the web for “${t}”`,
  },
  research: { asking: () => "Researching this on the web" },
  page: { working: (t) => `Reading ${t}…`, done: (t) => `Read ${t}`, failed: (t) => `Couldn’t read ${t}`, stopped: (t) => `Stopped reading ${t}` },
  tool: {
    working: (t) => `Using ${t}…`, asking: (t) => `Wants to use ${t}`, done: (t) => `Used ${t}`,
    failed: (t) => `${t} failed`, declined: (t) => `Didn’t use ${t}`, stopped: (t) => `Stopped using ${t}`,
  },
  image: made("Making a picture", "Made a picture", "the picture"),
  speech: made("Making speech", "Made speech", "the speech"),
  video: made("Making a video", "Made a video", "the video"),
};
/** What a step did, in a line. */
export const stepLine = ({ kind, text, state, note }) => (says[kind][state] ?? says[kind].stopped)(text) + (note ? `: ${note}` : "");

const times = (n) => (n === 1 ? "once" : `${n} times`);
/** What several steps did, in a line. */
export function groupLine(steps) {
  const of = (kind, state = "done") => steps.filter((s) => (!kind || s.kind === kind) && s.state === state);
  const searches = of("search").length, pages = of("page").length, tools = of("tool");
  const names = new Set(tools.map((s) => s.text));
  const failed = of(undefined, "failed").length;
  const parts = [
    failed && `${failed} failed`, // first, as a narrow screen cuts the line off
    searches && (searches === 1 ? "searched the web" : `searched ${times(searches)}`),
    pages && `read ${pages} ${pages === 1 ? "page" : "pages"}`,
    tools.length && (names.size === 1 ? `used ${tools[0].text}${tools.length > 1 ? ` ${times(tools.length)}` : ""}` : `used ${names.size} tools`),
    ...["declined", "stopped"].map((state) => {
      const n = of(undefined, state).length;
      return n && `${n} ${state === "declined" ? "not allowed" : state}`;
    }),
  ].filter(Boolean).join(", ");
  return parts[0].toUpperCase() + parts.slice(1);
}

/** Text with what can't be seen spelled out, so nothing in it goes unnoticed: also spaces that look like the usual one. */
export const legible = (text) => text.replace(/[\u007f-\u009f\u2800\ufff9-\ufffb\ufffe\uffff\p{Cs}\p{Default_Ignorable_Code_Point}]|[^\S \n\u3000]/gu,
  (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

// --- rows -----------------------------------------------------------------------------

const icons = {
  search: "M10.5 5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11ZM14.5 14.5 19 19",
  page: "M7 4.500h7l3.5 3.500v11.500H7zM10 11.500h4.500M10 15h4.5",
  tool: "M14.5 5.200a4 4 0 0 0-4.9 5.200L5 15a2.1 2.1 0 0 0 3 3l4.6-4.600a4 4 0 0 0 5.2-4.900l-2.5 2.5-2.3-.7-.7-2.300Z",
  image: "M5 5.500h14v13H5zM5.5 16l4-4 3.5 3.5 2.5-2.5 3.5 3.500M14.5 9.500h.01",
  speech: "M5 10v4M8.5 7.500v9M12 5v14M15.5 8.500v7M19 10.500v3",
  video: "M4.5 7h10.500v10H4.500zM15 11l4.5-2.500v7L15 13",
  note: "M12 4.500a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15ZM12 8.500v4.500M12 15.500h.01",
};
function iconOf(kind, state) {
  if (state === "working") return make("span", "step-icon", make("span", "run-dot"));
  const icon = make("span", state === "failed" ? "step-icon text-danger" : "step-icon");
  icon.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" class="size-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[state === "failed" ? "note" : kind] ?? icons.search}"/></svg>`;
  return icon;
}

const began = new Map(); // when each step that is at work was first seen so
function lasting(id, state) {
  if (state !== "working") return void began.delete(id);
  if (!began.has(id)) began.set(id, Date.now());
  const seconds = Math.floor((Date.now() - began.get(id)) / 1000);
  return seconds >= 3 ? `${seconds} s` : undefined;
}

function head(tag, { id, kind, state, line }) {
  const node = keyed("line", make(tag, "step", iconOf(kind, state), make("span", "step-line", line)));
  node.dataset.state = state;
  const time = lasting(id, state);
  if (time) {
    const clock = make("span", "tabular-nums", time);
    clock.ariaHidden = "true";
    node.append(clock);
  }
  return node;
}

/**
 * A row: an icon by its `kind`, a `line`, and behind it what there is `more`. While it is "working" it shows
 * for how long. `id` is the same each time it is drawn.
 */
export function rowNode({ more = [], ...row }) {
  return more.length ? keyed("row", make("details", "step-more", head("summary", row), make("div", "grid gap-2 pt-1 pb-2 pl-7", ...more))) : head("div", row);
}

/** Text a model or a server wrote, under its name. */
export function blockOf(name, text) {
  const pre = make("pre", "max-h-60 overflow-auto rounded-lg bg-surface-muted p-3 text-sm whitespace-pre-wrap text-ink wrap-anywhere", text);
  pre.tabIndex = 0;
  pre.setAttribute("role", "group");
  pre.setAttribute("aria-label", name);
  return make("div", "grid min-w-0 gap-1", make("p", "font-semibold", name), pre);
}

const isBusy = ({ state }) => state === "working" || state === "asking";
/** The steps of a reply, as one row or one line that opens to them. more(step) is what a step's own row opens to. */
export function stepsNode(steps, more) {
  const rowOf = (step) => ({ id: step, kind: step.kind, state: step.state, line: stepLine(step) });
  const list = keyed("list", make("ul", "", ...steps.map((step, i) => keyed(`step-${i}`, make("li", "min-w-0", rowNode({ ...rowOf(step), more: more(step) }))))));
  list.setAttribute("aria-label", "What was done");
  const box = keyed("steps", make("div", "steps mb-2"));
  if (steps.length === 1) box.append(list);
  else {
    const now = steps.findLast(isBusy);
    const all = now ? rowOf(now) : { id: steps, kind: steps[0].kind, state: steps.some((s) => s.state === "failed") ? "failed" : "done", line: groupLine(steps) };
    box.append(keyed("group", make("details", "step-more", head("summary", all), make("div", "pl-7", list))));
  }
  box.append(...steps.flatMap((step) => questions.get(step) ?? []));
  return box;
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
      if (form.contains(document.activeElement)) focusLog();
      how(value);
    };
    const stop = () => settle(reject, signal.reason);
    signal.addEventListener("abort", stop);
    const form = build((answer) => settle(resolve, answer));
    questions.set(step, form);
  });
}
/** For when what had the focus goes. The message box would open a phone's keyboard. */
export const focusLog = () => document.querySelector("#chat-log").focus({ preventScroll: true });

// --- drawing over ---------------------------------------------------------------------

const keyOf = (node) => node.dataset?.key ?? node.dataset?.id;
// What a message offers acts on the chat as it was when it was drawn, so it is always the new one.
const isSame = (a, b) => (keyOf(a) || keyOf(b) ? keyOf(a) === keyOf(b) && a.nodeName === b.nodeName : !a.matches?.(".message-actions") && a.isEqualNode(b));

function morph(old, next) {
  for (const { name } of [...old.attributes]) if (!next.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of next.attributes) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  let at = old.firstChild;
  const drop = (until) => {
    while (at !== until) {
      const gone = at;
      at = at.nextSibling;
      if (!gone.dataset?.kept) gone.remove();
    }
  };
  for (const node of [...next.childNodes]) {
    let found = at;
    while (found && !isSame(found, node)) found = found.nextSibling;
    if (found) {
      drop(found);
      at = found.nextSibling;
      if (keyOf(found)) morph(found, node);
    } else old.insertBefore(node, at);
  }
  drop(null);
}

/** Where a node is among those with a key, as a selector. */
function pathOf(node, root) {
  const path = [];
  for (let at = node; at && at !== root; at = at.parentElement) if (keyOf(at) && !["list", "group"].includes(keyOf(at))) path.unshift(`[data-${at.dataset.key ? "key" : "id"}="${CSS.escape(keyOf(at))}"]`);
  return path.join(" ");
}

/** Makes `old`, on the page, into `next`, keeping every node that is still as it was. */
export function patch(old, next) {
  for (const open of old.querySelectorAll("details[data-key][open]")) {
    const path = pathOf(open, old);
    const now = open.dataset.key === "group" ? next.querySelector(`${path} [data-key=group]`) : path && next.querySelector(path);
    if (!now) continue;
    now.open = true;
    // One step has become several: they open too, so what is being read stays.
    const group = now.parentElement.closest("details");
    if (group && !open.parentElement.closest("details")) group.open = true;
  }
  morph(old, next);
}
