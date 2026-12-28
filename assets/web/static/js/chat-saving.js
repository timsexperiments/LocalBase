// Turning saving on and off, and moving what an older version kept. Loaded when one of them happens.
import { draftKey, keys, mergeChats, parseChat, parseOldHistory, putAll, saveChat, tabChats, tell, transact } from "./chat-store.js";
import { personKey } from "./person.js";

/**
 * Moves the list kept before into the database. The list goes only once every chat of it is in, and
 * a chat that is there already (an older tab wrote the list again) is added to, not replaced.
 */
export async function migrate() {
  const { old, saving: on } = keys();
  const raw = localStorage.getItem(old);
  if (raw === null) return;
  const have = new Map((await transact("readonly", (chats) => chats.getAll())).map((c) => [c.id, c]));
  await putAll(parseOldHistory(raw).map((c) => ({ chat: have.has(c.id) ? mergeChats(parseChat(have.get(c.id)), c) : c })));
  localStorage.setItem(on, "1");
  localStorage.removeItem(old);
}

/** Turns saving on, with the chats of this tab (those given, or what the tab kept). */
export async function startSaving(chats = tabChats()) {
  await migrate();
  await putAll([]);
  for (const c of chats) await saveChat(c);
  localStorage.setItem(keys().saving, "1");
  sessionStorage.removeItem(keys().tab);
  sessionStorage.removeItem(keys().old);
  // Asks the browser not to clear this by itself when space runs short.
  navigator.storage?.persist?.().catch(() => {});
  tell({ saving: true });
}

/** Turns saving off and removes the saved chats and files. */
export async function stopSaving() {
  await transact("readwrite", (chats, files) => {
    chats.clear();
    files.clear();
  });
  localStorage.removeItem(keys().saving);
  localStorage.removeItem(keys().old);
  tell({ cleared: true });
}

/** Removes every chat, saved or in this tab, and what goes with them, from any version. */
export async function clearChats() {
  await stopSaving();
  const { tab, old, offered, instructions } = keys();
  for (const key of [tab, old, draftKey(), "localbase.playground.history.v1", "localbase.chat.draft.v1"]) sessionStorage.removeItem(key);
  for (const key of [offered, instructions, `localbase.runs.places.v2.${personKey()}`, "localbase.runs.places.v1", "localbase.playground.history.v1", "localbase.decisions.saved.v1"]) localStorage.removeItem(key);
}
