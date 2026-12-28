import "./icon-names.js";
import { canRecord, isRecording, record } from "./record.js";

// The Transcribe studio: a recording or a file, and a transcript whose times move the player.
// Recording is record.js; converting and sending is audio.js.

const MAX_SECONDS = 13 * 60; // what fits the upload limit as 16 kHz WAV

let session = null;
// What was last sent, kept until it has become a run: a failed send or a page change
// must not lose a recording. In memory only, for as long as this page lives.
let kept = null;

const form = () => document.querySelector("form[data-transcribe]");
const q = (selector) => form()?.querySelector(selector);

function say(text) {
  const status = q("[data-audio-status]");
  if (status) status.textContent = text;
}

function showPanel(on) {
  const start = q("[data-transcribe-start]");
  const panel = q("[data-record-panel]");
  if (start) start.hidden = on;
  if (panel) panel.hidden = !on;
}

function showKept() {
  const box = q("[data-keep]");
  const start = q("[data-transcribe-start]");
  if (!box) return;
  const waiting = kept?.failed;
  box.hidden = !waiting;
  if (start && !session) start.hidden = !!waiting;
  if (waiting) {
    q("[data-keep-said]").textContent = kept.recorded ? "Your recording is still here, send again." : "Your file is still here, send again.";
    say("");
  }
}

// Put the kept audio back and send it. It is already converted.
function sendKept() {
  const input = q("[data-audio-input]");
  if (!kept || !input) return;
  const transfer = new DataTransfer();
  transfer.items.add(kept.file);
  input.files = transfer.files;
  kept.failed = false;
  showKept();
  say("Sending…");
  form().requestSubmit();
}

document.addEventListener("htmx:beforeRequest", (event) => {
  if (!event.detail.elt?.matches?.("form[data-transcribe]")) return;
  const file = q("[data-audio-input]")?.files?.[0];
  if (file) kept = { file, recorded: file.name.startsWith("recording"), failed: false };
});

document.addEventListener("htmx:afterRequest", (event) => {
  if (!event.detail.elt?.matches?.("form[data-transcribe]") || !kept) return;
  // A refusal comes back as an alert in the result; a run joins the tray.
  const refused = event.detail.successful && event.detail.target?.id === "lab-result";
  if (event.detail.successful && !refused) {
    kept = null;
    say("");
    return;
  }
  kept.failed = true;
  showKept();
  if (!event.detail.successful) {
    const said = q("[data-keep-said]");
    if (said) said.textContent += " LocalBase could not be reached.";
  }
});
document.addEventListener("htmx:afterSettle", () => {
  if (kept?.failed) showKept();
});

async function startRecording() {
  if (isRecording()) return;
  if (!canRecord()) {
    say("This browser can’t record here. Choose a file instead.");
    return;
  }
  const opening = record({ find: q, max: MAX_SECONDS, done: finishRecording });
  say("Allow the microphone to start recording.");
  try {
    const started = await opening;
    if (!started) return;
    session = started;
  } catch (error) {
    say(error.message);
    return;
  }
  say("");
  const pause = q("[data-record-pause]");
  if (pause) pause.textContent = "Pause";
  showPanel(true);
  q("[data-record-stop]")?.focus();
}

