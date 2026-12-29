// Chats as files: one chat as Markdown to read, or all of them as JSON to bring back. Loaded when
// either is asked for.
import { partsOf } from "./chat-markup.js";
import { startSaving } from "./chat-saving.js";
import { loadChats, loadFiles, parseChat, parseFileRef, storedChat, tell, unreadable, write } from "./chat-store.js";

/** Hands the person a file. */
export function download(name, type, ...parts) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(parts, { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

const day = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

const inBrackets = (text) => text.replace(/[\\[\]]/g, "\\$&");
/** The pages a reply cites or read, as a list that keeps their numbers. */
function sources(m, known) {
  const cited = new Set([...m.text.matchAll(/[[【,、]\s*(\d{1,4})(?=\s*[,、\]】])/g)].map((x) => Number(x[1])));
  const list = [...known.values()].filter((s) => cited.has(s.n) || (s.read && m.web?.sources.some(({ n }) => n === s.n)));
  return list.length && `Sources:\n\n${list.map(({ n, title, url }) => `- [${n}] [${inBrackets(title)}](<${url}>)`).join("\n")}`;
}

/** A chat as it reads now, without its other versions. */
export function markdown(chat, model) {
  const known = new Map(chat.messages.flatMap((m) => (m.web?.sources ?? []).map((s) => [s.n, s])));
  const part = (title, ...text) => `## ${title}\n\n${text.filter(Boolean).join("\n\n")}`;
  return [
    `# ${chat.title.replace(/\s+/g, " ")}`,
    `Model: ${model}`,
    ...(chat.instructions ? [part("Instructions", chat.instructions)] : []),
    ...chat.messages.map((m) => part(m.role === "user" ? "You" : "Reply",
      partsOf(m, chat.messages).text,
      partsOf(m, chat.messages).calls.length > 0 && "*The model asked for a tool here, and nothing ran.*",
      m.attachments?.length && `Files: ${m.attachments.map(({ name }) => name).join(", ")}`,
      m.role === "assistant" && sources(m, known),
      m.interrupted && "*The reply was cut off here.*")),
  ].join("\n\n") + "\n";
}

export function exportChat(chat, model) {
  // Letters and digits of any script; the rest can mean something to a file system.
  const name = chat.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "chat";
  download(`${name}.md`, "text/markdown", markdown(chat, model));
}

// --- every chat -----------------------------------------------------------------------

const backupVersion = 1;

/** Downloads every chat with its versions and files; resolves to {count, unread}, unread being those that can't be read. */
export async function backUp() {
  const { chats, error, unread } = await loadChats();
  if (error) throw error; // without the saved ones it would be no backup
  if (!chats.length) return { count: 0, unread };
  const files = [];
  for (const chat of chats) {
    await loadFiles(chat);
    const kept = chat.all.flatMap((m) => m.attachments ?? []).filter((a) => !a.gone);
    for (const a of new Map(kept.map((f) => [f.id, f])).values())
      files.push({ id: a.id, chat: chat.id, name: a.name, kind: a.kind, size: a.size, data: a.kind === "image" ? a.url : a.text });
  }
  const now = new Date();
  // In parts, because one string of everything can be longer than a browser allows.
  const list = (items) => items.flatMap((item, i) => [i ? "," : "", JSON.stringify(item)]);
  download(`localbase-chats-${day(now)}.json`, "application/json",
    `{"app":"localbase","kind":"chats","version":${backupVersion},"exported":${JSON.stringify(now.toISOString())},"chats":[`,
    ...list(chats.map(storedChat)), `],"files":[`, ...list(files), "]}\n");
  return { count: chats.length, unread };
}

const isText = (v) => typeof v === "string";
const imageData = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** A stored file: what a message names, whose chat it is in, and its content. */
function parseFile(f) {
  const ref = parseFileRef(f);
  if (!isText(f.chat) || !isText(f.data) || (ref.kind === "image" && !imageData.test(f.data))) unreadable();
  return { ...ref, chat: f.chat, data: f.data };
}

const largest = 500_000_000;

/** Checks a backup whole, so that a damaged or altered one changes nothing. Returns [{chat, files}]. */
export function parseBackup(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("This isn’t a backup of chats. Nothing was changed.");
  }
  if (value?.app !== "localbase" || value.kind !== "chats" || !Array.isArray(value.chats) || !Array.isArray(value.files))
    throw new Error("This isn’t a backup of chats. Nothing was changed.");
  if (value.version > backupVersion) throw new Error("This backup is from a newer version of LocalBase. Update this one first. Nothing was changed.");
  try {
    const chats = new Map(value.chats.map((c) => {
      const chat = parseChat(c);
      return [chat.id, { chat, files: [], named: new Set(chat.all.flatMap((m) => m.attachments ?? []).map(({ id }) => id)) }];
    }));
    for (const f of value.files.map(parseFile)) {
      const entry = chats.get(f.chat);
      if (!entry?.named.has(f.id)) throw new Error();
      entry.files.push(f);
    }
    return [...chats.values()].filter(({ chat }) => chat.all.length).map(({ chat, files }) => ({ chat, files }));
  } catch {
    throw new Error("This backup is damaged. Nothing was changed.");
  }
}

/** Adds a backup's chats to the ones here, also ones removed since, and turns saving on. A chat that is here already gains what it lacks. */
export async function restore(file) {
  if (file.size > largest) throw new Error("This file is too large to be a backup of chats. Nothing was changed.");
  const backup = parseBackup(await file.text());
  await startSaving();
  const kept = await write(backup.map((entry) => ({ ...entry, restore: true })), true);
  tell({});
  if (kept.some(({ unreadable }) => unreadable)) throw new Error("Some chats were not restored: this browser has a copy of them that can’t be read.");
  const had = kept.filter((k) => k.had).length;
  return { added: kept.length - had, had };
}
