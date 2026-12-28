// "Find": one box over every page that opens a chat, a page or a model, and the list of keyboard
// shortcuts. shell.js loads this when either is asked for.
import { loadChats } from "./chat-store.js";

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) if (value !== undefined) node.setAttribute(name, value);
  node.append(...children);
  return node;
};
const mac = /Mac|iPhone|iPad/.test(navigator.platform);

// Made for each opening: a boosted link replaces the page's body, and a dialog in it.
function show(dialog) {
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog || e.target.closest("[data-close]")) dialog.close();
  });
  dialog.showModal();
}

// --- what can be found ----------------------------------------------------------------

const studio = { Image: "image", Video: "video", Speech: "speech", Transcribe: "transcribe", Decisions: "decisions", Search: "search" };

/** The pages of the sidebar, which already leaves out what this person may not open, and Studio's tools. */
const pages = () => [
  ...[...document.querySelectorAll(".sidebar a.nav-item")].map((a) => ({ label: a.textContent.trim(), href: a.getAttribute("href") })),
  ...Object.entries(studio).map(([label, path]) => ({ label: `Studio: ${label}`, href: `/app/studio/${path}` })),
];

async function chats() {
  return (await loadChats()).chats.map((c) => ({ label: c.title, words: c.messages.map((m) => m.text).join("\n"), chat: c.id }));
}

async function models() {
  const answer = await fetch("/app/api/_localbase/models", { headers: { "x-localbase-ui": "1" }, cache: "no-store", redirect: "manual" });
  if (!answer.ok) return [];
  return (await answer.json()).data.filter((m) => m.device?.installed)
    .map((m) => ({ label: m.catalog.displayName ?? m.catalog.name ?? m.id, words: m.id, href: `/app/models/m/${encodeURIComponent(m.id)}` }));
}

/** The items that hold every word typed: a name that starts with it first, then in a name, then in a text. */
export function matching(items, query, limit) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const rank = ({ label, words: more = "" }) => {
    const name = label.toLowerCase();
    if (words.every((w) => name.includes(w))) return name.startsWith(words[0] ?? "") ? 0 : 1;
    const text = `${name}\n${more.toLowerCase()}`;
    return words.every((w) => text.includes(w)) ? 2 : 3;
  };
  return items.map((item) => [rank(item), item]).filter(([r]) => r < 3).sort(([a], [b]) => a - b).slice(0, limit).map(([, item]) => item);
}

function go(item) {
  if (item.run) return item.run();
  if (!item.chat) return location.assign(item.href);
  // Chat opens it in place, and replies that are arriving go on.
  if (document.dispatchEvent(new CustomEvent("localbase:open-chat", { detail: item.chat, cancelable: true })))
    location.assign(`/app/chat?conversation=${encodeURIComponent(item.chat)}`);
}

// --- the box ----------------------------------------------------------------------------

export function openFinder() {
  const input = el("input", {
    type: "text", class: "finder-input", role: "combobox", "aria-expanded": "true", "aria-controls": "finder-list", "aria-autocomplete": "list",
    "aria-label": "Find a chat, page or model", placeholder: "Find a chat, page or model", autocomplete: "off", spellcheck: "false",
  });
  const list = el("div", { id: "finder-list", role: "listbox", "aria-label": "Results", class: "finder-list" });
  const status = el("p", { role: "status", class: "finder-none" });
  const close = el("button", { type: "button", class: "btn btn-quiet", "data-close": "" }, "Close");
  const dialog = el("dialog", { class: "finder", "aria-label": "Find" }, el("div", { class: "finder-top" }, input, close), list, status);
  const found = {
    Actions: [{ label: "New chat", chat: "new" }, { label: "Keyboard shortcuts", run: openShortcuts }],
    Chats: [], Pages: pages(), Models: [],
  };
  let options = []; // [{node, item}] in the order shown
  let at = 0;

  const choose = (item) => {
    dialog.close();
    go(item);
  };
  const point = (index) => {
    at = index;
    options.forEach(({ node }, i) => node.setAttribute("aria-selected", String(i === at)));
    const current = options[at]?.node;
    if (current) input.setAttribute("aria-activedescendant", current.id);
    else input.removeAttribute("aria-activedescendant");
    current?.scrollIntoView({ block: "nearest" });
  };
  const draw = () => {
    const query = input.value.trim();
    options = [];
    const groups = ["Chats", "Actions", "Pages", "Models"].flatMap((name) => {
      // With nothing typed: where people go most, not everything there is.
      const items = !query && name === "Models" ? [] : matching(found[name], query, query ? 8 : 5);
      if (!items.length) return [];
      const heading = el("div", { class: "finder-group", id: `finder-${name}` }, name);
      const rows = items.map((item) => {
        const node = el("div", { role: "option", id: `finder-option-${options.length}`, class: "finder-option" }, item.label);
        node.addEventListener("click", () => choose(item));
        options.push({ node, item });
        return node;
      });
      return [el("div", { role: "group", "aria-labelledby": heading.id }, heading, ...rows)];
    });
    list.replaceChildren(...groups);
    status.textContent = options.length ? "" : "Nothing matches.";
    point(0);
  };

  input.addEventListener("input", draw);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && options.length) {
      e.preventDefault();
      point((at + step + options.length) % options.length);
    } else if (e.key === "Enter" && options[at]) {
      e.preventDefault();
      choose(options[at].item);
    }
  });
  draw();
  show(dialog);
  for (const [name, load] of [["Chats", chats], ["Models", models]])
    load().then((items) => {
      found[name] = items;
      if (dialog.open) draw();
    }, () => {}); // the rest can still be found
}

// --- shortcuts --------------------------------------------------------------------------

/** Single-key shortcuts can clash with speech input, so "?" can be turned off. */
const helpKey = "localbase.keys.help";
const helpOn = () => {
  try {
    return localStorage.getItem(helpKey) !== "off";
  } catch {
    return true; // storage blocked: nobody can have turned it off
  }
};

/** What "?" does. */
export function askShortcuts() {
  if (helpOn() && !document.querySelector("dialog[open]")) openShortcuts();
}

export function openShortcuts() {
  const shortcuts = [
    [[mac ? "⌘" : "Ctrl", "K"], "Find a chat, page or model"],
    [["?"], "Show this list"],
    [["Enter"], "Send your message"],
    [["Shift", "Enter"], "Start a new line in it"],
    [["↑"], "Edit your last message, when the box is empty"],
    [["Esc"], "Stop the reply"],
  ];
  const box = el("input", { type: "checkbox", class: "tick" });
  box.checked = helpOn();
  box.addEventListener("change", () => {
    try {
      if (box.checked) localStorage.removeItem(helpKey);
      else localStorage.setItem(helpKey, "off");
    } catch {
      box.checked = true; // storage blocked: it can't be kept
    }
  });
  show(el("dialog", { class: "sheet lg:mb-auto lg:rounded-3xl lg:border-b", "aria-labelledby": "shortcuts-title" },
    el("div", { class: "flex items-center justify-between gap-3 px-4 pt-3 pb-2" },
      el("h2", { id: "shortcuts-title", class: "text-lg font-bold" }, "Keyboard shortcuts"),
      el("button", { type: "button", class: "btn btn-quiet", "data-close": "" }, "Close")),
    el("dl", { class: "shortcuts" }, ...shortcuts.map(([keys, what]) =>
      el("div", {}, el("dt", {}, ...keys.flatMap((k, i) => [i ? " + " : "", el("kbd", {}, k)])), el("dd", {}, what)))),
    el("label", { class: "flex min-h-11 items-center gap-3 px-4" }, box, "Open this list with ?")));
}
