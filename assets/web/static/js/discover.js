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
  for (const selector of row?.querySelectorAll("[data-row-selector]") ?? []) selector.value = radio.value;
  // A file that may not load is downloaded only after a question.
  const { doubt = "" } = radio.dataset;
  const get = row?.querySelector("[data-row-get]");
  if (!get) return;
  get.hidden = doubt !== "";
  row.querySelector("[data-row-ask]").hidden = doubt === "";
  say(".hub-get [data-doubt]", doubt);
});

// The words of the last search sent. The box also looks through the tested models a moment after each
// key, and for these words that would replace the fuller answer.
let sent;
document.addEventListener("submit", (e) => {
  if (e.target.id === "get-search") sent = e.target.elements.q.value;
}, true);
document.addEventListener("htmx:beforeRequest", (e) => {
  const box = e.detail.elt;
  // Closed any earlier, the question would leave its button's answer out of the request.
  if (box?.matches("[data-discover-form]")) box.querySelector("dialog[open]")?.close();
  if (box?.id !== "discover-q") return;
  if (box.value === sent) e.preventDefault();
  else sent = undefined;
});
