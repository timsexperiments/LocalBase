// Where chats are kept in this browser, for each person apart. While saving is on: IndexedDB, one
// record for each chat and one for each attached file. While it is off: this tab only (sessionStorage,
// text only). Everything read back is checked, because a backup or another version may have written it.
import { pathTo, showVersion } from "./chat-core.js";
import { personKey } from "./person.js";

/** The version of a stored chat, and of a backup. */
export const FORMAT = 3;
const reasoningLimit = 20_000;
export const instructionsLimit = 8000;
const isString = (v) => typeof v === "string";
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const pick = (o, keys) => Object.fromEntries(keys.flatMap((k) => (o[k] === undefined || o[k] === false ? [] : [[k, o[k]]])));

export const keys = () => {
  const person = personKey();
  return {
    saving: `localbase.chat.saving.v${FORMAT}.${person}`,
    tab: `localbase.chat.tab.v${FORMAT}.${person}`,
    instructions: `localbase.chat.instructions.v1.${person}`,
    offered: `localbase.chat.offered.v1.${person}`,
    database: `localbase.chats.${person}`,
    // Before IndexedDB: up to 30 chats as one list, in localStorage while saving was on, else in the tab.
    old: `localbase.chat.history.v2.${person}`,
  };
};
export const draftKey = () => `localbase.chat.draft.v2.${personKey()}`;

// --- the stored form --------------------------------------------------------------

const unreadable = () => {
  throw new Error("This saved chat could not be read.");
};

function parseFileRef(a) {
  if (!isObject(a) || !isString(a.id) || !isString(a.name) || !["image", "text"].includes(a.kind) || !(a.size >= 0)) unreadable();
  return { id: a.id, name: a.name, kind: a.kind, size: a.size };
}

function parseMessage(m, before) {
  if (!isObject(m) || !isString(m.id) || !["user", "assistant"].includes(m.role) || !isString(m.text)) unreadable();
  const message = { id: m.id, role: m.role, text: m.text, parent: m.parent === undefined ? (before.at(-1)?.id ?? null) : m.parent };
  // A parent always comes first, so no chat can loop.
  if (before.some(({ id }) => id === m.id) || (message.parent !== null && !before.some(({ id }) => id === message.parent))) unreadable();
  if (isString(m.pick)) message.pick = m.pick;
  if (m.interrupted === true) message.interrupted = true;
  if (m.attachmentsMissing === true) message.attachmentsMissing = true;
  if (isString(m.reasoning)) message.reasoning = m.reasoning.slice(0, reasoningLimit + 1);
  if (m.attachments !== undefined) {
    if (!Array.isArray(m.attachments)) unreadable();
    message.attachments = m.attachments.map(parseFileRef);
  }
  return message;
}

const settingRanges = {
  temperature: [0, 2], max_tokens: [1, Infinity], seed: [0, 2147483647], steps: [1, 150], cfg_scale: [0, 30], lora_strength: [0, 10],
  size: 32, voice: 256, negative_prompt: 16384,
};
/** A chat's settings, for each model and kind of work: known fields in their range, and nothing else. */
function parseSettings(value) {
  const inRange = ([field, v]) => {
    const range = Object.hasOwn(settingRanges, field) && settingRanges[field];
    return Array.isArray(range) ? typeof v === "number" && v >= range[0] && v <= range[1] : range && isString(v) && v.length <= range;
  };
  const fields = (kind) => Object.fromEntries(Object.entries(isObject(kind) ? kind : {}).filter(inRange));
  return Object.fromEntries(Object.entries(value).filter(([, kinds]) => isObject(kinds)).map(([model, kinds]) =>
    [model, Object.fromEntries(["llm", "image", "video", "tts"].map((kind) => [kind, fields(kinds[kind])]))]));
}

/** Checks a stored chat, this version's or the one before; unknown fields go, and anything wrong throws. */
export function parseChat(c, updated = 0) {
  if (!isObject(c) || !isString(c.id) || !c.id || !isString(c.title) || !isString(c.model) || !Array.isArray(c.messages) || c.v > FORMAT) unreadable();
  const all = [];
  for (const m of c.messages) all.push(parseMessage(m, all));
  const chat = {
    id: c.id, title: c.title.slice(0, 120), model: c.model,
    updated: Number.isFinite(c.updated) ? c.updated : updated,
    all, messages: pathTo(all, all.find(({ id }) => id === c.leaf) ?? all.at(-1)),
  };
  if (c.pinned === true) chat.pinned = true;
  if (isString(c.instructions) && c.instructions.trim()) chat.instructions = c.instructions.slice(0, instructionsLimit);
  if (isObject(c.settings)) chat.settings = parseSettings(c.settings);
  const k = c.compaction;
  if (k !== undefined) {
    if (!isObject(k) || !isString(k.through) || !isString(k.summary) || !["summary", "dropped"].includes(k.method) || !Number.isInteger(k.count) || k.count < 0) unreadable();
    chat.compaction = { through: k.through, summary: k.summary, method: k.method, count: k.count };
  }
  return chat;
}

