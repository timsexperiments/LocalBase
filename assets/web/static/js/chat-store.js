// Where chats are kept in this browser, for each person apart. The database holds the chats, their
// files, whether the person chose to keep chats here, and which chats were removed, so one transaction
// can check and change all of it. Chats it can't take, or that aren't to be kept, are in this tab only
// (sessionStorage, text only). A chat is never written over: every write merges, message by message.
// Everything read back is checked, because a backup or another version may have written it.
import { lineThrough, pathTo } from "./chat-core.js";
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
    // The database says whether saving is on. This says it when the database can't be opened.
    saving: `localbase.chat.saving.v${FORMAT}.${person}`,
    tab: `localbase.chat.tab.v${FORMAT}.${person}`,
    instructions: `localbase.chat.instructions.v1.${person}`,
    search: `localbase.chat.search.v1.${person}`,
    offered: `localbase.chat.offered.v1.${person}`,
    database: `localbase.chats.${person}`,
    // Before IndexedDB: up to 30 chats as one list, in localStorage while saving was on, else in the tab.
    old: `localbase.chat.history.v2.${person}`,
  };
};
export const draftKey = () => `localbase.chat.draft.v2.${personKey()}`;

// --- the stored form --------------------------------------------------------------

export const unreadable = () => {
  throw new Error("This saved chat could not be read.");
};

export function parseFileRef(a) {
  if (!isObject(a) || !isString(a.id) || !isString(a.name) || !["image", "text"].includes(a.kind) || !(a.size >= 0)) unreadable();
  return { id: a.id, name: a.name, kind: a.kind, size: a.size };
}

// A time ahead of the clock would win over every change to come.
const past = (at) => (at > 0 ? Math.min(at, Date.now()) : 0);

function parseMessage(m, seen, last) {
  if (!isObject(m) || !isString(m.id) || !["user", "assistant"].includes(m.role) || !isString(m.text)) unreadable();
  const message = { id: m.id, role: m.role, text: m.text, parent: m.parent === undefined ? (last?.id ?? null) : m.parent };
  // A parent always comes first, so no chat can loop.
  if (seen.has(m.id) || (message.parent !== null && !seen.has(message.parent))) unreadable();
  if (isString(m.pick)) message.pick = m.pick;
  if (past(m.at)) message.at = past(m.at);
  if (m.interrupted === true) message.interrupted = true;
  // While it arrives: the id of the reply it goes on from, or "". Older versions didn't say.
  if (isString(m.arriving)) message.arriving = m.arriving;
  if (["room", "full"].includes(m.cut)) message.cut = m.cut;
  if (m.attachmentsMissing === true) message.attachmentsMissing = true;
  // A question to research says so, and its answer names the gateway's research.
  if (m.research === true || (isString(m.research) && /^(research_[0-9a-f]{32})?$/.test(m.research))) message.research = m.research;
  if (isString(m.reasoning)) message.reasoning = m.reasoning.slice(0, reasoningLimit + 1);
  if (m.attachments !== undefined) {
    if (!Array.isArray(m.attachments)) unreadable();
    message.attachments = m.attachments.map(parseFileRef);
  }
  if (isObject(m.web)) message.web = webOf(m.web);
  return message;
}

