// Chat page. Replies stream from /app/api/v1/chat/completions as the signed-in person.
// Conversations live in this browser only (chat-store.js). Pure logic is in chat-core.js and
// markdown.js.
import {
  addMessage, branchAt, chatContext, dropMessage, goneFiles, groupChats, interruptReply,
  phaseLabel, showVersion, steerAbortReason, titleFrom, touch, versionsOf, visibleMessages,
} from "./chat-core.js";
import * as store from "./chat-store.js";
import { attachmentAccept } from "./attachments.js";
import { showMarkdown } from "./markdown.js";
import { SessionRequiredError, api, jsonRequest, modelGenerationSettings } from "./tools.js";
import * as runs from "./runs.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const models = JSON.parse($("#chat-models").textContent || "[]");
const ready = models.filter((m) => m.ready);
const log = $("#chat-log");
const list = $("[data-messages]");
const empty = $("[data-empty]");
const input = $("#chat-input");
const form = $("#composer");
const sendButton = $("[data-send]");
const stopButton = $("[data-stop]");
const jump = $("[data-jump]");
const status = $("#chat-status");
const errorBox = $("[data-error-box]");
// What the strip should say about the last request; shell.js keeps it through refreshes.
const strip = { refused: (word, model) => document.dispatchEvent(new CustomEvent("localbase:refused", { detail: word && { word, model } })) };
const drawer = $("#chat-drawer");
const picker = $("#model-picker");
const attachButton = $("[data-attach]");
const attachInput = $("[data-attach-input]");
const draftList = $("[data-attachments]");
const canChat = !input.disabled;

const uuid = () => crypto.randomUUID();
// The effective default chat model ({modelId, reason}); each new
// conversation asks the server again.
let defaultChoice = JSON.parse($("#chat-default")?.textContent || "null");
const defaultModelId = () => {
  const d = defaultChoice?.modelId;
  if (d && ready.some((m) => m.id === d)) return d;
  return (ready.find((m) => m.default) ?? ready[0])?.id ?? "";
};
async function refreshDefault() {
  try {
    const r = await fetch("/app/chat/default", { headers: { "X-Localbase-Ui": "1" }, cache: "no-store" });
    if (r.ok) defaultChoice = await r.json();
  } catch {
    // Keep the last known default.
  }
}
// Conversations whose model the person chose in the picker (not saved).
const picked = new Set();
const webButton = $("[data-web-search]");
const ownButton = $("[data-own-tools]");
const webState = form.dataset.web;
const webReady = webState === "ready";
let webView; // chat-web-view.js, once a chat has something from the web
const loadWebView = async () => (webView ??= await import("./chat-web-view.js"));
// chat-reply.js, with a first message, or once one may hold a call its model wrote as text.
let extra, coming;
const loadExtra = () => (coming ??= import("./chat-reply.js").then((module) => void (extra = module), (e) => {
  coming = undefined;
  throw e;
}));
const marks = /<[|｜]|<[^\s<>]*(?:tool|func)|\[TOOL|^\s*\{/i;
/** What a message says, without such calls: {text, reasoning, open}. */
function partsOf(m) {
  if (m.role === "user" || !(m.pending || m.cut || m.interrupted || marks.test(m.text) || marks.test(m.reasoning))) return m;
  if (extra) return extra.partsOf(m);
  if (failed && Date.now() - failed < 3000) return m;
  late ??= loadExtra().then(() => 0, () => Date.now()).then((when) => {
    failed = when;
    late = undefined;
    render(follow);
  });
  return failed ? m : { text: "" };
}
let late, failed; // when it last didn't load: until it does, a message shows as it is
const fresh = (id = uuid()) => ({ id, title: "New chat", model: defaultModelId(), updated: Date.now(), search: webReady ? store.defaultSearch() : undefined, all: [], messages: [] });

// --- state ----------------------------------------------------------------------

let conversations = [];
let persistent = false; // whether chats are saved on this device
let historyError = "";
let taken = new Set(); // ids of chats that were removed or can't be read: a new chat needs one of its own
const session = (() => {
  try {
    sessionStorage.getItem("");
    return sessionStorage;
  } catch {
    return null;
  }
})();
const loaded = await store.loadChats();
({ chats: conversations, saving: persistent, taken } = loaded);
if (loaded.error || loaded.unread) historyError = (await import("./chat-saving.js")).whyNotAll(loaded);
let active;
// The work of each chat this page follows, by the chat's id: {controller, answer} while a reply
// arrives, {controller, compactingSince} while "Compact" runs. It goes on when another chat is open.
const live = new Map();
const liveHere = () => live.get(active.id);
// A research takes long: only Stop ends it, not Esc or another message.
const researching = () => liveHere()?.answer?.research !== undefined;
// Each reply holds a connection, and a browser allows few to one address.
const maxLive = 3;
const waiting = new Set(); // chats with a reply this page isn't following yet, or another tab is
const problems = new Map(); // what went wrong in a chat that wasn't open, to show when it is
// Files attached to the draft; a read in progress (its AbortController) is dropped when
// the conversation or model changes under it.
let draft = [];
let reading = null;
let follow = true;
// Learned runtime context sizes; memory only when storage is blocked.
const storage = (() => {
  try {
    localStorage.getItem("");
    return localStorage;
  } catch {
    const items = new Map();
    return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, String(v)) };
  }
})();
const instructionsOf = (c) => c.instructions ?? store.defaultInstructions();
// The gateway's model metadata (for tools), loaded after the page.
let catalog = [];
const permissions = JSON.parse($("#chat-permissions").textContent || "[]");
const mediaUrls = [];

const uuidShape = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function select(id) {
  if (active && id !== active.id) {
    dismissErrors();
    dropRead();
    cancelDictation();
    if (editing) endEdit();
    draft = [];
    if (!liveHere()) store.unloadFiles(active);
  }
  active = conversations.find((c) => c.id === id);
  // An empty chat isn't kept once it is left.
  conversations = conversations.filter((c) => (c.messages.length && !c.removed) || c === active);
  if (!active) {
    // The same id after a reload, so the unsent message is still this chat's. Not one that another chat
    // has or had, nor when that can't be known.
    active = fresh(uuidShape.test(id) && !taken.has(id) && !loaded.error ? id : undefined);
    conversations.unshift(active);
  }
  openFiles(active);
  const url = new URL(location.href);
  url.searchParams.set("conversation", active.id);
  url.searchParams.delete("model");
  history.replaceState(null, "", url);
  // The shell's "Generating…" pill hides for runs shown on this page.
  document.body.dataset.runPage = `/app/chat?conversation=${active.id}`;
  runs.notify();
  setBusy();
  problems.get(active.id)?.();
  problems.delete(active.id);
}

/** Opens a chat of the list. A reply that is arriving in the one that was open goes on. */
function open(id) {
  select(id);
  follow = true;
  render();
  if (drawer.open) drawer.close();
  // On touch screens, opening the keyboard would hide the conversation.
  if (preciseKeyboard.matches) input.focus();
  collect();
}

/** Shows what went wrong in a chat: now if it is open, else when it is opened. */
function fail(conversation, show) {
  if (conversation === active) show();
  else problems.set(conversation.id, show);
}

// The files of the open chat are read when it opens. Sending waits for them.
let filesReady = Promise.resolve();
function openFiles(c) {
  filesReady = store.loadFiles(c).catch(() => {}).then(() => {
    if (c === active && c.all.some((m) => m.attachments?.length)) render();
  });
}

const used = (c) => {
  c.updated = Date.now();
  conversations.sort((a, b) => b.updated - a.updated);
};

const saidWhy = new WeakMap(); // the last problem with keeping each chat: the same one isn't said twice
// Keeps a changed chat, with the parts of it that changed: on this device when saving is on, else in
// this tab, so that leaving Chat and coming back, or a phone reloading the tab, loses nothing.
async function save(c, ...changed) {
  if (changed.length) touch(c, ...changed);
  if (!c.messages.length) return;
  let problem;
  try {
    const kept = await store.saveChat(c);
    // Said again at each message, unless it has been restored since.
    c.removed = kept.gone;
    if (kept.gone) fail(c, () => showError("This chat was removed in another tab, so it isn’t kept any more. It goes when you leave it."));
    else if (kept.error) problem = `could not be saved on this device (${kept.error.message}). It is kept until this tab closes${kept.files ? "" : ", but its files go when you leave this page"}.`;
    else if (kept.on && !kept.files) problem = "is saved, but there was no room for its files. They go when you leave this page.";
    if (kept.changed) show(c);
    if (!kept.gone && !kept.error && kept.on !== persistent) await sync();
  } catch (e) {
    problem = `could not be kept (${e.message}). New messages in it go when you leave this page.`;
  }
  // At once, also over another chat: later may be too late.
  if (problem && problem !== saidWhy.get(c)) showError(`${c === active ? "This chat" : `“${c.title}”`} ${problem}`);
  saidWhy.set(c, problem);
  return !problem;
}

