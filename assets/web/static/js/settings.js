// Settings that live in this browser: whether chats are kept on this device.
import * as saving from "./chat-saving.js";
import * as store from "./chat-store.js";

const $ = (name) => document.querySelector(`[data-history-${name}]`);
const say = (text) => ($("status").textContent = text);

// Settings can be swapped in more than once on one page, so the listeners are the document's.
function show() {
  const toggle = $("toggle");
  if (!toggle) return;
  try {
    toggle.checked = store.saving();
  } catch {
    toggle.disabled = $("clear").disabled = true;
    say("Device storage is unavailable.");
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
  show();
}

document.addEventListener("change", async ({ target }) => {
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
  // Nothing goes until the person has seen what that removes.
  const { chats, unread } = await store.loadChats().catch(() => ({ chats: [], unread: 1 }));
  if (!chats.length && !unread) return turnOff();
  target.checked = true;
  $("off").hidden = false;
  $("off-text").textContent = chats.length ? `This removes ${chats.length === 1 ? "1 saved chat" : `${chats.length} saved chats`} from this device. This can’t be undone.` : "This removes your saved chats from this device. This can’t be undone.";
  $("off-keep").focus();
});

document.addEventListener("click", async ({ target }) => {
  if (target.closest?.("[data-history-off-confirm]")) {
    await turnOff();
    $("toggle").focus();
  } else if (target.closest?.("[data-history-off-keep]")) {
    $("off").hidden = true;
    $("toggle").focus();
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
