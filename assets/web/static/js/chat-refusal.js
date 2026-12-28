// What Chat shows when memory is why a request was refused. chat.js loads this at the first one.

// The memory refusals (a model that can never fit; one that doesn't fit right now): a short
// sentence and what to do next. The gateway's own sentence, with its figures, is one tap away.
const refusals = {
  model_too_large: { title: "This model is too big for this computer", line: "It won’t fit even with everything else closed. A smaller one will." },
  insufficient_memory: { title: "Not enough free memory for this model", line: "Free memory from a loaded model or close other apps, then try again." },
};

// A retry while memory is settling would only be refused again, so it waits with the strip.
function holdRetry() {
  const retry = document.querySelector("[data-refusal-retry]");
  if (!retry) return;
  const settling = !!document.querySelector("[data-strip] .strip-settling");
  retry.disabled = settling;
  document.querySelector("[data-refusal-wait]").hidden = !settling;
}
document.addEventListener("htmx:afterSettle", holdRetry);

export function showRefusal(e, { model, retry, strip, errorCard, button, openPicker, dismissErrors, announce }) {
  const refusal = refusals[e.code];
  // "Too big" won't change with what's free, so it's for the card, not for the strip.
  strip.refused(e.code === "insufficient_memory" ? "Not enough memory for this model" : null, model);
  const card = errorCard();
  const title = document.createElement("p");
  title.className = "font-semibold text-danger";
  title.textContent = refusal.title;
  const line = document.createElement("p");
  line.className = "text-sm";
  line.textContent = refusal.line;
  const why = document.createElement("details");
  why.className = "disclosure text-sm text-muted";
  const summary = document.createElement("summary");
  summary.textContent = "Why";
  const detail = document.createElement("p");
  detail.textContent = e.message;
  why.append(summary, detail);
  const actions = document.createElement("div");
  actions.className = "refusal-actions";
  actions.append(button("Choose a model", "btn btn-primary", openPicker));
  card.append(title, line, why);
  if (e.code === "insufficient_memory") {
    const wait = document.createElement("p");
    wait.className = "text-sm font-semibold";
    wait.dataset.refusalWait = "";
    wait.textContent = "Memory just freed, ready in a few seconds.";
    card.append(wait);
    actions.append(button("Try again", "btn btn-quiet", retry, { "data-refusal-retry": "" }));
  }
  actions.append(button("Dismiss", "btn btn-quiet", dismissErrors));
  card.append(actions);
  holdRetry();
  announce(`${refusal.title}. ${refusal.line}`);
}