/** Draws a chat that another tab added to. */
function show(c) {
  if (c !== active) return renderConversations();
  openFiles(c);
  render(follow);
}

/** Brings this page up to date with what is kept: one chat, or all, with whether chats are kept here. */
async function sync(id) {
  // Saving may have been turned on elsewhere. This page's own chats go first: they still hold their files.
  if (!id && !persistent) for (const c of conversations) if (c.messages.length) await store.saveChat(c);
  const now = await (id ? store.readKept(id) : store.loadChats());
  if (!now || now.error) return;
  if (id && now.saving !== persistent) return sync();
  persistent = now.saving;
  const gone = new Set(now.gone);
  for (const id of now.taken ?? gone) taken.add(id);
  for (const c of now.chats) {
    let mine = conversations.find((x) => x.id === c.id);
    if (!mine) conversations.push((mine = c));
    mine.removed = false; // restored, if it was
    if (store.mergeInto(mine, c)) show(mine);
  }
  for (const c of [...conversations]) if (await elsewhere(c)) show(c);
  // A removed one that is replying stays until that ends, and then until it is left.
  conversations = conversations.filter((c) => live.has(c.id) || !gone.has(c.id) || (c.removed && c === active));
  conversations.sort((a, b) => b.updated - a.updated);
  if (conversations.includes(active)) return renderConversations();
  select("");
  render();
}

// The unsent message survives leaving the page (this tab only).
const draftKey = store.draftKey();
function saveDraft() {
  try {
    // While a message is edited, what was in the box before is the draft.
    const text = unsent?.text || input.value;
    if (text) session?.setItem(draftKey, JSON.stringify({ conversation: active.id, text }));
    else session?.removeItem(draftKey);
  } catch {
    // Storage full or blocked: the draft lives in the page only.
  }
}
function restoreDraft() {
  try {
    const saved = JSON.parse(session?.getItem(draftKey) ?? "null");
    if (saved?.conversation === active.id && !input.value) input.value = saved.text;
  } catch {
    // Unreadable: start empty.
  }
}

// --- announcements and errors -----------------------------------------------------

let announceTimer;
function announce(text) {
  status.textContent = "";
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => (status.textContent = text), 100);
}

function dismissErrors() {
  errorBox.replaceChildren();
  strip.refused(null);
}

function errorCard() {
  errorBox.replaceChildren();
  const card = document.createElement("div");
  card.className = "card mb-2 grid gap-2 border-danger-line bg-danger-soft px-4 py-3";
  errorBox.append(card);
  return card;
}

function showError(message, retry, label = "Retry") {
  const card = errorCard();
  const text = document.createElement("p");
  text.className = "min-w-0 text-sm font-semibold text-danger";
  text.textContent = message;
  const actions = document.createElement("div");
  actions.className = "flex flex-wrap gap-2";
  if (retry) actions.append(button(label, "btn btn-quiet", retry));
  actions.append(button("Dismiss", "btn btn-quiet", dismissErrors));
  card.append(text, actions);
  announce(message);
}

// Why a request failed. The memory refusals have a card of their own, loaded with the first one.
const isRefusal = (e) => ["model_too_large", "insufficient_memory"].includes(e.code);
async function showFailure(e, retry) {
  const chat = active;
  const refusal = isRefusal(e) && (await import("./chat-refusal.js").catch(() => {}));
  if (!refusal) return showError(e.message, retry);
  fail(chat, () => refusal.showRefusal(e, { model: chat.model, retry, strip, errorCard, button, openPicker, dismissErrors, announce }));
}

// warn adds a notice that doesn't stop the conversation (it stays until
// dismissed or the next send).
function warn(message, dismiss = "Dismiss") {
  const card = document.createElement("div");
  card.className = "card mb-2 flex flex-wrap items-center justify-between gap-2 px-4 py-2";
  const text = document.createElement("p");
  text.className = "min-w-48 flex-1 text-sm";
  text.textContent = message;
  card.append(text, button(dismiss, "btn btn-quiet", () => {
    card.remove();
    input.focus();
  }));
  errorBox.append(card);
  announce(message);
  return card;
}

function button(label, className, onClick, attrs = {}) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = label;
  for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
  b.addEventListener("click", onClick);
  return b;
}

// --- conversation list ------------------------------------------------------------

const oneLine = (text) => text.replace(/\s+/g, " ").trim();

// What a row says under its title: where a search found it, or how the chat last ended.
function rowLine(c, query) {
  const line = document.createElement("span");
  line.className = "chat-row-line";
  const says = (m) => oneLine(partsOf(m).text);
  const hit = query && c.messages.find((m) => says(m).toLowerCase().includes(query));
  if (!hit) {
    line.textContent = c.messages.length ? says(c.messages.at(-1)) : "";
    return line;
  }
  const text = says(hit), at = text.toLowerCase().indexOf(query);
  const start = Math.max(0, at - 24);
  const mark = document.createElement("mark");
  mark.textContent = text.slice(at, at + query.length);
  line.append((start ? "…" : "") + text.slice(start, at), mark, text.slice(at + query.length));
  return line;
}

function renderConversations() {
  for (const menu of $$("[data-conversations]")) {
    const root = menu.closest(".sidebar, #chat-drawer");
    const query = $("[data-search]", root).value.trim().toLowerCase();
    const shown = conversations.filter((c) => c.messages.length || c === active).filter((c) =>
      !query || c.title.toLowerCase().includes(query) || c.messages.some((m) => partsOf(m).text.toLowerCase().includes(query)));
    const row = (c) => {
      const li = document.createElement("li");
      li.className = "chat-row";
      const a = document.createElement("a");
      a.href = `?conversation=${encodeURIComponent(c.id)}`;
      a.className = "chat-row-link";
      const title = document.createElement("span");
      title.className = "chat-row-title";
      title.textContent = c.title || "New chat";
      if (live.has(c.id) || waiting.has(c.id)) {
        const dot = document.createElement("span");
        dot.className = "run-dot chat-row-dot";
        const said = document.createElement("span");
        said.className = "sr-only";
        said.textContent = "Replying: ";
        title.prepend(dot, said);
      }
      a.append(title);
      const line = rowLine(c, query);
      if (line.textContent) a.append(line);
      if (c === active) a.setAttribute("aria-current", "page");
      a.addEventListener("click", (e) => {
        // A click that asks for a new tab or window gets one.
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        open(c.id);
      });
      li.append(a);
      if (c.messages.length) {
        const more = button("", "icon-btn chat-row-more", () => openChatOptions(c), { "aria-label": `Options for ${c.title || "New chat"}`, "aria-haspopup": "dialog" });
        more.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" class="size-5" fill="currentColor"><circle cx="5.5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18.5" cy="12" r="1.6"/></svg>';
        li.append(more);
      }
      return li;
    };
    menu.replaceChildren(...groupChats(shown).map(({ label, chats }) => {
      const group = document.createElement("section");
      const name = document.createElement("h3");
      name.className = "chat-group";
      name.textContent = label;
      const rows = document.createElement("ul");
      rows.className = "grid grid-cols-[minmax(0,1fr)] gap-0.5";
      rows.append(...chats.map(row));
      group.append(name, rows);
      return group;
    }));
    const none = $("[data-no-conversations]", root);
    // Without saved history, say so even when the list has this session's chats.
    none.hidden = shown.length > 0 && (persistent || query);
    none.textContent = query ? "No chats match." : persistent ? "No saved chats yet." : "These chats last until this tab closes.";
    if (!query && !persistent && !historyError) none.append(" ", button("Keep chats on this device", "text-link", keepChats));
  }
}

// --- messages -----------------------------------------------------------------------

