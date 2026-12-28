// Chat page. Replies stream from /app/api/v1/chat/completions as the signed-in person.
// Conversations live in this browser only (chat-store.js). Pure logic is in chat-core.js and
// markdown.js.
import {
  addMessage, branchAt, chatContext, contextWindow, dropMessage, estimateTextTokens, goneFiles, groupChats, interruptReply, learnContext, overflowContext,
  phaseLabel, planCompaction, promptBudget, showVersion, steerAbortReason, streamText, titleFrom, toolOverhead, versionsOf, visibleMessages,
} from "./chat-core.js";
import * as store from "./chat-store.js";
import { attachmentAccept, chatRequestError } from "./attachments.js";
import { build, parse } from "./markdown.js";
import { SessionRequiredError, api, jsonRequest, modelGenerationSettings, runChat } from "./tools.js";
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
const fresh = (id = uuid()) => ({ id, title: "New chat", model: defaultModelId(), updated: Date.now(), all: [], messages: [] });

// --- state ----------------------------------------------------------------------

let conversations = [];
let persistent = false; // whether chats are saved on this device
let historyError = "";
const session = (() => {
  try {
    sessionStorage.getItem("");
    return sessionStorage;
  } catch {
    return null;
  }
})();
try {
  const loaded = await store.loadChats();
  conversations = loaded.chats;
  persistent = loaded.saving;
  if (loaded.unread) historyError = `${loaded.unread === 1 ? "One saved chat" : `${loaded.unread} saved chats`} could not be read. Nothing was removed.`;
} catch {
  // Nothing is saved over what is there: this visit's chats stay in this tab.
  historyError = "Your saved chats could not be opened, so chats from now on last until this tab closes. Nothing was removed. Reload to try again, or clear them in Settings.";
}
let active;
// The work of each chat this page follows, by the chat's id: {controller, answer} while a reply
// arrives, {controller, compactingSince} while "Compact" runs. It goes on when another chat is open.
const live = new Map();
const liveHere = () => live.get(active.id);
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
// Chat always budgets for the tool schemas and the system message.
const overheadOf = (c) => toolOverhead + estimateTextTokens(instructionsOf(c));
// The gateway's model metadata (for tools), loaded after the page.
let catalog = [];
const permissions = JSON.parse($("#chat-permissions").textContent || "[]");
const mediaUrls = [];

