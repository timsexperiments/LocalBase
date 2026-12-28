// Get models: choosing another download file shows its details, and the row's size, room and button
// follow it, without a request (the server rendered every choice). Works on rows htmx adds later,
// since it listens on the document.
document.addEventListener("change", (e) => {
  const radio = e.target;
  if (!(radio instanceof HTMLInputElement) || !radio.matches("input[data-choice]")) return;
  const form = radio.closest("[data-discover-form]");
  if (!form) return;
  for (const panel of form.querySelectorAll("[data-choice-panel]")) panel.hidden = panel.dataset.choicePanel !== radio.dataset.choice;
  const none = form.querySelector("[data-no-choice]");
  if (none) none.hidden = true;
  const row = form.closest(".hub-row");
  const say = (selector, text) => {
    const element = row?.querySelector(selector);
    if (element) element.textContent = text;
  };
  say("[data-row-size]", radio.dataset.size);
  say("[data-row-room]", radio.dataset.room);
  const selector = row?.querySelector("[data-row-selector]");
  if (selector) selector.value = radio.value;
});

// The words of the last search sent. The box also looks through the tested models a moment after each
// key, and for these words that would replace the fuller answer.
let sent;
document.addEventListener("submit", (e) => {
  if (e.target.id === "get-search") sent = e.target.elements.q.value;
}, true);
document.addEventListener("htmx:beforeRequest", (e) => {
  const box = e.detail.elt;
  if (box?.id !== "discover-q") return;
  if (box.value === sent) e.preventDefault();
  else sent = undefined;
});