function codeBlock(lang, text) {
  const wrap = document.createElement("div");
  wrap.className = "md-code";
  const bar = document.createElement("div");
  bar.className = "md-code-bar";
  const label = document.createElement("span");
  label.textContent = lang || "Code";
  bar.append(label, copyButton(() => text, "Copy code"));
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = text;
  pre.append(code);
  pre.tabIndex = 0; // long lines scroll inside the block
  wrap.append(bar, pre);
  return wrap;
}

function copyButton(text, label) {
  const b = button(label, "md-copy", async () => {
    try {
      await navigator.clipboard.writeText(text());
      b.textContent = "Copied";
      announce("Copied");
    } catch {
      b.textContent = "Couldn’t copy";
    }
    setTimeout(() => (b.textContent = label), 2000);
  });
  return b;
}

const icons = {
  Copy: "M9 9h9.5v9.5H9zM15 9V5.5H5.5V15H9",
  Copied: "m5.5 12.5 4 4 9-9",
  "Couldn’t copy": "M12 6.5v7M12 17h.01",
  Edit: "m5 19 .8-3.6L15.6 5.6a1.8 1.8 0 0 1 2.6 0l.2.2a1.8 1.8 0 0 1 0 2.6L8.600 18.200Z",
  "Try again": "M18.500 12a6.500 6.500 0 1 1-2-4.700M18.500 4.500v4h-4",
  "Continue in a new chat": "M7 5.500v5a3.500 3.500 0 0 0 3.500 3.500H18M14.500 10.500 18 14l-3.500 3.500",
  Previous: "M14.5 6 9 12l5.5 6",
  Next: "m9.5 6 5.5 6-5.5 6",
};
/** A quiet round button: the icon says what the label does. */
function iconButton(icon, label, onClick, attrs = {}) {
  const b = button("", "icon-btn", onClick, { "aria-label": label, title: label, ...attrs });
  drawIcon(b, icon);
  return b;
}
function drawIcon(b, icon) {
  b.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" class="size-[1.125rem]" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[icon]}"/></svg>`;
}
function copyIcon(text, label) {
  const b = iconButton("Copy", label, async () => {
    const said = await navigator.clipboard.writeText(text()).then(() => "Copied", () => "Couldn’t copy");
    drawIcon(b, said);
    announce(said);
    setTimeout(() => drawIcon(b, "Copy"), 2000);
  });
  return b;
}

function heading(text) {
  const h = document.createElement("h2");
  h.className = "sr-only";
  h.textContent = text;
  return h;
}

// chips lists attachments: an image thumbnail or file name and size, with a
// Remove button on the draft's.
function chips(attachments, remove) {
  const ul = document.createElement("ul");
  ul.className = "mt-1.5 flex max-w-full flex-wrap justify-end gap-2";
  ul.setAttribute("aria-label", "Attachments");
  for (const a of attachments) {
    const li = document.createElement("li");
    li.className = `flex min-h-11 max-w-full items-center gap-2 rounded-xl border border-bound bg-surface py-1 pl-1 ${remove ? "pr-1" : "pr-3"} text-sm`;
    if (a.kind === "image" && a.url) {
      const img = document.createElement("img");
      img.src = a.url;
      img.alt = a.name;
      img.className = "size-10 shrink-0 rounded-lg object-cover";
      li.append(img);
    } else {
      const icon = document.createElement("span");
      icon.className = "grid size-10 shrink-0 place-items-center rounded-lg bg-hover text-xs font-semibold uppercase text-muted";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = a.name.split(".").at(-1)?.slice(0, 4) ?? "";
      li.append(icon);
    }
    const info = document.createElement("span");
    info.className = "grid min-w-0";
    const name = document.createElement("span");
    name.className = "truncate font-semibold";
    const [, file, how] = /^(.*?)(?: \((read from a scan|transcript)\))?$/s.exec(a.name); // chat-files.js adds it
    name.textContent = file;
    name.title = a.name;
    const size = document.createElement("span");
    size.className = "text-xs text-muted";
    size.textContent = [how, a.gone ? "Not kept" : `${Math.max(1, Math.ceil(a.size / 1024))} KB`].filter(Boolean).join(" · ");
    info.append(name, size);
    li.append(info);
    if (remove) li.append(button("✕", "btn btn-quiet size-10 shrink-0 border-0 p-0", () => remove(a), { "aria-label": `Remove ${a.name}` }));
    ul.append(li);
  }
  return ul;
}

let media; // chat-media.js, once a tool has made something
/** A message, or only its words if it can't be shown: one must never cost the chat, or the list of chats. */
function messageNode(m) {
  try {
    return drawMessage(m);
  } catch (e) {
    console.warn(e);
    const article = document.createElement("article");
    article.dataset.id = m.id;
    article.className = "whitespace-pre-wrap wrap-anywhere";
    article.append(heading(m.role === "user" ? "You" : "Reply"), m.text ?? "");
    return article;
  }
}
function drawMessage(m) {
  const article = document.createElement("article");
  article.dataset.id = m.id;
  if (m.role === "user") {
    article.className = "flex flex-col items-end";
    article.append(heading("You"));
    if (m.text) {
      const bubble = document.createElement("div");
      bubble.className = "max-w-[85%] whitespace-pre-wrap wrap-anywhere rounded-2xl rounded-br-md bg-surface-muted px-4 py-2.5";
      bubble.textContent = m.text;
      article.append(bubble);
    }
    if (m.attachments?.length) article.append(chips(m.attachments));
    if (!m.pending && (m.text || m.attachments?.length)) {
      const actions = document.createElement("div");
      actions.className = "message-actions";
      if (m.text) actions.append(copyIcon(() => m.text, "Copy your message"));
      if (!liveHere() && m !== editing) actions.append(iconButton("Edit", "Edit your message", () => startEdit(m)));
      actions.append(...versionNav(m, "message"));
      if (actions.childElementCount) article.append(actions);
    }
    const gone = goneFiles(m).length;
    if (gone) {
      const note = document.createElement("p");
      note.className = "mt-1 text-sm text-muted";
      note.textContent = `The model can’t see ${gone === 1 ? "this file" : "these files"} any more. Attach ${gone === 1 ? "it" : "them"} again if you still need ${gone === 1 ? "it" : "them"}.`;
      article.append(note);
    }
    return article;
  }
  article.className = "min-w-0";
  article.append(heading("Reply"));
  const { text, reasoning, open } = partsOf(m);
  if (reasoning) {
    const details = document.createElement("details");
    details.dataset.key = details.className = "reasoning";
    const summary = document.createElement("summary");
    summary.textContent = "Reasoning";
    const body = document.createElement("div");
    body.dataset.key = "thoughts";
    body.className = "whitespace-pre-wrap wrap-anywhere text-sm text-muted";
    body.textContent = reasoning;
    details.append(summary, body);
    article.append(details);
  }
  const body = document.createElement("div");
  body.dataset.key = body.className = "reply";
  showMarkdown(body, text, codeBlock);
  article.append(body);
  for (const a of m.artifacts ?? []) article.append(media.artifactNode(a));
  if (m.pending) {
    // Before the first word arrives, its place.
    if (!text && !m.web && !open) {
      const place = document.createElement("div");
      place.className = "reply-place";
      place.setAttribute("aria-hidden", "true");
      place.innerHTML = '<i class="skeleton"></i><i class="skeleton"></i><i class="skeleton"></i>';
      article.append(place);
    }
    const working = document.createElement("p");
    working.className = "working text-sm text-muted empty:hidden";
    working.dataset.working = working.dataset.key = "working";
    working.textContent = m.pendingText ?? "Getting a reply…";
    article.append(working);
  } else {
    const actions = document.createElement("div");
    actions.className = "message-actions message-actions-reply";
    if (m.interrupted) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = m.text ? "Interrupted" : "Interrupted before a response";
      actions.append(badge);
    }
    if (text) actions.append(copyIcon(() => text, "Copy reply"));
    // Another answer to the same message, on the newest reply only.
    if (canRetry(m))
      actions.append(iconButton("Try again", "Try again for this reply", () => retry(active)));
    if (m.text) actions.append(iconButton("Continue in a new chat", "Continue in a new chat", () => continueInNew(m)));
    const elsewhere = waiting.has(active.id) && m.arriving !== undefined;
    if (elsewhere || (!m.text && !m.interrupted && !m.cut && !m.artifacts?.length)) {
      const none = document.createElement("p");
      none.className = "text-sm text-muted";
      none.textContent = elsewhere ? "The reply is arriving in another tab, or is next in line." : m.reasoning ? "The model thought about this, but gave no answer." : "No response received.";
      article.append(none);
    }
    actions.prepend(...versionNav(m, "reply"));
    article.append(actions);
  }
  extra?.finish(article, m, page, canRetry(m));
  if (webView) webView.decorate(article, m, active.messages);
  else if (m.web) loadWebView().then(() => render(follow));
  return article;
}

const canRetry = (m) => !liveHere() && m === active.messages.at(-1) && !waiting.has(active.id);
// What chat-reply.js needs of this page.
const page = {
  models, permissions, web: webState,
  get chat() { return active; },
  get chats() { return conversations; },
  get catalog() { return catalog; },
  goOn: () => retry(active, true),
  answerPlainly() {
    active.think = "off";
    save(active, "think");
    retry(active);
  },
  searchAndRetry(mode) {
    active.search = mode;
    renderWeb();
    save(active, "search");
    retry(active);
  },
};

/** "‹ 2 of 3 ›" where a message or reply has other versions, or nothing. */
function versionNav(m, what) {
  const versions = versionsOf(active, m);
  if (versions.length < 2 || liveHere()) return [];
  const at = versions.indexOf(m);
  const group = document.createElement("span");
  group.className = "versions";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", `Versions of this ${what}`);
  const go = (step, label) => {
    const b = iconButton(label, `${label} version`, () => turnTo(versions[at + step], step), { "data-step": step });
    b.disabled = !versions[at + step];
    return b;
  };
  const count = document.createElement("span");
  count.textContent = `${at + 1} of ${versions.length}`;
  group.append(go(-1, "Previous"), count, go(1, "Next"));
  return [group];
}

// Another version, in the same place on the screen and with the focus where it was.
function turnTo(m, step) {
  const versions = versionsOf(active, m);
  const articleOf = (id) => list.querySelector(`article[data-id="${CSS.escape(id)}"]`);
  const before = articleOf(active.messages.find((x) => versions.includes(x)).id).getBoundingClientRect().top;
  if (editing) cancelEdit();
  showVersion(active, m);
  save(active);
  render(false);
  const article = articleOf(m.id);
  follow = false;
  log.scrollTop += article.getBoundingClientRect().top - before;
  (article.querySelector(`[data-step="${step}"]:enabled`) ?? article.querySelector("[data-step]:enabled")).focus({ preventScroll: true });
  announce(`Version ${versions.indexOf(m) + 1} of ${versions.length}`);
}

function compactingNode(since) {
  const p = document.createElement("p");
  p.className = "working text-sm text-muted";
  p.dataset.compacting = "";
  p.textContent = phaseLabel("compacting", (Date.now() - since) / 1000);
  return p;
}

let drawn; // the chat whose messages the page shows
function render(toEnd = true) {
  $("#chat-title").textContent = active.title;
  $("[data-rename]").disabled = $("[data-chat-menu]").disabled = !active.messages.length;
  // A chat's name reaches the browser's history, so only for someone who chose to keep chats here.
  document.title = `${persistent && active.messages.length ? active.title : "Chat"} · LocalBase`;
  renderModel();
  renderDraft();
  renderWeb();
  const nodes = [];
  for (const m of active.messages) {
    nodes.push(messageNode(m));
    if (active.compaction?.through !== m.id) continue;
    if (folding) nodes.push(folding.dividerNode(active.compaction));
    else loadFolding().then(() => render(follow));
  }
  const since = liveHere()?.compactingSince;
  if (since) nodes.push(compactingNode(since));
  if (extra && drawn === active) {
    const next = list.cloneNode();
    next.append(...nodes);
    extra.patch(list, next);
  } else list.replaceChildren(...nodes);
  drawn = active;
  empty.hidden = active.messages.length > 0;
  renderConversations();
  if (toEnd) scrollToEnd();
}

function rerenderMessage(m) {
  const old = list.querySelector(`article[data-id="${CSS.escape(m.id)}"]`);
  const next = messageNode(m);
  if (old && extra) extra.patch(old, next);
  else if (old) old.replaceWith(next);
  else list.append(next);
  empty.hidden = true;
  if (follow) scrollToEnd();
  else jump.hidden = false;
}

// --- scrolling ----------------------------------------------------------------------

const atEnd = () => log.scrollTop + log.clientHeight >= log.scrollHeight - 48;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
function scrollToEnd(smooth = false) {
  log.scrollTo({ top: log.scrollHeight, behavior: smooth && !reduceMotion.matches ? "smooth" : "auto" });
  jump.hidden = true;
}
let logHeight = log.clientHeight;
log.addEventListener("scroll", () => {
  if (log.clientHeight !== logHeight) return; // the log was resized, not scrolled by the reader
  follow = atEnd();
  if (follow) jump.hidden = true;
});
// The keyboard and a growing message box shorten the log: the latest message stays in view.
new ResizeObserver(() => {
  logHeight = log.clientHeight;
  if (atEnd()) follow = true;
  if (follow && active.messages.length) scrollToEnd();
}).observe(log);
jump.addEventListener("click", () => {
  follow = true;
  scrollToEnd(true);
  log.focus({ preventScroll: true });
});

// --- model --------------------------------------------------------------------------

function renderModel() {
  const reason = $("[data-default-reason]");
  if (reason) {
    const show = !active.messages.length && !picked.has(active.id) && !!defaultChoice?.reason && active.model === defaultChoice.modelId;
    reason.hidden = !show;
    reason.textContent = show ? defaultChoice.reason : "";
  }
  const m = models.find((x) => x.id === active.model);
  const name = m ? m.name : active.model ? "Model not available" : "Choose a model";
  const shown = m && !m.ready ? `${name} (not installed)` : name;
  $("[data-model-name]").textContent = shown;
  // The accessible name starts with the visible text (WCAG 2.5.3).
  $("[data-open-picker]").setAttribute("aria-label", shown === "Choose a model" ? shown : `${shown}, change model`);
}

// --- sending --------------------------------------------------------------------

// While a reply streams, Stop shows; typing turns Send into "Send now", which
// interrupts the reply (keeping its partial text) and starts the next turn.
function updateSend() {
  const work = liveHere();
  const busy = !!work;
  const steerable = !!work?.answer && !researching() && !!input.value.trim();
  stopButton.hidden = !busy;
  sendButton.hidden = busy && !steerable;
  const label = busy ? "Send now (interrupts reply)" : "Send";
  sendButton.setAttribute("aria-label", label);
  sendButton.title = busy ? label : "";
}

function setBusy() {
  if (liveHere()) cancelDictation();
  updateSend();
  renderDraft();
}

function renderWeb() {
  const show = (at, on, label) => {
    at?.classList.toggle("text-accent", on);
    at?.classList.toggle("bg-accent-soft", on);
    at?.setAttribute("aria-label", label);
  };
  const { own } = active;
  const search = webReady && active.search;
  webView?.armed(active, renderWeb);
  show(webButton, !!search, `Web search: ${search ? "on" : "off"}`);
  show(ownButton, !!own, `Your tools: ${own ? `${own.length} on` : "off"}`);
  $("[data-stays]")?.toggleAttribute("hidden", !!(search || own));
}
webButton?.addEventListener("click", async () => (await loadWebView()).openWeb({
  state: webState, chat: active, model: models.find((m) => m.id === active.model), models, standard: store.defaultSearch(),
  changed() {
    renderWeb();
    save(active, "search");
  },
}));

ownButton?.addEventListener("click", async () => (await import("./chat-own-view.js")).openOwn({
  chat: active, model: models.find((m) => m.id === active.model), storage,
  changed() {
    renderWeb();
    save(active, "own");
  },
}));

async function apiError(response) {
  if (response.status === 401) return "Your session ended. Reload the page to sign in again.";
  try {
    const body = await response.json();
    if (body?.error?.message) return body.error.message;
  } catch {}
  return `The gateway answered ${response.status}.`;
}

const loadTurn = () => import("./chat-run.js");
let folding; // chat-compact.js, once a chat has earlier messages folded
const loadFolding = async () => (folding ??= await import("./chat-compact.js"));

// post sends a chat-completions request as the signed-in person.
const post = (body, signal) => api("/v1/chat/completions", jsonRequest(body, signal));

// What a model can take, and what to fold (sizes below).
const contextSizes = () => import("./chat-context.js");

async function openPicker() {
  const { openPicker: open } = await import("./chat-picker.js");
  open({
    models,
    chat: active,
    changed: () => save(active, "think"),
    choose(id) {
      active.model = id;
      strip.refused(null);
      picked.add(active.id);
      dropRead();
      save(active, "model");
      renderModel();
      renderDraft();
    },
  });
}

function readyModel(conversation) {
  const model = ready.find((m) => m.id === conversation.model);
  if (!model) {
    showError("This conversation’s model isn’t ready. Choose a ready model to continue.");
    openPicker();
  }
  return model;
}

// send starts a reply, or explains why it cannot and returns false (the
// caller keeps the draft). Sending while this conversation's reply streams
// steers: that reply is marked interrupted and stopped.
// Editing a message: nothing changes until it's sent, and then the original and what followed it are
// an earlier version.
let editing = null;
let unsent = null; // {text, files}: what was in the box when the edit began, put back when it ends
const saidGone = new Set(); // chats whose missing files were mentioned
function showEditing() {
  $("[data-editing]").hidden = !editing;
}
function startEdit(m) {
  if (liveHere()) return;
  unsent ??= { text: input.value, files: draft, research: active.research };
  active.research = m.research;
  if (m.research) loadWebView().then(renderWeb);
  editing = m;
  input.value = m.text;
  draft = (m.attachments ?? []).filter((a) => !a.gone);
  renderDraft();
  grow();
  updateSend();
  showEditing();
  render();
  input.focus();
  announce("Editing your message.");
}
/** Ends an edit and puts back what was in the box before it. */
function endEdit() {
  ({ text: input.value, files: draft, research: active.research } = unsent);
  editing = unsent = null;
  showEditing();
  renderWeb();
}
function cancelEdit() {
  if (!editing) return;
  endEdit();
  saveDraft();
  renderDraft();
  grow();
  updateSend();
  render();
  input.focus();
  announce("Edit cancelled.");
}
$("[data-cancel-edit]").addEventListener("click", cancelEdit);

function tooMany() {
  if (live.size < maxLive) return false;
  showError("Three replies are on their way in other chats. Wait for one to finish, or stop one.");
  return true;
}

async function send(text) {
  const chat = active;
  const [request] = await Promise.all([import("./chat-request.js").catch(() => {}), filesReady]);
  if (chat !== active) return false;
  const work = liveHere();
  if (work && (!work.answer || researching())) return false;
  if (!work && tooMany()) return false;
  errorBox.replaceChildren();
  const model = readyModel(active);
  if (!model) return false;
  const conversation = active;
  const user = { id: uuid(), role: "user", text, ...(draft.length ? { attachments: draft } : {}), research: text ? active.research : undefined };
  const replaced = editing ? conversation.messages.indexOf(editing) : -1;
  let problem;
  try {
    if (!request) throw new Error("LocalBase can’t be reached. Send the message again in a moment.");
    problem = request.chatRequestError([...(replaced < 0 ? conversation.messages : conversation.messages.slice(0, replaced)), user], model);
  } catch (e) {
    problem = e.message;
  }
  if (problem) {
    showError(problem);
    return false;
  }
  if (work) {
    const old = work.answer;
    Object.assign(old, interruptReply(old, "Interrupted"));
    delete old.protocol;
    delete old.pending;
    delete old.pendingText;
    work.controller.abort(steerAbortReason);
  }
  strip.refused(null);
  if (replaced >= 0) branchAt(conversation, editing);
  editing = null;
  if (!conversation.all.length) {
    conversation.title = text ? titleFrom(text) : "Attachments";
    touch(conversation, "title", "model");
  }
  const gone = conversation.messages.flatMap(goneFiles).length;
  if (gone && !saidGone.has(conversation.id)) {
    saidGone.add(conversation.id);
    warn(`The model can’t see ${gone === 1 ? "a file" : "files"} from earlier in this chat, so it answers without ${gone === 1 ? "it" : "them"}.`);
  }
  addMessage(conversation, user);
  used(conversation);
  delete conversation.research;
  draft = [];
  renderDraft();
  reply(conversation, model);
  return true;
}

// --- attachments ----------------------------------------------------------------

const currentModel = () => ready.find((m) => m.id === active.model);

function renderDraft() {
  draftList.replaceChildren(...(draft.length ? chips(draft, (a) => {
    draft = draft.filter((x) => x !== a);
    renderDraft();
    announce(`Removed ${a.name}`);
    input.focus();
  }).children : []));
  draftList.hidden = !draft.length;
  const accept = attachmentAccept(currentModel());
  attachInput.accept = accept;
  attachButton.disabled = !canChat || !accept || !!liveHere() || !!reading;
  paintNote();
}

// --- dictation ------------------------------------------------------------------

const dictateButton = $("[data-dictate]");
let dictation = null; // set once the microphone has been used
let dictationNote = "";

function paintNote() {
  // A read in progress says there how far it is.
  if (!reading) $("[data-composer-note]").textContent = dictationNote;
  if (dictateButton) dictateButton.disabled = !canChat || !!liveHere();
}

const cancelDictation = () => dictation?.cancel();

dictateButton?.addEventListener("click", async () => {
  dictation ??= (await import("./chat-dictation.js")).dictation({
    input, showError, announce, apiError,
    messages: () => active.messages,
    note(text) {
      dictationNote = text;
      paintNote();
    },
    changed() {
      grow();
      saveDraft();
      updateSend();
    },
  });
  dictation.toggle();
});

// dropRead abandons a file read in progress (the model or conversation changed).
function dropRead() {
  if (reading) {
    reading.abort();
    reading = null;
    showError("File reading was canceled because the model or conversation changed. Choose the files again.");
  }
}

attachButton.addEventListener("click", () => attachInput.click());
attachInput.addEventListener("change", () => {
  const files = [...attachInput.files];
  attachInput.value = "";
  attach(files);
});
input.addEventListener("paste", (e) => {
  // Copied words can come with a picture of themselves: then the words are what was meant.
  const { files, types } = e.clipboardData;
  if (!files.length || types.includes("text/plain")) return;
  e.preventDefault();
  attach([...files]);
});
// Files can be dropped anywhere on Chat. Without this the browser would leave the page to show them.
const holdsFiles = (e) => e.dataTransfer?.types.includes("Files");
const dropping = (on) => $(".composer-box").toggleAttribute("data-dropping", on);
document.addEventListener("dragover", (e) => {
  if (!holdsFiles(e)) return;
  e.preventDefault();
  const can = !attachButton.disabled && !$("dialog[open]");
  e.dataTransfer.dropEffect = can ? "copy" : "none";
  dropping(can);
});
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) dropping(false);
});
document.addEventListener("drop", (e) => {
  if (!holdsFiles(e)) return;
  e.preventDefault();
  dropping(false);
  if (!$("dialog[open]")) attach([...e.dataTransfer.files]);
});

async function attach(files) {
  const model = currentModel();
  if (!files.length || !canChat || !model) return;
  if (reading) return showError("Files are still being read, so these weren’t added. Add them afterwards.");
  if (liveHere()) return showError("Files can be added once this reply has finished.");
  const mine = (reading = new AbortController());
  const note = $("[data-composer-note]");
  note.textContent = "Reading files…";
  errorBox.replaceChildren();
  renderDraft();
  try {
    // Every file of the chat is sent with each message, so they all count toward its limit.
    const retained = active.messages.flatMap((m) => (m.attachments ?? []).filter((a) => !a.gone));
    const { progressLine, readAttachments } = await import("./chat-files.js");
    const onProgress = progressLine(note, () => {
      mine.abort();
      input.focus();
    });
    const { added, notes } = await readAttachments(files, model, draft, {
      retained, models, signal: mine.signal, onProgress,
      hears: dictateButton?.dataset.model,
      chat: { chat: active, storage, instructions: instructionsOf(active) },
    });
    if (mine !== reading) return;
    draft = [...draft, ...added];
    for (const note of notes) warn(note);
    // Last and as one, because an announcement takes the place of the one before.
    announce([`Attached ${added.map((a) => a.name).join(", ")}.`, ...notes].join(" "));
  } catch (e) {
    if (!mine.signal.aborted) showError(e instanceof Error ? e.message : "Could not read the files. Choose them again.");
  } finally {
    if (mine === reading) {
      reading = null;
      renderDraft();
    }
  }
}

// Only one tab follows a reply: the one that asked for it, or the first to find it after that.
const lockName = (answer) => `localbase.reply.${answer.id}`;

const watched = new Map(); // replies another tab is getting: the answer's id, and its chat's
/** Waits for another tab to be done with a reply, or closed, and then looks whether it still has to be fetched. */
function watch(chat, answer) {
  waiting.add(chat.id);
  if (watched.has(answer.id)) return;
  watched.set(answer.id, chat.id);
  navigator.locks.request(lockName(answer), () => {}).then(async () => {
    watched.delete(answer.id);
    waiting.delete(chat.id);
    await sync(chat.id).catch(() => {}); // what the other tab saved needs no fetching
    await collect();
    if (chat === active && !liveHere()) render(follow);
  });
}
/** Whether another tab is getting a reply of this chat, which is then waited for. */
async function elsewhere(chat) {
  const answer = !live.has(chat.id) && chat.all.findLast((m) => m.role === "assistant" && !m.at && !m.interrupted);
  if (!answer || watched.has(answer.id) || !(await navigator.locks.query()).held.some(({ name }) => name === lockName(answer))) return false;
  watch(chat, answer);
  return true;
}

/**
 * Gets the reply to a chat's last message. `instead` is the earlier version it stands beside, or with `from` the
 * same one, which it goes on from and then replaces.
 */
async function reply(conversation, model, instead, from) {
  let history = [...conversation.messages];
  const { text = "", reasoning, web: found, artifacts, at: began } = from ?? {};
  const answer = { id: uuid(), role: "assistant", text, reasoning, web: structuredClone(found), artifacts, arriving: from?.id ?? "", pending: true, research: from ? undefined : history.at(-1).research && "" };
  const nothing = () => (from ? answer.text === text && answer.reasoning === reasoning && answer.web?.steps.length === found?.steps.length : isEmpty(answer));
  let cut;
  addMessage(conversation, answer);
  const controller = new AbortController();
  const work = { controller, answer };
  live.set(conversation.id, work);
  // Before it is saved: another tab that reads it there looks who is getting it.
  navigator.locks.request(lockName(answer), () => work.over || new Promise((done) => (work.done = done)));
  save(conversation);
  let phase = { name: "waiting", since: Date.now() };
  const paintPhase = () => {
    // Words that arrive, or a search, say enough.
    answer.pendingText = phase.name === "writing" ? "" : phaseLabel(phase.name, (Date.now() - phase.since) / 1000);
    const w = list.querySelector(`article[data-id="${CSS.escape(answer.id)}"] [data-working]`);
    if (w) w.textContent = answer.pendingText;
  };
  const setPhase = (name) => {
    phase = { name, since: Date.now() };
    paintPhase();
    if (name === "compacting") announce(answer.pendingText);
  };
  paintPhase();
  render();
  follow = true;
  scrollToEnd();
  setBusy();
  announce("Reply started");
  const tick = setInterval(() => {
    paintPhase();
    // A step says for how long it has been at work. While one asks something, its form stays untouched.
    if ((answer.web || answer.artifacts) && !answer.web?.steps.some(({ state }) => state === "asking")) update();
  }, 1000);
  let frame = 0;
  const update = () => {
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (conversation === active) rerenderMessage(answer);
    });
  };
  // Fold older turns into a summary when the prompt would not fit; returns
  // whether anything was folded.
  let compaction = conversation.compaction;
  let sizes;
  const compactHistory = async (context, force) => {
    const plan = sizes.planFor({ chat: conversation, model, messages: history, compaction, context, force, from, instructions: instructionsOf(conversation) });
    if (!plan) return false;
    setPhase("compacting");
    const result = await (await loadFolding()).compact({ model, messages: history, compaction, ...plan, context, signal: controller.signal, post });
    compaction = conversation.compaction = result.compaction;
    save(conversation, "compaction");
    if (conversation === active) render();
    if (result.warning && conversation === active) warn(result.warning);
    setPhase("waiting");
    return true;
  };
  let outcome = "Reply finished";
  // With detached runs the reply keeps going on the gateway when this page
  // goes away, and a returning page re-attaches (reattach). Stop cancels it.
  const detached = await runs.supported();
  let ended = null;
  const runPost = (body, signal) => runs.response({
    create: { route: "chat/completions", body, place: placeOf(conversation, answer, from) },
    signal,
    onEnd: (run) => {
      ended = run;
      runs.dismiss(run.id).catch(() => {});
    },
  });
  try {
    await loadExtra();
    if (answer.research === "") return await (await loadWebView()).research({
      chat: conversation, answer, model, controller, announce, stop: () => controller.abort(),
      changed() {
        setPhase("writing");
        update();
      },
      save: () => save(conversation),
    });
    history = extra.withoutCalls(history);
    sizes = await contextSizes();
    await compactHistory(sizes.contextWindow(storage, model), false);
    let streamed = false;
    // The gateway's metadata for this model (tool calling). It has none for one the person added.
    const full = catalog.find((m) => m.id === model.id) ?? { id: model.id, catalog: { features: model.tools ? ["tool-calling"] : [], capabilityResolution: null } };
    const web = (conversation.search || conversation.own) && await (await loadWebView()).webOrWhy({
      chat: conversation, answer, model, storage, announce, ready: webReady, models, instructions: instructionsOf(conversation), signal: controller.signal,
      warn: (why) => fail(conversation, () => warn(why)),
      changed(working) {
        streamed = true;
        setPhase(working ? "writing" : "waiting");
        update();
        save(conversation);
      },
      keep() {
        renderWeb();
        save(conversation, "own");
      },
    });
    const { runChat } = await loadTurn();
    const chat = () => runChat({
      web,
      context: sizes.contextWindow(storage, model),
      goOn: from && sizes.goingOn(from, sizes.contextWindow(storage, model)),
      think: sizes.thinks(conversation, model),
      cut(how) {
        cut = sizes.cutOf({ storage, model, messages: history, answer, ...how });
      },
      preferences: conversation.settings,
      instructions: instructionsOf(conversation),
      model: full,
      models: catalog,
      signal: controller.signal,
      messages: chatContext(history, compaction),
      toolsEnabled: true,
      permissions,
      ...(detached ? { post: runPost } : {}),
      append: (t) => {
        streamed = true;
        answer.text += t;
        if (phase.name !== "writing") setPhase("writing");
        update();
      },
      reasoning: (t) => {
        streamed = true;
        if (phase.name !== "thinking") setPhase("thinking");
        answer.reasoning = (answer.reasoning ?? "") + t;
        update();
      },
      artifact: async (a) => {
        media ??= await import("./chat-media.js");
        answer.artifacts = [...(answer.artifacts ?? []).filter((x) => x.id !== a.id), a];
        if (a.state !== "working") announce(media.mediaLine(a));
        update();
      },
      register: (url) => mediaUrls.push(url),
      warning: warn,
    });
    let protocol;
    try {
      protocol = await chat();
    } catch (e) {
      // An overflow reports the real runtime context: learn it, compact to
      // fit, and retry once if nothing was streamed yet.
      const size = e instanceof Error && !streamed && !controller.signal.aborted ? sizes.overflowContext(e.message) : null;
      if (!size) throw e;
      sizes.learnContext(storage, model.id, size);
      if (!(await compactHistory(size, true))) {
        if (!from) throw e;
        Object.assign(from, { cut: "full", at: Date.now() });
        throw new Error("The model has no room left to go on with this answer.");
      }
      protocol = await chat();
    }
    // What was read isn't sent again: the reply says what mattered.
    if (!answer.web) answer.protocol = protocol;
  } catch (e) {
    if (controller.signal.aborted) {
      const steered = controller.signal.reason === steerAbortReason;
      Object.assign(answer, interruptReply(answer, steered ? "Interrupted" : "Stopped"));
      delete answer.protocol;
      outcome = steered ? "" : "Stopped";
      if (!steered && instead && nothing()) dropMessage(conversation, answer, instead);
    } else {
      outcome = "Reply failed";
      const message = e instanceof TypeError ? "LocalBase couldn’t be reached. Check the connection and retry." : e.message;
      const none = nothing();
      if (none) dropMessage(conversation, answer, instead);
      else answer.interrupted = true;
      // A session that ended (here or at the edge) needs a reload, not a retry.
      queueMicrotask(() => fail(conversation, () => e instanceof SessionRequiredError
        ? showError(message, () => location.reload(), "Reload")
        : answer.text && !none
          // The reply is still there, with its own Continue and Try again; this only says what happened.
          ? showError(ended?.status === "interrupted" || isRefusal(e) ? message : "The reply stopped before it finished.")
          : showFailure(e, () => retry(conversation, !!from))));
    }
  } finally {
    clearInterval(tick);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    settle(conversation, work, cut, from, began);
    if (outcome === "Reply finished" && conversation === active) offerSaving().catch(() => {});
    if (outcome && (outcome !== "Reply failed" || conversation !== active)) announce(conversation === active ? outcome + (extra?.said(answer, page) ?? "") : `${outcome} in ${conversation.title}`);
    // Pick up model changes made elsewhere after each send.
    loadCatalog();
  }
}

// What chat-saving.js needs of this page.
const keeper = {
  warn, button, showError, announce,
  chats: () => conversations.filter((c) => c.messages.length),
  kept() {
    persistent = true;
    render();
  },
};
const keepChats = async () => (await import("./chat-saving.js")).keepChats(keeper);

// Said once, after a first reply: that chats go with the tab, and how to keep them.
async function offerSaving() {
  if (!persistent && !historyError) (await import("./chat-saving.js")).offerSaving(keeper);
}

const isEmpty = (answer) => !answer.text && !answer.reasoning && !answer.artifacts?.length && !answer.web && !answer.away;

/**
 * The work of a chat has ended. A message that steered it may have started the next already. `cut` says that its
 * answer ran out of room. `from` is the one it went on from, which goes unless that has changed since `began`, the
 * time it had ended: then another tab was still getting it.
 */
function settle(conversation, work, cut, from, began) {
  if (live.get(conversation.id) === work) live.delete(conversation.id);
  const { answer } = work;
  if (answer) {
    answer.at = Date.now();
    answer.cut = cut;
    if (!answer.away) delete answer.arriving;
    delete answer.pending;
    delete answer.pendingText;
    if (began && from?.at === began && conversation.all.includes(answer)) dropMessage(conversation, from, answer);
  }
  // A tab that waits for this reply finds it saved.
  save(conversation).finally(() => {
    work.over = true;
    work.done?.();
  });
  if (conversation === active) {
    setBusy();
    render(follow);
  } else {
    if (!live.has(conversation.id)) store.unloadFiles(conversation);
    renderConversations();
  }
}

// Where a run's "Generating…" pill returns to, and what re-attaching fills.
// had is how much of the answer was there before the run.
function placeOf(conversation, answer, from) {
  return { href: `/app/chat?conversation=${conversation.id}`, label: conversation.title, conversation: conversation.id, answer: answer.id, from: from?.id, began: from?.at, had: [answer.text.length, answer.reasoning?.length ?? 0] };
}

// Finds the replies that were running or finished while this page was away: the open chat's first, and
// as many at a time as the page may follow. The rest wait with a dot in the list.
const collected = new Set(); // answers already fetched
async function collect() {
  if (!canChat || !(await runs.supported())) return;
  let found;
  try {
    found = await runs.list();
  } catch {
    return;
  }
  for (const c of conversations) for (const m of c.all) if (m.research && m.arriving !== undefined) found.push({ id: m.research, research: true, status: "in_progress", place: { conversation: c.id, answer: m.id } });
  const lost = found.flatMap((run) => {
    const chat = conversations.find((c) => c.id === run.place?.conversation);
    const answer = chat?.all.find((m) => m.id === run.place.answer);
    if (!answer || collected.has(answer.id) || live.has(chat.id)) return [];
    if (!store.isWhole(answer)) return [{ run, chat, answer }];
    if (!runs.ACTIVE.has(run.status)) runs.dismiss(run.id).catch(() => {}); // it is here already
    return [];
  });
  waiting.clear();
  for (const id of watched.values()) waiting.add(id);
  for (const { run, chat, answer } of lost.toSorted((x, y) => (y.chat === active) - (x.chat === active))) {
    if (live.has(chat.id)) continue;
    if (live.size < maxLive) reattach(run, chat, answer);
    else if (runs.ACTIVE.has(run.status)) waiting.add(chat.id);
  }
  renderConversations();
  // One that was arriving and has no run any more.
  for (const chat of [...conversations]) for (const answer of chat.all) {
    if (answer.arriving === undefined || live.has(chat.id) || runs.runOf(found, answer)) continue;
    const { giveUp } = await loadReplay();
    if (!(await giveUp({ chat, answer, runs, locks: navigator.locks, name: lockName(answer), busy: () => live.has(chat.id) }))) continue;
    save(chat);
    show(chat);
  }
}

const loadReplay = () => import("./chat-replay.js");
// Follows a reply again. If what does so can't be loaded, the reply stays as it is, to be found again.
async function reattach(run, conversation, answer) {
  const controller = new AbortController();
  const work = { controller, answer };
  live.set(conversation.id, work);
  const mine = await new Promise((resolve) => {
    navigator.locks.request(lockName(answer), { ifAvailable: true }, (lock) => {
      resolve(!!lock);
      return lock && new Promise((done) => (work.done = done));
    });
  });
  if (!mine || store.isWhole(answer)) {
    live.delete(conversation.id);
    if (mine) work.done();
    else watch(conversation, answer);
    setBusy();
    return render(follow);
  }
  const from = conversation.all.find((m) => m.id === run.place.from);
  const isOpen = () => conversation === active;
  let frame = 0;
  let end = {};
  try {
    await loadExtra();
    end = await (await loadReplay()).replay({
      run, runs, work, announce,
      save: () => save(conversation),
      begun() {
        if (isOpen()) render();
        else renderConversations();
        setBusy();
      },
      changed() {
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          if (isOpen()) rerenderMessage(answer);
        });
      },
    });
  } catch {
    delete work.answer;
  }
  cancelAnimationFrame(frame);
  const { ended, cut, said, error } = end;
  if (said) announce(isOpen() || said === "Stopped" ? said : `${said} in ${conversation.title}`);
  if (error) fail(conversation, () => ended?.status === "interrupted" && answer.text
    ? showError(error.message)
    : showFailure(error, () => retry(conversation)));
  settle(conversation, work, cut, from, run.place.began);
  if (ended) {
    collected.add(answer.id);
    runs.dismiss(run.id).catch(() => {});
    if (waiting.size) collect();
  }
}

/** A new chat with this one's words and files up to a reply, so another direction leaves it as it is. */
async function continueInNew(last) {
  const from = active;
  const [{ continued }] = await Promise.all([import("./chat-continue.js"), filesReady]);
  const chat = continued(from, last, fresh());
  conversations.unshift(chat);
  save(chat);
  open(chat.id);
  input.focus();
  announce("Continuing in a new chat");
}

/** Another answer to the last message. The one there is stays, as an earlier version, or is gone on from. */
async function retry(conversation, goOn) {
  await filesReady;
  if (await elsewhere(conversation)) render(follow);
  if (conversation.messages.at(-1).away) return collect();
  if (liveHere() || waiting.has(conversation.id) || conversation !== active || tooMany()) return;
  errorBox.replaceChildren();
  const model = readyModel(conversation);
  if (!model) return;
  const last = conversation.messages.at(-1);
  const old = last?.role === "assistant" ? last : undefined;
  if (old) branchAt(conversation, old);
  used(conversation);
  reply(conversation, model, old, goOn && old);
}

// Folds all but the newest turn into a summary on request.
async function compactNow() {
  if (liveHere()) return;
  const chat = active;
  const model = readyModel(chat);
  if (!model) return;
  const work = { controller: new AbortController(), compactingSince: Date.now() };
  live.set(chat.id, work);
  errorBox.replaceChildren();
  setBusy();
  render();
  try {
    await (await loadFolding()).compactChat({ chat, model, work, storage, post, announce, instructions: instructionsOf(chat), warn: (text) => fail(chat, () => warn(text)) });
  } catch (e) {
    if (work.controller.signal.aborted) announce("Stopped");
    else fail(chat, () => showError(e.message));
  } finally {
    settle(chat, work);
  }
}

let sending = false; // a send waiting for the chat's files
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  // Attachments alone can start a turn, but only text steers a running reply.
  if (!canChat || reading || sending || (!text && (!draft.length || liveHere()))) return;
  sending = true;
  const sent = await send(text).finally(() => (sending = false));
  if (sent) {
    if (unsent) endEdit();
    else input.value = "";
    saveDraft();
    renderDraft();
    grow();
    updateSend();
    input.focus();
  }
});

stopButton.addEventListener("click", () => {
  input.focus();
  const c = liveHere()?.controller;
  c?.halt ? c.halt() : c?.abort();
});

// Enter sends where there is a keyboard; on touch screens it adds a line
// and the button sends.
const preciseKeyboard = matchMedia("(pointer: fine)");
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && preciseKeyboard.matches) {
    e.preventDefault();
    form.requestSubmit();
  }
  if (e.key === "ArrowUp" && !input.value && !draft.length && !editing && !(e.shiftKey || e.altKey || e.metaKey || e.ctrlKey)) {
    const last = active.messages.findLast((m) => m.role === "user");
    if (!last || liveHere()) return;
    e.preventDefault();
    startEdit(last);
  }
});
// Esc leaves an edit, or stops the reply. In a dialog, a menu or the search it has its own meaning.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.target.matches?.("[data-search]") || $("dialog[open], :popover-open")) return;
  if (editing) cancelEdit();
  else if (liveHere() && !researching()) liveHere().controller.abort();
  else return;
  e.preventDefault();
});
function grow() {
  input.style.marginBottom = `${input.offsetHeight}px`; // the messages stay put while it is measured
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
  input.style.marginBottom = "";
}
input.addEventListener("input", () => {
  grow();
  saveDraft();
  if (liveHere()) updateSend();
});

// --- drawer, picker, new conversation ------------------------------------------------

$("[data-open-drawer]").addEventListener("click", () => {
  renderConversations();
  drawer.showModal();
});
$("[data-close-drawer]").addEventListener("click", () => drawer.close());
drawer.addEventListener("click", (e) => {
  if (e.target === drawer) drawer.close(); // the backdrop
});
$("[data-open-picker]").addEventListener("click", openPicker);

// What the menu's choices do.
const chatActions = {
  pin(c) {
    c.pinned = !c.pinned;
    save(c, "pinned");
    renderConversations();
    announce(`${c.pinned ? "Pinned" : "Unpinned"} ${c.title}`);
  },
  compact: () => compactNow(),
  rename(c, name) {
    c.title = name;
    save(c, "title");
    render();
  },
  async exportChat(c) {
    (await import("./chat-backup.js")).exportChat(c, modelLabel(c.model));
    announce("Chat exported");
  },
  remove(c) {
    deleteChat(c);
    $("[data-search]", drawer.open ? drawer : document)?.focus();
  },
};
// The choices that need more than the page has: loaded when chosen.
const modelLabel = (id) => models.find((m) => m.id === id)?.name ?? id;
async function openChatOptions(c) {
  (await import("./chat-menu.js")).openMenu(c, chatActions, {
    busy: live.has(c.id) || waiting.has(c.id),
    // Folding older turns by hand needs two that are still sent word for word.
    canCompact: c === active && !live.has(c.id) && visibleMessages(c.messages, c.compaction).filter(({ role }) => role === "user").length >= 2,
  });
}
$("[data-chat-menu]").addEventListener("click", () => openChatOptions(active));
$("[data-rename]").addEventListener("click", async () => (await import("./chat-menu.js")).openRename(active, chatActions));
function deleteChat(c) {
  conversations.splice(conversations.indexOf(c), 1);
  if (c === active) {
    dismissErrors();
    select(conversations.find((other) => other.messages.length)?.id);
  }
  taken.add(c.id);
  store.deleteChat(c.id).catch((e) => showError(`This chat could not be deleted from this device (${e.message}). Reload the page and try again.`));
  render();
  announce(`Deleted ${c.title}.`);
}
// A suggestion starts the message; it never sends it.
document.addEventListener("click", (event) => {
  const suggestion = event.target.closest?.("[data-suggest]");
  if (!suggestion) return;
  const input = $("#chat-input");
  input.value = suggestion.dataset.suggest;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
});
for (const b of $$("[data-new-chat]"))
  b.addEventListener("click", async () => {
    await refreshDefault();
    errorBox.replaceChildren();
    if (active.messages.length) select("");
    // A reused empty conversation follows the default unless the person chose.
    if (!active.messages.length && !picked.has(active.id)) active.model = defaultModelId();
    render();
    if (drawer.open) drawer.close();
    input.focus();
  });
// A reply in another chat is on this page already: no need to load it again.
document.addEventListener("click", (e) => {
  const pill = e.target.closest?.("[data-run-pill]");
  const id = pill && new URL(pill.href).searchParams.get("conversation");
  if (!id || !conversations.some((c) => c.id === id)) return;
  e.preventDefault();
  open(id);
});
// Find opens a chat here.
document.addEventListener("localbase:open-chat", (e) => {
  e.preventDefault();
  if (e.detail === "new") $("[data-new-chat]").click();
  else if (conversations.some((c) => c.id === e.detail)) open(e.detail);
});
// The count is said once typing pauses, not at every letter.
let searchSaid = 0;
for (const s of $$("[data-search]")) s.addEventListener("input", () => {
  renderConversations();
  clearTimeout(searchSaid);
  const list = s.closest(".sidebar, #chat-drawer");
  if (s.value.trim()) searchSaid = setTimeout(() => {
    const n = $$(".chat-row", list).length;
    announce(n ? `${n} ${n === 1 ? "chat" : "chats"} found.` : "No chats match.");
  }, 500);
});
// Another tab changed what is kept.
store.onOtherTab(({ id }) => {
  sync(id).catch(() => {}); // the next save merges, whatever was missed
});

// --- generation controls ----------------------------------------------------------

// In the composer, and in the picker for screens too narrow for it there.
for (const opener of $$("[data-open-generation]")) opener.addEventListener("click", async () => {
  if (picker.open) picker.close();
  const chat = active;
  let pause;
  const changed = (field) => {
    touch(chat, field);
    clearTimeout(pause);
    pause = setTimeout(() => save(chat), 300); // not at every letter
  };
  (await import("./chat-settings.js")).openSettings({ chat, catalog, permissions, changed });
});

// The gateway's model metadata; tools and the
// generation controls need its capabilities. Plain chat works without it.
async function loadCatalog() {
  try {
    const body = await (await api("/_localbase/models")).json();
    if (Array.isArray(body?.data)) catalog = body.data;
    // A model may have been found not to use tools since the page came. One it only leaves out isn't known.
    for (const { id, catalog: { capabilityResolution: r } } of catalog) {
      const model = models.find((m) => m.id === id);
      if (model && r?.mismatches.some((c) => c.id === "tool-calling" && !c.effective)) model.tools = false;
    }
    // What wasn't known of an added model may be, once it has run.
    for (const { id, toolCalling } of body.imported ?? []) Object.assign(models.find((m) => m.id === id) ?? {}, { tools: toolCalling ?? undefined });
  } catch {
    // Tools stay off; the next page load tries again.
  }
}

// --- start --------------------------------------------------------------------------

const opened = new URLSearchParams(location.search);
select(opened.get("conversation") ?? "");
// A model's own page opens a new chat with that model.
if (!active.messages.length && ready.some((m) => m.id === opened.get("model"))) {
  active.model = opened.get("model");
  picked.add(active.id);
}
render();
restoreDraft();
grow();
collect();
// A phone that suspended this tab may have missed the end of a reply.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) collect();
});
if (canChat) loadCatalog();
if ("research" in form.dataset) loadWebView().then((view) => view.offer({
  chats: () => conversations, fresh, warn, uuid,
  add(chat, ...messages) {
    for (const m of messages) addMessage(chat, m);
    chat.title = titleFrom(messages[0].text);
    conversations.unshift(chat);
    save(chat);
    open(chat.id);
  },
})).catch(() => {});
if (historyError) showError(historyError);
if (canChat && matchMedia("(pointer: fine)").matches) input.focus();
