// What a person sees of their own tools in Chat: the sheet that chooses which a chat may use, and the
// question before one runs. Loaded when needed.
import { contextWindow } from "./chat-context.js";
import { chosenOf, fit, forgetGone, keyOf, leftOut } from "./chat-own.js";
import { button, make, question } from "./chat-web-view.js";
import { api } from "./tools.js";

const note = (text) => make("p", "text-sm text-muted", text);
/** A tool's title, which its server chose, with its real name beside it when that differs. */
const named = ({ title, name }, say = (t) => t) =>
  title && title !== name ? [say(title), " ", make("code", "text-sm font-normal text-muted", name)] : [say(name)];
const link = (className, text) => Object.assign(make("a", className, text), { href: "/app/tools" });

let sheet, opened;
function buildSheet() {
  sheet = make("dialog", "sheet lg:mb-auto lg:rounded-3xl lg:border-b");
  sheet.setAttribute("aria-labelledby", "own-title");
  sheet.addEventListener("click", (e) => {
    if (e.target === sheet) sheet.close();
  });
  document.body.append(sheet);
}

/** What a server says a tool does, which is its word only. */
const marks = {
  changes: "Its server says it changes things, so it asks every time.",
  reads: "Its server says it only reads.",
  unknown: "Its server doesn’t say whether it changes things.",
};

function show(...content) {
  const close = button("btn btn-quiet w-full", "Done");
  close.addEventListener("click", () => sheet.close());
  sheet.replaceChildren(
    make("div", "px-4 pt-3 pb-2", Object.assign(make("h2", "text-lg font-bold", "Your tools"), { id: "own-title" })),
    make("div", "grid gap-3 overflow-y-auto px-4 pb-3", ...content, close));
}

/** One server's tools, each with a tick, and a switch for all of them. */
function group(server, chosen, set) {
  const tools = server.tools.filter((t) => t.on);
  const has = (t) => chosen.has(keyOf(server, t));
  const all = Object.assign(make("input", "switch"), { type: "checkbox" });
  const ticks = tools.map((t) => {
    const tick = Object.assign(make("input", "tick mt-0.5"), { type: "checkbox", checked: has(t) });
    tick.addEventListener("change", () => set([t], tick.checked));
    return tick;
  });
  const update = () => {
    const on = tools.filter(has).length;
    all.checked = on > 0;
    count.textContent = on ? `${on} of ${tools.length} on` : tools.length === 1 ? "1 tool" : `${tools.length} tools`;
    list.hidden = !on;
    tools.forEach((t, i) => (ticks[i].checked = has(t)));
  };
  all.addEventListener("change", () => set(tools, all.checked));
  const count = make("span", "block text-sm font-normal text-muted");
  const list = make("fieldset", "grid gap-1 pb-2", make("legend", "sr-only", `Tools of ${server.name}`), ...tools.map((t, i) =>
    make("label", "flex min-h-11 cursor-pointer items-start gap-3 rounded-xl px-1 py-1.5", ticks[i],
      make("span", "min-w-0 flex-1", make("span", "block font-medium wrap-anywhere", ...named(t)),
        make("span", "line-clamp-2 text-sm text-muted wrap-anywhere", t.description || "It has no description.")))));
  const node = make("section", "border-b border-line",
    make("label", "setting-row cursor-pointer px-0", make("span", "min-w-0 flex-1 font-semibold wrap-anywhere", server.name, count), all),
    ...(tools.length ? [list] : [note("Every tool of this server is off.")]));
  all.disabled = !tools.length;
  return { node, update };
}

/** Opens the sheet for a chat. changed() keeps what was set. */
export async function openOwn({ chat, model, storage, changed }) {
  if (!sheet) buildSheet();
  const mine = (opened = {});
  show(note("Getting your tools…"));
  sheet.showModal();
  let servers;
  try {
    ({ servers } = await (await api("/_localbase/tools")).json());
  } catch (error) {
    if (mine === opened) show(Object.assign(make("p", "notice notice-error", error.message), { role: "alert" }), link("btn btn-quiet w-full", "Manage tools"));
    return;
  }
  if (mine !== opened) return;
  if (forgetGone(chat, servers)) changed();
  if (!servers.length)
    return show(note("A tool lets a model do more than write: look something up, or act in another app. You have none yet."), link("btn btn-primary w-full", "Add your first tool server"));
  const chosen = new Set(chat.own);
  const room = make("p", "text-sm text-muted");
  room.setAttribute("role", "status");
  const update = () => {
    for (const g of groups) g.update();
    const picked = chosenOf(servers, [...chosen]);
    const fits = model && fit(picked, contextWindow(storage, model));
    room.className = fits?.left ? "notice" : "text-sm text-muted";
    room.textContent = fits?.left ? leftOut(fits, model) : "";
    room.hidden = !fits?.left;
  };
  const groups = servers.map((server) => group(server, chosen, (tools, on) => {
    for (const t of tools) chosen[on ? "add" : "delete"](keyOf(server, t));
    chat.own = chosen.size ? [...chosen] : undefined;
    changed();
    update();
  }));
  const unable = make("p", "notice", `${model?.name ?? "This model"} can’t use tools. Choose a model that “Uses tools”.`);
  unable.hidden = !model || model.tools;
  show(unable, make("div", "", ...groups.map((g) => g.node)), room,
    note("The model asks you before it uses a tool, unless you always allow it. What it sends goes to that tool’s server, and can repeat something you said here."),
    link("btn btn-quiet w-full", "Manage tools"));
  update();
}

/** Text with what can't be seen spelled out, so nothing in it goes unnoticed: also spaces that look like the usual one. */
export const legible = (text) => text.replace(/[\u007f-\u009f\u2800\ufff9-\ufffb\ufffe\uffff\p{Cs}\p{Default_Ignorable_Code_Point}]|[^\S \n\u3000]/gu,
  (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

/** Shows what a tool would be sent. Resolves to "once", "always" or null; rejects when the reply is stopped. */
export function askOwn(step, tool, server, signal) {
  return question(step, signal, (end) => {
    const input = make("pre", "max-h-60 overflow-auto rounded-lg bg-surface-muted p-3 text-sm whitespace-pre-wrap wrap-anywhere", legible(step.input));
    input.tabIndex = 0;
    input.setAttribute("role", "group");
    input.setAttribute("aria-label", "What it is sent");
    const no = button("btn btn-quiet", "Don’t allow"), always = button("btn btn-quiet", "Always allow this tool");
    no.addEventListener("click", () => end(null));
    always.addEventListener("click", () => end("always"));
    const about = make("details", "reasoning", make("summary", "", "What its server says it does"),
      make("p", "text-sm whitespace-pre-wrap text-muted wrap-anywhere", tool.description || "It has no description."));
    about.open = tool.state === "changed";
    const form = make("form", "card mb-2 grid gap-2 px-4 py-3",
      make("p", "font-semibold wrap-anywhere", ...named(tool, (t) => `Use “${t}” from ${server.name}?`)),
      ...(tool.state === "changed" ? [make("p", "notice", "Its description or inputs have changed since you last allowed it. Read them again.")] : []),
      input, about, note(marks[tool.marked]),
      make("div", "flex flex-wrap gap-2", button("btn btn-primary", "Allow once", "submit"), ...(tool.always_asks ? [] : [always]), no));
    form.dataset.ownAsk = "";
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      end("once");
    });
    return form;
  });
}
