// What can be done with a whole chat: its menu, and the sheet that names it. chat.js loads this the
// first time either is opened.
const $ = (sel) => document.querySelector(sel);
const sheet = $("#chat-options");
const rename = $("#rename-chat");
let chat;
let page;

const confirming = (yes) => {
  $("[data-options-confirm]").hidden = !yes;
  $("[data-options-list]").hidden = yes;
};

/** Opens a chat's menu. `on` is what the page does with a choice: pin, rename, compact, exportChat, remove. */
export function openMenu(c, on, { busy, canCompact }) {
  [chat, page] = [c, on];
  $("[data-options-title]").textContent = c.title;
  confirming(false);
  $("[data-option-pin]").textContent = c.pinned ? "Unpin" : "Pin";
  $("[data-option-compact]").hidden = !canCompact;
  $("[data-option-delete]").disabled = busy;
  $("[data-options-busy]").hidden = !busy;
  sheet.showModal();
}

export function openRename(c, on) {
  [chat, page] = [c, on];
  $("#rename-input").value = c.title;
  rename.showModal();
  $("#rename-input").select();
}

for (const dialog of [sheet, rename])
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog || e.target.closest("[data-close-options], [data-close-rename]")) dialog.close();
  });
$("[data-option-rename]").addEventListener("click", () => {
  sheet.close();
  openRename(chat, page);
});
for (const [option, action] of Object.entries({ pin: "pin", compact: "compact", export: "exportChat" }))
  $(`[data-option-${option}]`).addEventListener("click", () => {
    sheet.close();
    page[action](chat);
  });
$("[data-option-delete]").addEventListener("click", () => {
  confirming(true);
  $("[data-option-keep]").focus();
});
$("[data-option-keep]").addEventListener("click", () => {
  confirming(false);
  $("[data-option-delete]").focus();
});
$("[data-option-confirm]").addEventListener("click", () => {
  sheet.close();
  page.remove(chat);
});
$("[data-rename-form]").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("#rename-input").value.trim();
  rename.close();
  if (name) page.rename(chat, name.slice(0, 60));
});