/** The stored form: text, and which files it had. Not the files, made media or credentials. */
export function storedChat(c) {
  return {
    v: FORMAT,
    ...pick(c, ["id", "title", "model", "updated", "pinned", "instructions", "settings", "compaction"]),
    leaf: c.messages.at(-1)?.id,
    messages: c.all.map((m) => ({
      ...pick(m, ["id", "role", "text", "parent", "pick", "interrupted", "attachmentsMissing"]),
      ...(m.attachments?.length ? { attachments: m.attachments.map(parseFileRef) } : {}),
      ...(m.reasoning ? { reasoning: m.reasoning.length > reasoningLimit ? `${m.reasoning.slice(0, reasoningLimit)}…` : m.reasoning } : {}),
    })),
  };
}

/** The list that was kept before: newest first, with no dates, so the order is all there is to keep. */
export function parseOldHistory(raw) {
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) unreadable();
  return list.map((c, i) => parseChat(c, list.length - i));
}

/** Two copies of one chat: the one used last, or else `a`, with every message either has. */
export function mergeChats(a, b) {
  const [newer, older] = b.updated > a.updated ? [b, a] : [a, b];
  const others = new Map(older.all.map((m) => [m.id, m]));
  // A reply that has arrived in one copy may still be empty in the other.
  const all = newer.all.map((m) => {
    const other = others.get(m.id);
    others.delete(m.id);
    return m.text ? m : (other ?? m);
  });
  // One that never came, and was taken out of the newer copy, stays out.
  const came = (m) => m.role === "user" || m.text || m.reasoning || older.all.some(({ parent }) => parent === m.id);
  const merged = { ...newer, all: [...all, ...[...others.values()].filter(came)] };
  merged.messages = newer.messages.map(({ id }) => merged.all.find((m) => m.id === id));
  if (merged.messages.length) showVersion(merged, merged.messages.at(-1));
  return merged;
}

/** Brings a chat up to date with the copy another tab saved. True when that copy lacks a message this one has. */
export function adopt(mine, theirs) {
  const merged = mergeChats(theirs, mine);
  // The messages here stay the same objects: they hold files and pictures that aren't stored with them.
  const here = new Map(mine.all.map((m) => [m.id, m]));
  const own = (m) => {
    const held = here.get(m.id);
    return held ? Object.assign(held, m, { interrupted: m.interrupted, attachments: held.attachments ?? m.attachments }) : m;
  };
  for (const key of ["pinned", "instructions", "settings", "compaction"]) delete mine[key];
  Object.assign(mine, merged, { all: merged.all.map(own), messages: merged.messages.map(own) });
  return mine.all.length > theirs.all.length;
}

const imageData = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** A stored file: what a message names, whose chat it is in, and its content. */
export function parseFile(f) {
  const ref = parseFileRef(f);
  if (!isString(f.chat) || !isString(f.data) || (ref.kind === "image" && !imageData.test(f.data))) unreadable();
  return { ...ref, chat: f.chat, data: f.data };
}
const dataOf = (a) => (a.kind === "image" ? a.url : a.text);
/** Every file of a chat, in any version of it, once each. */
const filesOf = (c) => [...new Map(c.all.flatMap((m) => m.attachments ?? []).map((a) => [a.id, a])).values()];

// --- the database -------------------------------------------------------------------

const openWaitMs = 5000;
let opened;
function database() {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(keys().database, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("chats", { keyPath: "id" });
      request.result.createObjectStore("files", { keyPath: "id" }).createIndex("chat", "chat");
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    // A browser can leave this unanswered; the page must not wait for ever.
    setTimeout(() => reject(new Error("The browser didn’t open its storage.")), openWaitMs);
  });
  // A failure is not remembered: the next try may work.
  opened.catch(() => (opened = undefined));
  return opened;
}

/** One transaction over both stores: all of it is kept, or none. */
export async function transact(mode, work) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const t = db.transaction(["chats", "files"], mode);
    const got = work(t.objectStore("chats"), t.objectStore("files"));
    t.oncomplete = () => resolve(got?.result);
    t.onabort = t.onerror = () => reject(t.error ?? new Error("The browser stopped the write."));
  });
}

export const putAll = (list) => transact("readwrite", (chats, files) => {
  for (const { chat, files: added = [] } of list) {
    chats.put(storedChat(chat));
    for (const f of added) files.put(f);
  }
});

const newFiles = (c) => filesOf(c).filter((a) => !a.stored && dataOf(a) !== undefined);