function finishRecording(blob, full) {
  session = null;
  showPanel(false);
  const input = q("[data-audio-input]");
  if (!blob) say("");
  if (!blob || !input) return;
  if (full) say("That is the most that fits at a time, so it stopped.");
  const transfer = new DataTransfer();
  transfer.items.add(new File([blob], "recording", { type: blob.type }));
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function togglePause(button) {
  if (!session) return;
  if (session.paused) session.resume();
  else session.pause();
  button.textContent = session.paused ? "Resume" : "Pause";
}

document.addEventListener("click", (event) => {
  const t = event.target.closest?.("button");
  if (!t) return;
  if (t.matches("[data-keep-send]")) sendKept();
  else if (t.matches("[data-keep-drop]")) {
    kept = null;
    q("[data-keep]").hidden = true;
    q("[data-transcribe-start]").hidden = false;
    const input = q("[data-audio-input]");
    if (input) input.value = "";
  } else if (t.matches("[data-record-start]")) startRecording();
  else if (t.matches("[data-pick-audio]")) q("[data-audio-input]")?.click();
  else if (t.matches("[data-record-pause]")) togglePause(t);
  else if (t.matches("[data-record-stop]")) session?.stop();
  else if (t.matches("[data-seek]")) {
    const audio = t.closest("li")?.querySelector("[data-transcript-audio]");
    if (audio) {
      audio.currentTime = Number(t.dataset.seek);
      audio.play().catch(() => {});
    }
  } else if (t.closest?.("[data-toggle-times]")) {
    const off = t.getAttribute("aria-pressed") === "true";
    t.setAttribute("aria-pressed", String(!off));
    t.closest("li")?.querySelector("[data-times]")?.classList.toggle("times-off", off);
  }
});

// The line being played, by the time each line starts at.
document.addEventListener("timeupdate", (event) => {
  if (event.target.matches?.("[data-transcript-audio]")) markLine(event.target);
}, true); // it does not bubble

function markLine(audio) {
  const times = [...audio.closest("li").querySelectorAll("[data-seek]")];
  // A moved player lands a hair before the time it was given.
  const at = times.findLastIndex((t) => Number(t.dataset.seek) <= audio.currentTime + 0.05);
  const started = audio.currentTime > 0 && !audio.ended;
  times.forEach((t, i) => {
    const line = t.closest(".transcript-line");
    if (started && i === at) line.setAttribute("aria-current", "true");
    else line.removeAttribute("aria-current");
  });
}

// --- correcting the words ------------------------------------------------------------
const edits = () => [...document.querySelectorAll("[data-transcript-edit] textarea")];
const unsaved = () => edits().some((area) => area.value !== area.defaultValue);

// Each line's field is as tall as its words. All heights are read before any is set, so a long
// transcript is laid out once. The margin keeps the page from getting shorter meanwhile.
function fitLines(lines) {
  const before = lines.map((area) => area.offsetHeight);
  lines.forEach(({ style }, i) => Object.assign(style, { height: "auto", marginBottom: `${before[i]}px` }));
  const heights = lines.map((area) => area.scrollHeight);
  lines.forEach(({ style }, i) => Object.assign(style, { height: `${heights[i] + 2}px`, marginBottom: "" }));
}
const lineFields = () => edits().filter((area) => area.hasAttribute("data-line"));
let fittedTo = window.innerWidth;
window.addEventListener("resize", () => {
  if (window.innerWidth === fittedTo) return; // a phone's keyboard or address bar
  fittedTo = window.innerWidth;
  const top = window.scrollY; // the page is short for a moment while its fields are measured
  fitLines(lineFields());
  window.scrollTo(0, top);
});
document.addEventListener("htmx:afterSettle", (event) => {
  // Chrome leaves a player htmx has moved without its controls until they are switched on again.
  const player = event.target.querySelector?.("audio[hx-preserve]");
  if (player) {
    player.controls = false;
    player.controls = true;
  }
  fitLines(lineFields().filter((area) => !area.style.height));
  // The fields were just opened: event.target is the new item.
  event.target.querySelector?.(":scope > [data-transcript-edit] textarea")?.focus({ preventScroll: true });
});

// --- choosing a language, and the words to expect ------------------------------------
const plain = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// What a language can be found by: its name here, its code, and its name in that language.
export function languageMatches(name, code, typed) {
  const wanted = plain(typed.trim());
  let own = "";
  try {
    own = new Intl.DisplayNames([code], { type: "language" }).of(code) ?? "";
  } catch {
    // A code this browser doesn't know has the other two.
  }
  return plain(name).includes(wanted) || code === wanted || plain(own).includes(wanted);
}

function findLanguage(typed) {
  let found = 0;
  for (const radio of document.querySelectorAll("[data-languages] input")) {
    const fits = radio.value !== "yue" || modelHas("data-cantonese");
    const on = fits && (!typed.trim() || (radio.value !== "auto" && languageMatches(radio.dataset.label, radio.value, typed)));
    radio.closest("label").hidden = !on;
    if (on) found += 1;
  }
  q("[data-language-none]").textContent = found ? "" : "No language by that name.";
}

document.addEventListener("input", (event) => {
  if (event.target.matches?.("[data-language-find]")) findLanguage(event.target.value);
  if (event.target.matches?.("[data-words]")) syncWords();
  if (event.target.matches?.("[data-line]")) fitLines([event.target]);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing || !event.target.matches?.("[data-language-find], [data-words]")) return;
  event.preventDefault(); // the form is sent by a recording or a file, not by a key
  if (event.target.matches("[data-language-find]")) {
    const first = document.querySelector("[data-languages] label:not([hidden]) input");
    if (!event.target.value.trim() || !first) return;
    first.checked = true;
    first.dispatchEvent(new Event("change", { bubbles: true }));
  }
  event.target.closest("dialog").close();
});
document.addEventListener("close", (event) => {
  if (event.target.id !== "lab-language") return;
  q("[data-language-find]").value = "";
  findLanguage("");
}, true);

