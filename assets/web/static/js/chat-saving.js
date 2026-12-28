// Turning saving on and off, and moving what an older version kept. Loaded when one of them happens.
import { ask, draftKey, keepInTab, keys, loadChats, parseChat, parseEach, saveChat, storedChat, tell, transact, unreadable, write } from "./chat-store.js";
import { personKey } from "./person.js";

/** The list that was kept before: newest first, with no dates, so the order is all there is to keep. */
export function parseOldHistory(raw) {
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) unreadable();
  return parseEach(list, (c, i) => parseChat(c, list.length - i));
}

/** Whether this person chose to keep chats here. */
export const saving = async () =>
  localStorage.getItem(keys().old) !== null || !!(await transact("readonly", ({ meta }) => ask(meta.get("saving"))));

const remember = () => {
  try {
    localStorage.setItem(keys().saving, "1");
  } catch {
    // No room: the database says it too.
  }
};

/**
 * Moves the lists an older version kept, the device's to the database and the tab's to this tab's copy.
 * It can stop between any two steps: a chat leaves its list only once it is where it belongs, and moving
 * it again adds nothing. One that can't be read stays in the list as it is, and so does one that the
 * database has a copy of that can't be read. It resolves to those.
 */
export async function migrate() {
  const { old } = keys();
  const unread = [];
  for (const storage of [localStorage, sessionStorage]) {
    const raw = storage.getItem(old);
    if (raw === null) continue;
    let list;
    try {
      list = parseOldHistory(raw);
    } catch {
      unread.push(raw); // not a list at all
      continue;
    }
    const left = list.bad;
    if (storage === localStorage) {
      const moved = await write(list.chats.map((chat) => ({ chat })), true);
      left.push(...list.chats.filter((_, i) => !moved[i].chat && !moved[i].gone).map(storedChat));
    } else list.chats.forEach(keepInTab);
    // An older tab may have written it again meanwhile: then it is moved the next time.
    if (storage.getItem(old) === raw) {
      if (!left.length) storage.removeItem(old);
      else if (left.length < JSON.parse(raw).length) storage.setItem(old, JSON.stringify(left));
    }
    if (storage === localStorage) remember();
    unread.push(...left);
  }
  return unread;
}

/** Turns saving on, with the chats given (a page's own, which still hold their files) and this tab's. */
export async function startSaving(chats = []) {
  await write([], true);
  remember();
  for (const c of chats) await saveChat(c);
  const { error } = await loadChats(); // moves what else is in this tab
  if (error) throw error;
  // Asks the browser not to clear this by itself when space runs short.
  navigator.storage?.persist?.().catch(() => {});
  tell({});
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

/** Turns saving off and removes the saved chats and files. No tab that still shows one can bring it back. */
export async function stopSaving() {
  // First: a list that stayed would turn saving on again.
  localStorage.removeItem(keys().old);
  await transact("readwrite", async ({ chats, files, gone, meta }) => {
    for (const id of await ask(chats.getAllKeys())) gone.put({ id });
    chats.clear();
    files.clear();
    meta.delete("saving");
  });
  localStorage.removeItem(keys().saving);
  tell({});
}

/** Removes the saved chats, this tab's own, and what goes with them, from any version. */
export async function clearChats() {
  await stopSaving();
  const { tab, old, offered, instructions } = keys();
  for (const key of [tab, old, draftKey(), "localbase.playground.history.v1", "localbase.chat.draft.v1"]) sessionStorage.removeItem(key);
  for (const key of [offered, instructions, `localbase.runs.places.v2.${personKey()}`, "localbase.runs.places.v1", "localbase.playground.history.v1", "localbase.decisions.saved.v1"]) localStorage.removeItem(key);
}