const uuidShape = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function select(id) {
  if (active && id !== active.id) {
    dropRead();
    dismissErrors();
    cancelDictation();
    draft = [];
    if (editing) {
      editing = null;
      input.value = "";
      $("[data-editing]").hidden = true;
    }
    if (persistent && !liveHere()) store.unloadFiles(active);
  }
  active = conversations.find((c) => c.id === id);
  // An empty chat isn't kept once it is left.
  conversations = conversations.filter((c) => c.messages.length || c === active);
  if (!active) {
    // The same id after a reload, so the unsent message is still this chat's.
    active = fresh(uuidShape.test(id) ? id : undefined);
    conversations.unshift(active);
  }
  openFiles(active);
  const url = new URL(location.href);
  url.searchParams.set("conversation", active.id);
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

let saidFull = false;
// Keeps a changed chat: on this device when saving is on, else in this tab, so that leaving Chat and
// coming back, or a phone reloading the tab, loses nothing.
async function save(c) {
  if (!c.messages.length) return;
  try {
    if (!persistent) store.saveTab(conversations.filter((x) => x.messages.length));
    else if (!(await store.saveChat(c)))
      showError("There was no room to save the files in this chat. The words are saved, but the files go when you leave this page.");
    saidFull = false;
  } catch {
    if (saidFull) return;
    saidFull = true;
    showError(persistent
      ? "This chat could not be saved: this browser may be out of space. Delete chats you don’t need, or export this one."
      : "This tab has no more room, so new messages here go when you leave the page.");
  }
}

// The unsent message survives leaving the page (this tab only).
const draftKey = store.draftKey();
function saveDraft() {
  try {
    if (input.value) session?.setItem(draftKey, JSON.stringify({ conversation: active.id, text: input.value }));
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

// The memory refusals (a model that can never fit; one that doesn't fit right now): a short
// sentence and what to do next. The gateway's own sentence, with its figures, is one tap away.
const refusals = {
  model_too_large: { title: "This model is too big for this computer", line: "It won’t fit even with everything else closed. A smaller one will." },
  insufficient_memory: { title: "Not enough free memory for this model", line: "Free memory from a loaded model or close other apps, then try again." },
};

// A retry while memory is settling would only be refused again, so it waits with the strip.
function holdRetry() {
  const retry = $("[data-refusal-retry]");
  if (!retry) return;
  const settling = !!$("[data-strip] .strip-settling");
  retry.disabled = settling;
  $("[data-refusal-wait]").hidden = !settling;
}
document.addEventListener("htmx:afterSettle", holdRetry);

function showFailure(e, retry) {
  const refusal = refusals[e.code];
  if (!refusal) return showError(e.message, retry);
  // "Too big" won't change with what's free, so it's for the card, not for the strip.
  strip.refused(e.code === "insufficient_memory" ? "Not enough memory for this model" : null, active?.model);
  const card = errorCard();
  const title = document.createElement("p");
  title.className = "font-semibold text-danger";
  title.textContent = refusal.title;
  const line = document.createElement("p");
  line.className = "text-sm";
  line.textContent = refusal.line;
  const why = document.createElement("details");
  why.className = "disclosure text-sm text-muted";
  const summary = document.createElement("summary");
  summary.textContent = "Why";
  const detail = document.createElement("p");
  detail.textContent = e.message;
  why.append(summary, detail);
  const actions = document.createElement("div");
  actions.className = "refusal-actions";
  actions.append(button("Choose a model", "btn btn-primary", openPicker));
  card.append(title, line, why);
  if (e.code === "insufficient_memory") {
    const wait = document.createElement("p");
    wait.className = "text-sm font-semibold";
    wait.dataset.refusalWait = "";
    wait.textContent = "Memory just freed, ready in a few seconds.";
    card.append(wait);
    actions.append(button("Try again", "btn btn-quiet", retry, { "data-refusal-retry": "" }));
  }
  actions.append(button("Dismiss", "btn btn-quiet", dismissErrors));
  card.append(actions);
  holdRetry();
  announce(`${refusal.title}. ${refusal.line}`);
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
  const hit = query && c.messages.find((m) => m.text.toLowerCase().includes(query));
  if (!hit) {
    line.textContent = oneLine(c.messages.at(-1)?.text ?? "");
    return line;
  }
  const text = oneLine(hit.text), at = text.toLowerCase().indexOf(query);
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
      !query || c.title.toLowerCase().includes(query) || c.messages.some((m) => m.text.toLowerCase().includes(query)));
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
    name.textContent = a.name;
    name.title = a.name;
    const size = document.createElement("span");
    size.className = "text-xs text-muted";
    size.textContent = a.gone ? "Not kept" : `${Math.max(1, Math.ceil(a.size / 1024))} KB`;
    info.append(name, size);
    li.append(info);
    if (remove) li.append(button("✕", "btn btn-quiet size-10 shrink-0 border-0 p-0", () => remove(a), { "aria-label": `Remove ${a.name}` }));
    ul.append(li);
  }
  return ul;
}

// artifactNode shows a tool call: its progress, its error, or the media it
// made. Media lives in this page only; history keeps text.
function artifactNode(a) {
  const section = document.createElement("section");
  section.className = "artifact";
  section.dataset.artifact = `${a.id}:${a.state}`;
  const title = document.createElement("h3");
  title.className = "text-sm font-semibold capitalize";
  title.textContent = a.label.replaceAll("_", " ");
  section.append(title);
  if (a.state !== "complete") {
    const p = document.createElement("p");
    p.className = `text-sm ${a.state === "error" ? "text-danger" : "working text-muted"}`;
    p.textContent = a.detail;
    section.append(p);
    return section;
  }
  const media = a.media;
  if (media.kind === "image") {
    const img = document.createElement("img");
    img.src = media.url;
    img.alt = "Generated from your prompt";
    img.className = "max-h-[60dvh] w-auto max-w-full rounded-xl";
    section.append(img);
  } else {
    const player = document.createElement(media.kind);
    player.controls = true;
    player.src = media.url;
    player.className = "w-full max-w-full rounded-xl";
    if (media.kind === "video") {
      player.playsInline = true;
      player.preload = "metadata";
      player.setAttribute("aria-label", "Generated video");
      player.addEventListener("error", () => {
        const note = document.createElement("p");
        note.setAttribute("role", "status");
        note.className = "text-sm text-muted";
        note.textContent = "This browser could not play the video. Download the MP4 to play it in another player.";
        player.after(note);
      }, { once: true });
    }
    section.append(player);
  }
  const download = document.createElement("a");
  download.href = media.url;
  download.download = `localbase.${media.kind === "image" ? "png" : media.kind === "audio" ? "wav" : media.format}`;
  download.className = "md-copy";
  download.textContent = `Download ${media.kind}`;
  section.append(download);
  return section;
}

function messageNode(m) {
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
  if (m.reasoning) {
    const details = document.createElement("details");
    details.className = "reasoning";
    const summary = document.createElement("summary");
    summary.textContent = "Reasoning";
    const body = document.createElement("div");
    body.className = "whitespace-pre-wrap wrap-anywhere text-sm text-muted";
    body.textContent = m.reasoning;
    details.append(summary, body);
    article.append(details);
  }
  const body = document.createElement("div");
  body.className = "reply";
  body.append(...build(parse(m.text), codeBlock));
  article.append(body);
  for (const a of m.artifacts ?? []) article.append(artifactNode(a));
  if (m.pending) {
    // Before the first word arrives, its place.
    if (!m.text) {
      const place = document.createElement("div");
      place.className = "reply-place";
      place.setAttribute("aria-hidden", "true");
      place.innerHTML = '<i class="skeleton"></i><i class="skeleton"></i><i class="skeleton"></i>';
      article.append(place);
    }
    const working = document.createElement("p");
    working.className = "working text-sm text-muted empty:hidden";
    working.dataset.working = "";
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
    if (m.text) actions.append(copyIcon(() => m.text, "Copy reply"));
    // Another answer to the same message, on the newest reply only.
    if (!liveHere() && m === active.messages.at(-1))
      actions.append(iconButton("Try again", "Try again for this reply", () => retry(active)));
    if (m.text) actions.append(iconButton("Continue in a new chat", "Continue in a new chat", () => continueInNew(m)));
    if (!m.text && !m.interrupted && !m.reasoning) {
      const none = document.createElement("span");
      none.className = "text-sm text-muted";
      none.textContent = waiting.has(active.id) ? "The reply is arriving in another tab, or is next in line." : "No response received.";
      actions.append(none);
    }
    actions.prepend(...versionNav(m, "reply"));
    article.append(actions);
  }
  return article;
}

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

// dividerNode marks where the compacted prefix ends.
function dividerNode(c) {
  const count = `${c.count} earlier message${c.count === 1 ? "" : "s"}`;
  const details = document.createElement("details");
  details.className = "compaction";
  const summary = document.createElement("summary");
  summary.textContent = c.method === "summary" ? `Earlier messages compacted · ${count}` : `Earlier messages dropped from context · ${count}`;
  const body = document.createElement("div");
  body.className = "grid gap-2 pt-2 text-sm";
  const note = (text) => {
    const p = document.createElement("p");
    p.className = "text-muted";
    p.textContent = text;
    return p;
  };
  if (c.method === "dropped") body.append(note("Summarization failed, so these messages are no longer sent to the model. They are still shown above."));
  if (c.summary) {
    const p = document.createElement("p");
    p.className = "whitespace-pre-wrap wrap-anywhere";
    p.textContent = c.summary;
    body.append(p);
  }
  if (c.method === "summary") body.append(note("The model sees this summary instead of the messages above."));
  details.append(summary, body);
  return details;
}

function compactingNode(since) {
  const p = document.createElement("p");
  p.className = "working text-sm text-muted";
  p.dataset.compacting = "";
  p.textContent = phaseLabel("compacting", (Date.now() - since) / 1000);
  return p;
}

function render(toEnd = true) {
  $("#chat-title").textContent = active.title;
  $("[data-rename]").disabled = $("[data-chat-menu]").disabled = !active.messages.length;
  // A chat's name reaches the browser's history, so only for someone who chose to keep chats here.
  document.title = `${persistent && active.messages.length ? active.title : "Chat"} · LocalBase`;
  renderModel();
  renderDraft();
  const nodes = [];
  for (const m of active.messages) {
    nodes.push(messageNode(m));
    if (active.compaction?.through === m.id) nodes.push(dividerNode(active.compaction));
  }
  const since = liveHere()?.compactingSince;
  if (since) nodes.push(compactingNode(since));
  list.replaceChildren(...nodes);
  empty.hidden = active.messages.length > 0;
  renderConversations();
  if (toEnd) scrollToEnd();
}

function rerenderMessage(m) {
  const old = list.querySelector(`article[data-id="${CSS.escape(m.id)}"]`);
  const next = messageNode(m);
  // Keep finished media players (and their playback) across re-renders.
  if (old)
    for (const section of next.querySelectorAll("[data-artifact$=\":complete\"]")) {
      const kept = old.querySelector(`[data-artifact="${CSS.escape(section.dataset.artifact)}"]`);
      if (kept) section.replaceWith(kept);
    }
  if (old) old.replaceWith(next);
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
  const steerable = !!work?.answer && !!input.value.trim();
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

async function apiError(response) {
  if (response.status === 401) return "Your session ended. Reload the page to sign in again.";
  try {
    const body = await response.json();
    if (body?.error?.message) return body.error.message;
  } catch {}
  return `The gateway answered ${response.status}.`;
}

const compact = async (options) => (await import("./chat-compact.js")).compact(options);

// post sends a chat-completions request as the signed-in person.
const post = (body, signal) => api("/v1/chat/completions", jsonRequest(body, signal));

const dropWarning = (error) => `Couldn’t summarize earlier messages (${error}); they were dropped from the model’s context.`;

async function openPicker() {
  const { openPicker: open } = await import("./chat-picker.js");
  open({
    models,
    chosen: active.model,
    choose(id) {
      active.model = id;
      strip.refused(null);
      picked.add(active.id);
      dropRead();
      save(active);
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
const saidGone = new Set(); // chats whose missing files were mentioned
function showEditing() {
  $("[data-editing]").hidden = !editing;
}
function startEdit(m) {
  if (liveHere()) return;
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
function cancelEdit() {
  if (!editing) return;
  editing = null;
  input.value = "";
  draft = [];
  saveDraft();
  renderDraft();
  grow();
  updateSend();
  showEditing();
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
  await filesReady;
  if (chat !== active) return false;
  const work = liveHere();
  if (work && !work.answer) return false;
  if (!work && tooMany()) return false;
  errorBox.replaceChildren();
  const model = readyModel(active);
  if (!model) return false;
  const conversation = active;
  const user = { id: uuid(), role: "user", text, ...(draft.length ? { attachments: draft } : {}) };
  const replaced = editing ? conversation.messages.indexOf(editing) : -1;
  let problem;
  try {
    problem = chatRequestError([...(replaced < 0 ? conversation.messages : conversation.messages.slice(0, replaced)), user], model);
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
  showEditing();
  if (!conversation.all.length) conversation.title = text ? titleFrom(text) : "Attachments";
  const gone = conversation.messages.flatMap(goneFiles).length;
  if (gone && !saidGone.has(conversation.id)) {
    saidGone.add(conversation.id);
    warn(`The model can’t see ${gone === 1 ? "a file" : "files"} from earlier in this chat, so it answers without ${gone === 1 ? "it" : "them"}.`);
  }
  addMessage(conversation, user);
  used(conversation);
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
  $("[data-composer-note]").textContent = reading ? "Reading files…" : dictationNote;
  if (dictateButton) dictateButton.disabled = !canChat || !!liveHere();
}

const cancelDictation = () => dictation?.cancel();

dictateButton?.addEventListener("click", async () => {
  dictation ??= (await import("./chat-dictation.js")).dictation({
    input, showError, announce, apiError,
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
  if (!files.length || !canChat || !model || reading) return;
  if (liveHere()) return showError("Files can be added once this reply has finished.");
  const mine = (reading = new AbortController());
  renderDraft();
  try {
    // Every file of the chat is sent with each message, so they all count toward its limit.
    const retained = active.messages.flatMap((m) => (m.attachments ?? []).filter((a) => !a.gone));
    const { progressLine, readAttachments } = await import("./chat-files.js");
    const onProgress = progressLine($("[data-composer-note]"), () => {
      mine.abort();
      input.focus();
    });
    const { added, notes } = await readAttachments(files, model, draft, { retained, signal: mine.signal, onProgress });
    if (mine !== reading) return;
    draft = [...draft, ...added];
    errorBox.replaceChildren();
    announce(`Attached ${added.map((a) => a.name).join(", ")}`);
    for (const note of notes) warn(note);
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

/** Gets the reply to a chat's last message. `instead` is the earlier version it stands beside. */
async function reply(conversation, model, instead) {
  const history = [...conversation.messages];
  const answer = { id: uuid(), role: "assistant", text: "", pending: true };
  addMessage(conversation, answer);
  save(conversation);
  const controller = new AbortController();
  const work = { controller, answer };
  live.set(conversation.id, work);
  navigator.locks.request(lockName(answer), () => work.over || new Promise((done) => (work.done = done)));
  let phase = { name: "waiting", since: Date.now() };
  const paintPhase = () => {
    // Once words are arriving there is nothing to wait for, and saying so would be wrong.
    answer.pendingText = phase.name !== "compacting" && answer.text ? "" : phaseLabel(phase.name, (Date.now() - phase.since) / 1000);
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
  const tick = setInterval(paintPhase, 1000);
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
  const compactHistory = async (context, force) => {
    const plan = planCompaction({ messages: history, compaction, budget: promptBudget(context, modelGenerationSettings(conversation.settings ?? {}, model.id).llm.max_tokens), overhead: overheadOf(conversation), force });
    if (!plan) return false;
    setPhase("compacting");
    const result = await compact({ model, messages: history, compaction, ...plan, context, signal: controller.signal, post });
    compaction = conversation.compaction = result.compaction;
    save(conversation);
    if (conversation === active) render();
    if (result.error && conversation === active) warn(dropWarning(result.error));
    setPhase("waiting");
    return true;
  };
  let outcome = "Reply finished";
  // With detached runs the reply keeps going on the gateway when this page
  // goes away, and a returning page re-attaches (reattach). Stop cancels it.
  const detached = await runs.supported();
  let ended = null;
  const runPost = (body, signal) => runs.response({
    create: { route: "chat/completions", body, place: placeOf(conversation, answer) },
    signal,
    onEnd: (run) => {
      ended = run;
      runs.dismiss(run.id).catch(() => {});
    },
  });
  try {
    await compactHistory(contextWindow(storage, model), false);
    let streamed = false;
    // The gateway's metadata for this model (tool calling); without it the
    // reply is plain text.
    const full = catalog.find((m) => m.id === model.id) ?? { id: model.id, catalog: { features: [], capabilityResolution: null } };
    const chat = () => runChat({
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
        const isFirst = !answer.text;
        answer.text += t;
        if (isFirst) paintPhase();
        update();
      },
      reasoning: (t) => {
        streamed = true;
        if (phase.name !== "thinking") setPhase("thinking");
        answer.reasoning = (answer.reasoning ?? "") + t;
        update();
      },
      artifact: (a) => {
        answer.artifacts = [...(answer.artifacts ?? []).filter((x) => x.id !== a.id), a];
        if (a.state !== "working") announce(a.state === "error" ? `${a.label.replaceAll("_", " ")} failed: ${a.detail}` : `${a.label.replaceAll("_", " ")} finished`);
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
      const size = e instanceof Error && !streamed && !controller.signal.aborted ? overflowContext(e.message) : null;
      if (!size) throw e;
      learnContext(storage, model.id, size);
      if (!(await compactHistory(size, true))) throw e;
      protocol = await chat();
    }
    answer.protocol = protocol;
  } catch (e) {
    if (controller.signal.aborted) {
      const steered = controller.signal.reason === steerAbortReason;
      Object.assign(answer, interruptReply(answer, steered ? "Interrupted" : "Stopped"));
      delete answer.protocol;
      outcome = steered ? "" : "Stopped";
      if (!steered && instead && isEmpty(answer)) dropMessage(conversation, answer, instead);
    } else {
      outcome = "Reply failed";
      const message = e instanceof TypeError ? "LocalBase couldn’t be reached. Check the connection and retry." : e.message;
      if (isEmpty(answer)) dropMessage(conversation, answer, instead);
      else answer.interrupted = true;
      // A session that ended (here or at the edge) needs a reload, not a retry.
      queueMicrotask(() => fail(conversation, () => e instanceof SessionRequiredError
        ? showError(message, () => location.reload(), "Reload")
        : ended?.status === "interrupted" && answer.text
          ? showError(message, () => continueReply(conversation), "Continue")
          : answer.text
            // The reply is still there, with its own Try again; this only says what happened.
            ? showError(refusals[e.code] ? message : "The reply stopped before it finished.")
            : showFailure(e, () => retry(conversation))));
    }
  } finally {
    clearInterval(tick);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    delete answer.pending;
    delete answer.pendingText;
    settle(conversation, work);
    if (outcome === "Reply finished" && conversation === active) offerSaving();
    if (outcome && (outcome !== "Reply failed" || conversation !== active)) announce(conversation === active ? outcome : `${outcome} in ${conversation.title}`);
    // Pick up model changes made elsewhere after each send.
    loadCatalog();
  }
}

/** Turns saving on, with the chats of this tab. */
async function keepChats() {
  try {
    await (await import("./chat-saving.js")).startSaving(conversations.filter((c) => c.messages.length));
    persistent = true;
    render();
    announce("Chats are kept on this device. You can change that in Settings.");
  } catch {
    showError("Chats could not be saved here. Your browser may be out of space, or may not allow it.");
  }
}

// Said once, after a first reply: that chats go with the tab, and how to keep them.
function offerSaving() {
  if (persistent || historyError || !store.offerOnce()) return;
  const card = warn("This chat goes when you close this tab. Keep chats and their files on this device? They stay in this browser and never leave it.", "Not now");
  card.append(button("Keep chats on this device", "btn btn-primary", () => {
    card.remove();
    keepChats();
  }));
}

const isEmpty = (answer) => !answer.text && !answer.reasoning && !answer.artifacts?.length;

/** The work of a chat has ended. A message that steered it may have started the next already. */
function settle(conversation, work) {
  work.over = true;
  work.done?.();
  if (live.get(conversation.id) === work) live.delete(conversation.id);
  save(conversation);
  if (conversation === active) {
    setBusy();
    render(follow);
  } else {
    if (persistent && !live.has(conversation.id)) store.unloadFiles(conversation);
    renderConversations();
  }
}

// Where a run's "Generating…" pill returns to, and what re-attaching fills.
function placeOf(conversation, answer) {
  return { href: `/app/chat?conversation=${conversation.id}`, label: conversation.title, conversation: conversation.id, answer: answer.id };
}

// A reply stopped by the gateway (restart, memory, time limit) keeps its
// text; Continue asks for the rest as a new turn.
function continueReply(conversation) {
  if (liveHere() || conversation !== active) return;
  errorBox.replaceChildren();
  send("Continue from where you stopped.");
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
  const lost = found.flatMap((run) => {
    const chat = conversations.find((c) => c.id === run.place?.conversation);
    const answer = chat?.all.find((m) => m.id === run.place.answer);
    return answer && !collected.has(answer.id) && !live.has(chat.id) ? [{ run, chat, answer }] : [];
  });
  waiting.clear();
  for (const { run, chat, answer } of lost.toSorted((x, y) => (y.chat === active) - (x.chat === active))) {
    if (live.has(chat.id)) continue;
    if (live.size < maxLive) reattach(run, chat, answer);
    else if (runs.ACTIVE.has(run.status)) waiting.add(chat.id);
  }
  renderConversations();
}

// Follows a reply again, replaying it from the start into its message. Earlier tool rounds of that
// reply are not replayed.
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
  if (!mine) {
    live.delete(conversation.id);
    waiting.add(conversation.id);
    setBusy();
    return render(follow);
  }
  const before = answer.text;
  Object.assign(answer, { text: "", pending: true, pendingText: "Reconnecting…" });
  delete answer.reasoning;
  delete answer.interrupted;
  if (conversation === active) render();
  else renderConversations();
  setBusy();
  let ended = null;
  let frame = 0;
  const update = () => {
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (conversation === active) rerenderMessage(answer);
    });
  };
  try {
    const response = await runs.response({ id: run.id, after: "", signal: controller.signal, onEnd: (last) => (ended = last) });
    await streamText(response, (t) => {
      answer.text += t;
      update();
    }, (t) => {
      answer.reasoning = (answer.reasoning ?? "") + t;
      update();
    });
    announce(conversation === active ? "Reply finished" : `Reply finished in ${conversation.title}`);
  } catch (e) {
    if (controller.signal.aborted) {
      Object.assign(answer, interruptReply(answer, "Stopped"));
      announce("Stopped");
    } else {
      answer.interrupted = true;
      // The replay broke off before it reached what was here already.
      if (before.startsWith(answer.text)) answer.text = before;
      fail(conversation, () => ended?.status === "interrupted" && answer.text
        ? showError(e.message, () => continueReply(conversation), "Continue")
        : showFailure(e, () => retry(conversation)));
    }
  } finally {
    if (frame) cancelAnimationFrame(frame);
    delete answer.pending;
    delete answer.pendingText;
    settle(conversation, work);
    if (ended) {
      collected.add(answer.id);
      runs.dismiss(run.id).catch(() => {});
      if (waiting.size) collect();
    }
  }
}

/** A new chat with this one's words and files up to a reply, so another direction leaves it as it is. */
async function continueInNew(last) {
  await filesReady;
  const from = active;
  const kept = from.messages.slice(0, from.messages.indexOf(last) + 1);
  const { model, instructions, settings, compaction } = from;
  const title = `${from.title.replace(/ \(continued\)$/, "").slice(0, 48)} (continued)`;
  const chat = { ...fresh(), title, model, instructions, settings, ...(kept.some((m) => m.id === compaction?.through) ? { compaction } : {}) };
  for (const { pick, ...m } of kept)
    addMessage(chat, { ...m, ...(m.attachments ? { attachments: m.attachments.map(({ stored, ...a }) => ({ ...a, id: uuid() })) } : {}) });
  conversations.unshift(chat);
  save(chat);
  open(chat.id);
  input.focus();
  announce("Continuing in a new chat");
}

/** Another answer to the last message. The one there is stays, as an earlier version. */
async function retry(conversation) {
  await filesReady;
  if (liveHere() || conversation !== active || tooMany()) return;
  errorBox.replaceChildren();
  const model = readyModel(conversation);
  if (!model) return;
  const last = conversation.messages.at(-1);
  const old = last?.role === "assistant" ? last : undefined;
  if (old) branchAt(conversation, old);
  used(conversation);
  reply(conversation, model, old);
}

// compactNow folds all but the newest turn into a summary on request.
async function compactNow() {
  if (liveHere()) return;
  const conversation = active;
  const model = readyModel(conversation);
  if (!model) return;
  const context = contextWindow(storage, model);
  let plan;
  try {
    plan = planCompaction({ messages: conversation.messages, compaction: conversation.compaction, budget: promptBudget(context, modelGenerationSettings(conversation.settings ?? {}, model.id).llm.max_tokens), overhead: overheadOf(conversation), force: true });
  } catch (e) {
    showError(e.message);
    return;
  }
  if (!plan) return;
  const controller = new AbortController();
  const work = { controller, compactingSince: Date.now() };
  live.set(conversation.id, work);
  errorBox.replaceChildren();
  setBusy();
  render();
  announce(phaseLabel("compacting", 0));
  const tick = setInterval(() => {
    const node = $("[data-compacting]", list);
    if (node && conversation === active) node.textContent = phaseLabel("compacting", (Date.now() - work.compactingSince) / 1000);
  }, 1000);
  try {
    const result = await compact({ model, messages: conversation.messages, compaction: conversation.compaction, ...plan, context, signal: controller.signal, post });
    conversation.compaction = result.compaction;
    if (result.error) fail(conversation, () => warn(dropWarning(result.error)));
    else announce("Earlier messages compacted");
  } catch (e) {
    if (!controller.signal.aborted) fail(conversation, () => showError(e instanceof Error ? e.message : "Compaction failed."));
    else announce("Stopped");
  } finally {
    clearInterval(tick);
    settle(conversation, work);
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
    input.value = "";
    saveDraft();
    grow();
    updateSend();
    input.focus();
  }
});

stopButton.addEventListener("click", () => {
  liveHere()?.controller.abort();
  input.focus();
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
  else if (liveHere()) liveHere().controller.abort();
  else return;
  e.preventDefault();
});
function grow() {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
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
    save(c);
    renderConversations();
    announce(`${c.pinned ? "Pinned" : "Unpinned"} ${c.title}`);
  },
  compact: () => compactNow(),
  rename(c, name) {
    c.title = name;
    save(c);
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
  if (persistent) store.deleteChat(c.id).catch(() => showError("This chat could not be deleted from this device. Reload the page and try again."));
  else store.saveTab(conversations.filter((x) => x.messages.length));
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
    if (active.messages.length) select("");
    // A reused empty conversation follows the default unless the person chose.
    if (!active.messages.length && !picked.has(active.id)) active.model = defaultModelId();
    errorBox.replaceChildren();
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
// Another tab changed the saved chats. A chat with a reply arriving here is this tab's until that ends.
store.onOtherTab(async (news) => {
  const busy = (id) => live.has(id);
  waiting.delete(news.changed);
  if (news.saving && !persistent) {
    persistent = true;
    for (const c of conversations) save(c);
  }
  if (news.cleared) {
    persistent = false;
    conversations = conversations.filter((c) => busy(c.id));
    if (!conversations.includes(active)) select("");
  }
  if (news.deleted && !busy(news.deleted)) {
    conversations = conversations.filter((c) => c.id !== news.deleted);
    if (!conversations.includes(active)) select("");
  }
  if (news.changed && persistent && !busy(news.changed)) {
    const theirs = await store.readChat(news.changed).catch(() => undefined);
    if (!theirs || busy(theirs.id)) return;
    const mine = conversations.find((c) => c.id === theirs.id);
    // The same object, so whatever holds the chat goes on holding it.
    if (!mine) conversations.push(theirs);
    else if (store.adopt(mine, theirs)) save(mine);
    conversations.sort((a, b) => b.updated - a.updated);
    if (mine && mine === active) openFiles(active);
  }
  render();
});

// --- generation controls ----------------------------------------------------------

// In the composer, and in the picker for screens too narrow for it there.
for (const opener of $$("[data-open-generation]")) opener.addEventListener("click", async () => {
  if (picker.open) picker.close();
  const chat = active;
  let pause;
  const changed = () => {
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
  } catch {
    // Tools stay off; the next page load tries again.
  }
}

// --- start --------------------------------------------------------------------------

select(new URLSearchParams(location.search).get("conversation") ?? "");
render();
restoreDraft();
grow();
collect();
// A phone that suspended this tab may have missed the end of a reply.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) collect();
});
if (canChat) loadCatalog();
if (historyError) showError(historyError);
if (canChat && matchMedia("(pointer: fine)").matches) input.focus();