const isAddress = (v) => {
  try {
    return /^https?:$/.test(new URL(v).protocol);
  } catch {
    return false;
  }
};
const cutEach = (texts) => Object.fromEntries(Object.entries(texts).filter(([, v]) => isString(v)).map(([k, v]) => [k, v.slice(0, 4001)]));
const webStates = ["done", "failed", "declined"];
/** What a reply looked up. Its addresses become links, so only the web's are kept. */
function webOf({ steps, sources }) {
  const each = (list, ...texts) => (Array.isArray(list) ? list : []).filter((v) => isObject(v) && texts.every((k) => isString(v[k]) && v[k].length <= 2048));
  return {
    steps: each(steps, "text").map(({ kind, text, state, note, input, result, found }) => ({
      kind: ["page", "tool"].includes(kind) ? kind : "search", text, state: webStates.includes(state) ? state : "stopped", ...(isString(note) ? { note: note.slice(0, 500) } : {}),
      ...(kind === "tool" ? cutEach({ input, result }) : Array.isArray(found) ? { found: found.filter(Number.isInteger).slice(0, 50) } : {}),
    })),
    sources: each(sources, "title", "url").filter(({ n, url }) => n > 0 && Number.isInteger(n) && isAddress(url))
      .map(({ n, title, url, read }) => ({ n, title, url, ...(read === true ? { read } : {}) })),
  };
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

/** What changes as a whole, each with the time it last changed in `at`. */
const FIELDS = ["title", "model", "pinned", "search", "own", "think", "instructions", "settings", "compaction"];

/** Checks a stored chat, this version's or the one before; unknown fields go, and anything wrong throws. */
export function parseChat(c, updated = 0) {
  if (!isObject(c) || !isString(c.id) || !c.id || !isString(c.title) || !isString(c.model) || !Array.isArray(c.messages) || c.v > FORMAT) unreadable();
  const all = [], byId = new Map();
  for (const m of c.messages) {
    const message = parseMessage(m, byId, all.at(-1));
    byId.set(message.id, message);
    all.push(message);
  }
  const chat = {
    id: c.id, title: c.title.slice(0, 120), model: c.model,
    updated: Number.isFinite(c.updated) ? c.updated : updated,
    at: Object.fromEntries([...FIELDS, "leaf"].flatMap((f) => (past(c.at?.[f]) ? [[f, past(c.at[f])]] : []))),
    all, messages: pathTo(all, byId.get(c.leaf) ?? all.at(-1)),
  };
  if (c.pinned === true) chat.pinned = true;
  if (isString(c.instructions) && c.instructions.trim()) chat.instructions = c.instructions.slice(0, instructionsLimit);
  if (["auto", "ask"].includes(c.search)) chat.search = c.search;
  if (["on", "off"].includes(c.think)) chat.think = c.think;
  // The person's own tools it may use, each "server/tool".
  if (Array.isArray(c.own) && c.own.some(isString)) chat.own = c.own.filter((v) => isString(v) && v.length <= 200).slice(0, 500);
  if (isObject(c.settings)) chat.settings = parseSettings(c.settings);
  if (Array.isArray(c.dropped)) chat.dropped = c.dropped.filter(isString);
  const k = c.compaction;
  if (k !== undefined) {
    if (!isObject(k) || !isString(k.through) || !isString(k.summary) || !["summary", "dropped"].includes(k.method) || !Number.isInteger(k.count) || k.count < 0) unreadable();
    chat.compaction = { through: k.through, summary: k.summary, method: k.method, count: k.count };
  }
  return chat;
}

/** Thoughts of a length to keep: the start, to read, or the end when an answer is still to be made of them. */
const keptThoughts = ({ text, reasoning, cut }) => (reasoning.length <= reasoningLimit ? reasoning
  : cut && !text ? `…${reasoning.slice(-reasoningLimit)}` : `${reasoning.slice(0, reasoningLimit)}…`);

/** The stored form: text, and which files it had. Not the files, made media or credentials. */
export function storedChat(c) {
  return {
    v: FORMAT,
    ...pick(c, ["id", "updated", "at", "dropped", ...FIELDS]),
    leaf: c.messages.at(-1)?.id,
    messages: c.all.map((m) => ({
      ...pick(m, ["id", "role", "text", "parent", "pick", "at", "interrupted", "cut", "arriving", "attachmentsMissing", "research"]),
      ...(m.attachments?.length ? { attachments: m.attachments.map(parseFileRef) } : {}),
      ...(m.web ? { web: webOf(m.web) } : {}),
      ...(m.reasoning ? { reasoning: keptThoughts(m) } : {}),
    })),
  };
}

/** Whether a reply ended as it should, and not before its end. */
export const isWhole = (m) => !!m.at && !m.interrupted;
/**
 * Whether one copy of a message is further along than another: a whole reply before a part of one, then
 * the part with more, then the later. So one that was cut short never takes words away.
 */
export function isFurther(m, than) {
  if (isWhole(m) !== isWhole(than)) return isWhole(m);
  const later = (m.at ?? 0) - (than.at ?? 0);
  const more = m.text.length - than.text.length || (m.reasoning?.length ?? 0) - (than.reasoning?.length ?? 0) || (m.web?.steps.length ?? 0) - (than.web?.steps.length ?? 0);
  return (isWhole(m) ? later || more : more || later) > 0;
}

/**
 * Brings what another copy of a chat has into this one, and says whether that changed it. Messages go
 * by their id, and the later change to each part wins. The messages here stay the same objects: they
 * can hold files and pictures that aren't stored. `line` says whether the line being read may change to
 * the other copy's, if that one was turned to later; if not, it only grows.
 */
export function mergeInto(chat, other, line) {
  const at = (chat.at ??= {}), theirs = other.at ?? {};
  let changed = false;
  for (const f of FIELDS) {
    if (!((theirs[f] ?? 0) > (at[f] ?? 0))) continue;
    [chat[f], at[f], changed] = [other[f], theirs[f], true];
  }
  chat.updated = Math.max(chat.updated, other.updated);
  const turn = line && (theirs.leaf ?? 0) > (at.leaf ?? 0);
  const byId = new Map(chat.all.map((m) => [m.id, m]));
  const dropped = new Set([...(chat.dropped ?? []), ...(other.dropped ?? [])]);
  const all = [...chat.all];
  for (const m of other.all) {
    const mine = byId.get(m.id);
    if (!mine) {
      byId.set(m.id, m);
      all.push(m); // after its parent, which came before it there too
      if (!dropped.has(m.id)) changed = true;
      continue;
    }
    // One arriving here is its own.
    if (!mine.pending && isFurther(m, mine)) {
      Object.assign(mine, { text: m.text, reasoning: m.reasoning, web: m.web, interrupted: m.interrupted, cut: m.cut, arriving: m.arriving, at: m.at });
      changed = true;
    }
    // Known only once the gateway has begun one, when the message is kept already.
    if (m.research && !mine.research) [mine.research, changed] = [m.research, true];
    if (m.pick && (turn || !mine.pick)) mine.pick = m.pick;
  }
  if (dropped.size) {
    // One that something follows stays: what follows would hang in the air.
    const parents = new Set(all.map(({ parent }) => parent));
    for (const id of dropped) if (!parents.has(id)) byId.delete(id);
    chat.dropped = [...dropped];
  }
  chat.all = all.filter(({ id }) => byId.has(id));
  if (turn) {
    at.leaf = theirs.leaf;
    chat.messages = other.messages.flatMap(({ id }) => byId.get(id) ?? []);
  } else {
    const end = chat.messages.findLast(({ id }) => byId.has(id)) ?? chat.all.at(-1);
    chat.messages = end ? lineThrough(chat.all, end) : [];
  }
  return changed;
}

/** {chats, bad}: what could be read, without the empty ones, and what couldn't, as it was. */
export function parseEach(list, parse = (c) => parseChat(c)) {
  const chats = [], bad = [];
  list.forEach((c, i) => {
    try {
      const chat = parse(c, i);
      if (chat.all.length) chats.push(chat);
    } catch {
      bad.push(c);
    }
  });
  return { chats, bad };
}

const dataOf = (a) => (a.kind === "image" ? a.url : a.text);
/** Every file of a chat, in any version of it, once each. */
const filesOf = (c) => [...new Map(c.all.flatMap((m) => m.attachments ?? []).map((a) => [a.id, a])).values()];

// --- the database -------------------------------------------------------------------

const STORES = ["chats", "files", "gone", "meta"];
const openWaitMs = 5000;
let opened;
/** The database. Undefined if there is none and none is to be made. */
function database(create) {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(keys().database, 2);
    let none = false;
    request.onupgradeneeded = ({ oldVersion }) => {
      if (!oldVersion && !create) {
        none = true;
        return request.transaction.abort();
      }
      const db = request.result;
      if (!oldVersion) {
        db.createObjectStore("chats", { keyPath: "id" });
        db.createObjectStore("files", { keyPath: "id" }).createIndex("chat", "chat");
      }
      db.createObjectStore("gone", { keyPath: "id" }); // the removed chats' ids, so no tab brings one back
      const meta = db.createObjectStore("meta", { keyPath: "id" });
      if (oldVersion && localStorage.getItem(keys().saving) !== null) meta.put({ id: "saving" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opened = undefined;
      };
      db.onclose = () => (opened = undefined);
      resolve(db);
    };
    request.onerror = () => (none ? resolve() : reject(request.error));
    // A browser can leave this unanswered; the page must not wait for ever.
    setTimeout(() => reject(new Error("The browser didn’t open its storage.")), openWaitMs);
  }).then((db) => {
    if (!db) opened = undefined;
    return db;
  }, (error) => {
    opened = undefined; // the next try may work
    throw error;
  });
  return opened;
}