/**
 * Keeps a chat and its new files. If the files don't fit, the words are kept without them, and it
 * resolves to false.
 */
export async function saveChat(chat) {
  const fresh = newFiles(chat);
  const files = fresh.map((a) => ({ ...parseFileRef(a), chat: chat.id, data: dataOf(a) }));
  try {
    await putAll([{ chat, files }]);
  } catch (error) {
    if (!files.length) throw error;
    await putAll([{ chat }]);
    tell({ changed: chat.id });
    return false;
  }
  for (const a of fresh) a.stored = true;
  tell({ changed: chat.id });
  return true;
}

export async function deleteChat(id) {
  await transact("readwrite", (chats, files) => {
    chats.delete(id);
    files.index("chat").openKeyCursor(IDBKeyRange.only(id)).onsuccess = ({ target: { result: cursor } }) => {
      if (!cursor) return;
      files.delete(cursor.primaryKey);
      cursor.continue();
    };
  });
  tell({ deleted: id });
}

/** One saved chat as it is now, or undefined. */
export async function readChat(id) {
  const stored = await transact("readonly", (chats) => chats.get(id));
  return stored && parseChat(stored);
}

/** Gives a chat's messages the files they name; one that isn't kept is marked gone. */
export async function loadFiles(chat) {
  const wanted = chat.all.flatMap((m) => m.attachments ?? []).filter((a) => dataOf(a) === undefined && !a.gone);
  if (!wanted.length) return;
  const files = saving() ? await transact("readonly", (_, stored) => stored.index("chat").getAll(chat.id)).catch(() => []) : [];
  const kept = new Map(files.map((f) => [f.id, f]));
  for (const a of wanted) {
    const file = kept.get(a.id);
    if (!file) a.gone = true;
    else Object.assign(a, { stored: true, [a.kind === "image" ? "url" : "text"]: file.data });
  }
}

/** Lets go of file contents that can be read again. */
export function unloadFiles(chat) {
  for (const m of chat.all) for (const a of m.attachments ?? []) if (a.stored) delete a[a.kind === "image" ? "url" : "text"];
}

// --- saving on and off --------------------------------------------------------------

/** Whether this person chose to keep chats here. Throws where storage is blocked. */
export function saving() {
  const { saving: on, old } = keys();
  return localStorage.getItem(on) !== null || localStorage.getItem(old) !== null;
}

export function tabChats() {
  const { tab, old } = keys();
  const raw = sessionStorage.getItem(tab);
  if (raw !== null) return JSON.parse(raw).map((c) => parseChat(c));
  const before = sessionStorage.getItem(old);
  return before === null ? [] : parseOldHistory(before);
}

/** The chats to show, last used first: {chats, saving, unread}. unread counts saved ones left alone because they can't be read. */
export async function loadChats() {
  let on = false;
  try {
    on = saving();
  } catch {
    // Storage is blocked: chats last as long as the page.
  }
  const chats = [];
  let unread = 0;
  if (on) {
    if (localStorage.getItem(keys().old) !== null) await (await import("./chat-saving.js")).migrate();
    for (const c of await transact("readonly", (stored) => stored.getAll())) {
      try {
        chats.push(parseChat(c));
      } catch {
        unread++;
      }
    }
  } else {
    try {
      chats.push(...tabChats());
    } catch {
      // The tab's own copy: nothing else has it, and nothing can be done with it.
    }
  }
  return { chats: chats.sort((a, b) => b.updated - a.updated), saving: on, unread };
}

/** What a chat without instructions of its own uses. */
export function defaultInstructions() {
  try {
    return localStorage.getItem(keys().instructions) ?? "";
  } catch {
    return "";
  }
}
export function setDefaultInstructions(text) {
  if (text.trim()) localStorage.setItem(keys().instructions, text);
  else localStorage.removeItem(keys().instructions);
}

/** Whether to offer saving now: once for each person on this browser. */
export function offerOnce() {
  try {
    const { offered } = keys();
    if (localStorage.getItem(offered) !== null) return false;
    localStorage.setItem(offered, "1");
    return true;
  } catch {
    return false; // Storage is blocked: there is nothing to offer.
  }
}

/** Keeps every chat in this tab. Throws when the tab has no room. */
export function saveTab(chats) {
  const { tab, old } = keys();
  sessionStorage.setItem(tab, JSON.stringify(chats.map(storedChat)));
  sessionStorage.removeItem(old);
}

// --- other tabs -----------------------------------------------------------------------

let channel;
const bus = () => (channel ??= new BroadcastChannel(keys().database));
export function tell(news) {
  bus().postMessage(news);
}
/** Calls back when another tab changes the saved chats: {changed: id}, {deleted: id}, {saving} or {cleared}. */
export function onOtherTab(listen) {
  bus().addEventListener("message", ({ data }) => listen(data));
}
