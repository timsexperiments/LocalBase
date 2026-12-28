// Settings that live in this browser: whether chats are kept on this device.
import * as saving from "./chat-saving.js";
import * as store from "./chat-store.js";

const $ = (name) => document.querySelector(`[data-history-${name}]`);
const say = (text) => ($("status").textContent = text);

// Settings can be swapped in more than once on one page, so the listeners are the document's.
async function show() {
  const toggle = $("toggle");
  if (!toggle) return;
  try {
    toggle.checked = await saving.saving();
    toggle.disabled = false;
  } catch {
    say("Your saved chats can’t be opened in this browser. Reload to try again.");
  }
}

async function turnOff() {
  try {
    await saving.stopSaving();
    say("Saved chats removed. New chats won’t be saved.");
  } catch {
    say("Saved chats could not be removed. Clear this site’s browser data to remove them.");
  }
  $("off").hidden = true;
  await show();
}

const count = (n) => (n === 1 ? "1 chat" : `${n} chats`);

async function restore(input) {
  const [file] = input.files;
  input.value = "";
  if (!file) return;
  say("Restoring…");
  try {
    const { added, had } = await (await import("./chat-backup.js")).restore(file);
    say([`Restored ${count(added)}.`, had && `${count(had)} here already ${had === 1 ? "was" : "were"} brought up to date.`].filter(Boolean).join(" "));
  } catch (e) {
    // The checks of the file say what is wrong with it; the browser's own errors don't say it to a person.
    say(e.constructor === Error ? e.message : "The backup could not be kept. Your browser may be out of space.");
  }
  show();
}

document.addEventListener("change", async ({ target }) => {
  if (target.matches?.("[data-history-restore-file]")) return restore(target);
  if (!target.matches?.("[data-history-toggle]")) return;
  if (target.checked) {
    try {
      await saving.startSaving();
      say("Chats will be saved on this device.");
    } catch {
      say("Chats could not be saved here. Your browser may be out of space, or may not allow it.");
    }
    return show();
  }
  target.checked = true;
  // Nothing goes until the person has seen what that removes.
  const { chats, unread, error } = await store.loadChats();
  if (!chats.length && !unread && !error) return turnOff();
  $("off").hidden = false;
  $("off-text").textContent = chats.length ? `This removes ${count(chats.length)} from this device. This can’t be undone.` : "This removes your saved chats from this device. This can’t be undone.";
  $("off-keep").focus();
});

document.addEventListener("click", async ({ target }) => {
  if (target.closest?.("[data-history-off-confirm]")) {
    await turnOff();
    $("toggle").focus();
  } else if (target.closest?.("[data-history-off-keep]")) {
    $("off").hidden = true;
    $("toggle").focus();
  } else if (target.closest?.("[data-history-restore]")) {
    $("restore-file").click();
  } else if (target.closest?.("[data-history-backup]")) {
    try {
      const { count: n, unread } = await (await import("./chat-backup.js")).backUp();
      say([n ? `Backed up ${count(n)}.` : "There are no chats to back up.",
        unread && `${count(unread)} could not be read and ${unread === 1 ? "is" : "are"} not in a backup.`].filter(Boolean).join(" "));
    } catch {
      say("Your chats could not be read, so there is no backup.");
    }
  } else if (target.closest?.("[data-history-clear]")) {
    try {
      await saving.clearChats();
      target.closest("details")?.removeAttribute("open");
      say("Saved chats cleared from this device.");
    } catch {
      say("Saved chats could not be removed. Clear this site’s browser data to remove them.");
    }
    show();
  }
});

document.addEventListener("htmx:afterSettle", show);
show();