/** A request's answer. */
export const ask = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/**
 * One transaction over every store: all of it is kept, or none. work() gets the stores by name, and
 * may wait only for them. Undefined if there is no database and `create` doesn't ask for one.
 */
export async function transact(mode, work, create) {
  for (let again = true; ; again = false) {
    const db = (await database(create)) ?? (create && (await database(create)));
    if (!db) return;
    try {
      const t = db.transaction(STORES, mode);
      const ended = new Promise((resolve, reject) => {
        t.oncomplete = resolve;
        t.onabort = () => reject(t.error ?? new DOMException("The browser stopped the write.", "AbortError"));
      });
      ended.catch(() => {});
      let result;
      try {
        result = await work(Object.fromEntries(STORES.map((name) => [name, t.objectStore(name)])));
      } catch (error) {
        try {
          t.abort();
        } catch {
          // It has ended already, and knows why.
        }
        throw t.error ?? error;
      }
      await ended;
      return result;
    } catch (error) {
      // The browser or another version may have closed the database. Every write merges, so it can be
      // done again, on a new connection.
      if (!again || error.name === "QuotaExceededError") throw error;
      db.close();
      opened = undefined;
    }
  }
}

/**
 * Merges chats into the ones kept, in one transaction. For each {chat, files, restore} it says {chat} as
 * it is kept now, with `had` if it was there; {gone} if it was removed, which only restoring undoes;
 * {off} if chats aren't kept on this device, which turnOn changes; or {unreadable}.
 */