function syncWords() {
  const field = q("[data-words]");
  if (field) q("[data-words-chip]").textContent = field.value.trim() ? `Expecting ${field.value.trim()}` : "Words to expect";
}

const modelHas = (mark) => !!q("input[name=model]:checked, input[type=hidden][name=model]")?.hasAttribute(mark);

// A model that hears English only has no language to choose, and not every other one can translate.
function syncLanguage() {
  const f = form();
  if (!f) return;
  const english = modelHas("data-english-only");
  const chip = f.querySelector("[data-open-sheet=lab-language]");
  const note = f.querySelector("[data-english-note]");
  if (chip) chip.hidden = english;
  if (note) note.hidden = !english;
  const translate = f.querySelector("[data-translate]");
  if (translate) {
    translate.hidden = !modelHas("data-translates");
    if (translate.hidden) translate.querySelector("input").checked = false;
  }
  const chosen = f.querySelector("input[name=language]:checked");
  if (english || (chosen?.value === "yue" && !modelHas("data-cantonese"))) {
    f.querySelector("input[name=language][value=auto]").checked = true;
    chip?.querySelector("[data-chip-label]")?.replaceChildren("Detect language");
  }
  findLanguage(q("[data-language-find]").value);
  syncWords();
}
document.addEventListener("change", (event) => {
  if (event.target.matches?.("form[data-transcribe] input[name=model]")) syncLanguage();
});
document.addEventListener("htmx:afterSettle", syncLanguage);
syncLanguage();

// Leaving while recording: a boosted link waits, and a full navigation asks.
document.addEventListener("htmx:confirm", (event) => {
  if (event.detail.elt?.tagName !== "A") return;
  if (session) {
    event.preventDefault();
    say("Stop the recording first, or it will be lost.");
  } else if (unsaved()) {
    event.preventDefault();
    if (window.confirm("Leave without saving your corrections?")) event.detail.issueRequest(true);
  }
});
// A full reload ends this page's memory too, so a recording not yet sent also asks.
window.addEventListener("beforeunload", (event) => {
  if (session || kept || unsaved()) event.preventDefault();
});

// A file dropped anywhere on a wide screen.
document.addEventListener("dragover", (event) => {
  if (form() && event.dataTransfer?.types?.includes("Files")) event.preventDefault();
});
document.addEventListener("drop", (event) => {
  const file = event.dataTransfer?.files?.[0];
  const input = q("[data-audio-input]");
  if (!file || !input) return;
  event.preventDefault();
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
});