export const write = (entries, turnOn) => transact("readwrite", async ({ chats, files, gone, meta }) => {
  if (turnOn) meta.put({ id: "saving" });
  const on = turnOn || (await ask(meta.get("saving")));
  const kept = [];
  for (const { chat, files: added = [], restore } of entries) {
    if (restore) gone.delete(chat.id);
    else if (await ask(gone.get(chat.id))) {
      kept.push({ gone: true });
      continue;
    }
    if (!on) {
      kept.push({ off: true });
      continue;
    }
    const stored = await ask(chats.get(chat.id));
    let now = chat;
    if (stored) {
      try {
        now = parseChat(stored);
      } catch {
        kept.push({ unreadable: true });
        continue;
      }
      mergeInto(now, chat, true);
    }
    chats.put(storedChat(now));
    for (const f of added) if (!(await ask(files.getKey(f.id)))) files.put(f);
    kept.push({ chat: now, had: !!stored });
  }
  return kept;
}, turnOn);

// --- this tab -----------------------------------------------------------------------

function tabList() {
  try {
    const list = JSON.parse(sessionStorage.getItem(keys().tab));
    if (Array.isArray(list)) return list;
  } catch {
    // Blocked, or no list at all: there is nothing to read in it.
  }
  return [];
}
function setTab(list) {
  if (list.length) sessionStorage.setItem(keys().tab, JSON.stringify(list));
  else sessionStorage.removeItem(keys().tab);
}
/** A chat with what this tab's copy of it has besides. */
function withTab(chat) {
  const [copy] = parseEach(tabList().filter((c) => c?.id === chat.id)).chats;
  if (!copy) return chat;
  mergeInto(copy, chat, true);
  return copy;
}
/** Puts a chat in this tab's copy. Throws when the tab has no room. */
export function keepInTab(chat) {
  const whole = withTab(chat);
  leaveTab(chat.id, whole, whole);
}
/**
 * Takes a chat out of this tab's copy, and puts `instead` there. Given the chat as it is kept, only
 * what that has all of goes: not one that can't be read, nor one with more. Without it, the chat was removed.
 */
function leaveTab(id, kept, instead) {
  const list = tabList();
  const rest = list.filter((c) => {
    if (c?.id !== id) return true;
    try {
      return kept && mergeInto(kept, parseChat(c));
    } catch {
      return true;
    }
  });
  if (instead) rest.push(storedChat(instead));
  if (instead || rest.length < list.length) setTab(rest);
}

// --- keeping and reading chats ------------------------------------------------------

/**
 * Keeps a chat where chats are kept now: on this device, or else in this tab. Resolves to {on: whether
 * it is on this device, gone: it was removed, files: false if some are only on this page, changed: another
 * tab had more, error: why it isn't on this device though it should be}. Throws when the tab has no room either.
 */
export async function saveChat(chat) {
  const fresh = filesOf(chat).filter((a) => !a.stored && dataOf(a) !== undefined);
  const files = fresh.map((a) => ({ ...parseFileRef(a), chat: chat.id, data: dataOf(a) }));
  let error;
  try {
    let fit = true;
    const [now] = (await write([{ chat, files }]).catch((e) => {
      if (!files.length) throw e;
      fit = false;
      return write([{ chat }]);
    })) ?? [];
    if (now?.unreadable) unreadable();
    if (now?.gone) {
      leaveTab(chat.id);
      return { gone: true };
    }
    if (now?.chat) {
      leaveTab(chat.id, now.chat);
      if (fit) for (const a of fresh) a.stored = true;
      tell({ id: chat.id });
      return { on: true, files: fit, changed: mergeInto(chat, now.chat) };
    }
  } catch (e) {
    if (saysSaving()) error = e;
  }
  keepInTab(chat);
  return { on: false, files: !fresh.length, error };
}

/** Removes a chat for good: no other tab can bring it back. */
export async function deleteChat(id) {
  leaveTab(id);
  await transact("readwrite", async ({ chats, files, gone }) => {
    gone.put({ id });
    chats.delete(id);
    for (const file of await ask(files.index("chat").getAllKeys(id))) files.delete(file);
  });
  tell({ id });
}

/** Gives a chat's messages the files they name; one that isn't kept is marked gone. */
export async function loadFiles(chat) {
  const wanted = chat.all.flatMap((m) => m.attachments ?? []).filter((a) => dataOf(a) === undefined && !a.gone);
  if (!wanted.length) return;
  const files = await transact("readonly", ({ files: stored }) => ask(stored.index("chat").getAll(chat.id))).catch(() => {});
  const kept = new Map(files?.map((f) => [f.id, f]));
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

/** What this browser says about saving when the database can't. */
function saysSaving() {
  try {
    const { saving, old } = keys();
    return localStorage.getItem(saving) !== null || localStorage.getItem(old) !== null;
  } catch {
    return false; // Storage is blocked: chats last as long as the page.
  }
}

/**
 * The kept chats, or one: {saving, chats, bad, gone}, gone being the ids of removed ones. This tab's
 * copies of those go too.
 */
export async function readKept(id) {
  const kept = await transact("readonly", async ({ chats, gone, meta }) => {
    const [on, list, removed] = await Promise.all([meta.get("saving"), chats.getAll(id), gone.getAllKeys(id)].map(ask));
    return { saving: !!on, ...parseEach(list), gone: removed };
  });
  const gone = new Set(kept?.gone), list = tabList(), rest = list.filter((c) => !gone.has(c?.id));
  if (rest.length < list.length) setTab(rest);
  return kept;
}

/**
 * Every chat to show, last used first: {chats, saving, unread, gone, taken, error}. unread counts those
 * left alone because they can't be read, gone has the ids of removed ones, taken the ids no new chat may
 * use, and error says why the ones on this device can't be opened, or this tab's own can't be saved there.
 * What this tab kept by itself moves to the device if saving is on.
 */
export async function loadChats() {
  let kept, error, bad = [];
  try {
    const { old } = keys();
    if ((localStorage.getItem(old) ?? sessionStorage.getItem(old)) !== null) bad = await (await import("./chat-saving.js")).migrate();
  } catch (e) {
    error = e; // still where it was
  }
  const tab = parseEach(tabList());
  try {
    kept = await readKept();
    if (kept?.saving ?? (!error && saysSaving())) {
      const moved = await write(tab.chats.map((chat) => ({ chat })), !kept);
      // Saving can have gone off meanwhile: then a chat stays here.
      tab.chats.forEach((c, i) => (moved[i].chat || moved[i].gone) && leaveTab(c.id, moved[i].chat));
      kept = await readKept();
      try {
        localStorage.setItem(keys().saving, "1");
      } catch {
        // No room: the database says it too.
      }
    }
  } catch (e) {
    if (saysSaving()) error = e;
  }
  const gone = new Set(kept?.gone), chats = new Map(kept?.chats.map((c) => [c.id, c]));
  for (const c of tab.chats) {
    const there = chats.get(c.id);
    if (there) mergeInto(there, c, true);
    else if (!gone.has(c.id)) chats.set(c.id, c);
  }
  bad = [...bad, ...tab.bad, ...(kept?.bad ?? [])];
  return {
    chats: [...chats.values()].sort((a, b) => b.updated - a.updated), saving: !!kept?.saving, error,
    unread: bad.length, gone, taken: new Set([...gone, ...bad.map((c) => c?.id)]),
  };
}

/** What a chat without instructions of its own uses. */
const kept = (name) => {
  try {
    return localStorage.getItem(keys()[name]) ?? "";
  } catch {
    return "";
  }
};
export const defaultInstructions = () => kept("instructions");
/** How new chats search the web: "auto", "ask", or undefined for not at all. */
export const defaultSearch = () => ["auto", "ask"].find((mode) => mode === kept("search"));
// --- other tabs -----------------------------------------------------------------------

let channel;
const bus = () => (channel ??= new BroadcastChannel(keys().database));
/** Tells other tabs that a chat changed, {id}, or that more did, {}. */
export function tell(news) {
  bus().postMessage(news);
}
export function onOtherTab(listen) {
  bus().addEventListener("message", ({ data }) => listen(data));
}
