// The app shell (layout.html): bottom sheets, keyboard-safe layout and the
// "Generating…" pill. Everything is delegated from document because boosted
// navigation swaps <body>.
import { holdsChats } from "./person.js";
import * as runs from "./runs.js";

const root = document.documentElement;

// --- sheets ---------------------------------------------------------------------
// A [data-open-sheet=id] button opens <dialog id> as a modal; [data-close-sheet]
// and a tap on the backdrop close it. The dialog returns focus on close.
document.addEventListener("click", (event) => {
  const opener = event.target.closest?.("[data-open-sheet]");
  if (opener) {
    document.getElementById(opener.dataset.openSheet)?.showModal();
    return;
  }
  if (event.target.closest?.("[data-close-sheet]")) {
    event.target.closest("dialog")?.close();
    return;
  }
  if (event.target.matches?.("dialog.sheet")) event.target.close(); // the backdrop
});

// A form marked data-close-sheet-on-success closes its sheet once the server
// accepts it (the answer shows no alert).
document.addEventListener("htmx:afterRequest", (event) => {
  const form = event.detail.elt?.closest?.("form[data-close-sheet-on-success]");
  if (!form || !event.detail.successful) return;
  // The answer is in place by now (htmx-config has no settle delay).
  const target = document.querySelector(form.getAttribute("hx-target"));
  if (!target?.querySelector("[role=alert]")) form.closest("dialog")?.close();
});

// --- Find and shortcuts ---------------------------------------------------------------
const finder = (open) => import("./finder.js").then((module) => module[open]());
document.addEventListener("click", (event) => {
  if (!event.target.closest?.("[data-open-finder]")) return;
  event.target.closest("dialog")?.close();
  finder("openFinder");
});
document.addEventListener("keydown", (event) => {
  const { key, metaKey, ctrlKey, altKey, shiftKey } = event;
  // Only where there is a shell, and never over a dialog.
  if (event.defaultPrevented || altKey || !document.querySelector(".sidebar") || document.querySelector("dialog[open]")) return;
  // On a Mac Ctrl+K edits text, so there it is Cmd only.
  if (key.toLowerCase() === "k" && !shiftKey && (/Mac|iP/.test(navigator.platform) ? metaKey && !ctrlKey : ctrlKey && !metaKey)) {
    event.preventDefault();
    finder("openFinder");
  } else if (key === "?" && !metaKey && !ctrlKey && !typesText(event.target)) {
    finder("askShortcuts");
  }
});

// --- the on-screen keyboard -------------------------------------------------------
// With interactive-widget=resizes-content (Chrome on Android) the layout
// viewport shrinks for the keyboard. iOS Safari overlays it instead, so the
// visual viewport is measured: --lb-kb is the part of the layout viewport the
// keyboard covers. While a text field has focus on a touch screen,
// html[data-typing] hides the tab bar, and a field the keyboard covers is
// scrolled into view.
// A [data-fits-viewport] page (chat) never scrolls: it and its sheets shrink to the
// space above the keyboard. iOS still pans it to reveal the field, and can keep that
// pan after the keyboard closes, which leaves a gap below the page, so the pan is
// undone. innerHeight dips while iOS pans, so the page's own full height is used.
const touch = matchMedia("(pointer: coarse)");
const vv = window.visualViewport;
const nonText = /^(checkbox|radio|button|submit|reset|file|range|color|image|hidden)$/;

function typesText(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA") return !el.readOnly;
  return el.tagName === "INPUT" && !nonText.test(el.type) && !el.readOnly;
}

function syncKeyboard() {
  let inset = 0;
  if (vv && Math.abs(vv.scale - 1) < 0.01) {
    const fits = document.querySelector("[data-fits-viewport]");
    const covered = fits
      ? fits.getBoundingClientRect().height + parseFloat(getComputedStyle(root).getPropertyValue("--lb-kb")) - vv.height
      : root.clientHeight - vv.height - vv.offsetTop;
    inset = Math.max(0, Math.round(covered));
    if (fits && (window.scrollY > 0 || vv.offsetTop > 0)) window.scrollTo(0, 0);
  }
  root.style.setProperty("--lb-kb", `${inset}px`);
  root.toggleAttribute("data-typing", touch.matches && typesText(document.activeElement));
}

function reveal(el) {
  // Docked composers (chat, the Lab prompt) sit above the keyboard already.
  if (!typesText(el) || !el.isConnected || el.closest("[data-docked]")) return;
  const top = vv ? vv.offsetTop : 0;
  const bottom = top + (vv ? vv.height : window.innerHeight) - parseFloat(getComputedStyle(root).scrollPaddingBottom); // a docked bar
  const r = el.getBoundingClientRect();
  if (r.top >= top + 8 && r.bottom <= bottom - 8) return;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // scrollIntoView would centre it in the whole window, behind the keyboard.
  let box = el.parentElement;
  for (; box; box = box.parentElement) {
    const { overflowY, position } = getComputedStyle(box);
    if (box.scrollHeight > box.clientHeight && /auto|scroll/.test(overflowY)) break;
    if (position === "fixed") return; // a sheet: scrolling the page behind it moves nothing in it
  }
  (box ?? window).scrollBy({ top: r.top - top - Math.max(8, (bottom - top - r.height) / 2), behavior: reduce ? "auto" : "smooth" });
}

let revealTimer;
document.addEventListener("focusin", (event) => {
  syncKeyboard();
  if (!touch.matches || !typesText(event.target)) return;
  // The keyboard animates in; check again once it has settled.
  clearTimeout(revealTimer);
  revealTimer = setTimeout(() => reveal(event.target), 350);
});
document.addEventListener("focusout", () => setTimeout(syncKeyboard, 0));
vv?.addEventListener("resize", () => {
  syncKeyboard();
  if (root.hasAttribute("data-typing")) reveal(document.activeElement);
});
vv?.addEventListener("scroll", syncKeyboard); // a pan moves what the keyboard covers
document.addEventListener("htmx:afterSettle", syncKeyboard);

// --- generated pictures -------------------------------------------------------------
// Results are kept for a while. A picture that doesn't come shows its drawing and words instead
// of a broken-image icon. Its address is asked once more, for whether the picture is gone.
async function pictureGone(img) {
  if (img.hidden) return;
  img.hidden = true;
  const gone = img.parentElement?.querySelector("[data-result-gone]");
  if (!gone) return;
  gone.hidden = false;
  const answer = await fetch(img.src).catch(() => {});
  if (answer?.status === 404) gone.querySelector("b").textContent = "No longer available";
}
function checkPictures() {
  for (const img of document.querySelectorAll("img[data-result-img]")) if (img.complete && !img.naturalWidth) pictureGone(img);
}
// Load errors do not bubble: listen in the capture phase. Pictures that failed
// before this module ran are found by checkPictures.
document.addEventListener("error", (event) => {
  if (event.target.matches?.("img[data-result-img]")) pictureGone(event.target);
}, true);
// A player left open past the result's keep says so instead of showing a dead control.
document.addEventListener("error", (event) => {
  const player = event.target;
  if (!player.matches?.("audio[src^='/app/lab/'], video[src^='/app/lab/']")) return;
  const note = document.createElement("p");
  note.className = "player-gone";
  note.textContent = "Expired";
  player.replaceWith(note);
}, true);
document.addEventListener("htmx:afterSettle", checkPictures);
checkPictures();

// --- polled status ----------------------------------------------------------------
// A polled region says what it shows in data-announce; the sentence goes to
// the live region named by data-announce-into only when that region's own
// sentence changes, so a refresh every few seconds stays quiet for screen readers.
const announced = new Map();
function announceChanges() {
  for (const el of document.querySelectorAll("[data-announce][data-announce-into]")) {
    const into = el.dataset.announceInto;
    const key = `${into} ${el.id}`;
    const text = el.dataset.announce;
    if (!announced.has(key)) announced.set(key, text); // the first view is not news
    else if (announced.get(key) !== text) {
      announced.set(key, text);
      const box = document.getElementById(into);
      if (box) box.textContent = text;
    }
  }
}
document.addEventListener("htmx:afterSettle", (event) => {
  // A new page (boosted navigation) starts over; a poll compares.
  if (event.detail?.target === document.body) announced.clear();
  announceChanges();
});
document.addEventListener("htmx:historyRestore", () => announced.clear());
announceChanges();
// A polled region holding an open sheet (a confirmation) waits: a refresh
// would replace the sheet under the person's finger.
document.addEventListener("htmx:beforeRequest", (event) => {
  const elt = event.detail.elt;
  if (elt?.hasAttribute?.("data-poll") && elt.querySelector("dialog[open]")) event.preventDefault();
  // The strip has nothing to say to a page nobody is looking at.
  if (elt?.hasAttribute?.("data-strip") && (document.hidden || Date.now() < stripNextTry)) event.preventDefault();
});
// The strip refreshes every 3 s while it can reach the computer, and backs off to a minute
// while it can't.
let stripNextTry = 0;
let stripWait = 3000;
document.addEventListener("htmx:afterOnLoad", (event) => {
  if (!event.detail.elt?.hasAttribute?.("data-strip")) return;
  stripNextTry = 0;
  stripWait = 3000;
});
// Back can bring a page out of the browser's memory exactly as it was, whoever is signed in now,
// and no-store doesn't prevent it. So a restored page is never shown:
// it's blanked and fetched again, as whoever is here now.
addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  document.documentElement.style.visibility = "hidden";
  location.reload();
});

// What a refused chat request leaves on the strip: nothing to load until there is one.
let refusals = null;
document.addEventListener("localbase:refused", async ({ detail }) => {
  if (!detail && !refusals) return;
  refusals ??= import("./refused.js");
  if (!(await refusals).refused(detail)) return;
  // Over: the next refresh redraws the strip.
  stripNextTry = 0;
  document.querySelector("[data-strip]")?.removeAttribute("hx-headers");
});
// Reached, but it can't read its own state for a moment (a held store, say). What the strip last
// said is out of date, so it doesn't go on saying it. The next good answer redraws it.
document.addEventListener("htmx:responseError", (event) => {
  const elt = event.detail.elt;
  if (!elt?.hasAttribute?.("data-strip") || event.detail.xhr?.status !== 503) return;
  elt.removeAttribute("hx-headers");
  const strip = elt.querySelector(".strip");
  if (strip) strip.className = "strip strip-load strip-stale";
  const word = elt.querySelector("[data-strip-word]");
  if (word) word.textContent = "LocalBase is busy";
  const free = elt.querySelector("[data-strip-free]");
  if (free) free.textContent = "";
});
// The strip when the computer can't be reached: same place, same shape, and it says so.
// The next refresh that works redraws it.
document.addEventListener("htmx:sendError", (event) => {
  const elt = event.detail.elt;
  if (!elt?.hasAttribute?.("data-strip")) return;
  stripNextTry = Date.now() + stripWait;
  stripWait = Math.min(stripWait * 2, 60000);
  // It is about to say something else: the next answer has to redraw it.
  elt.removeAttribute("hx-headers");
  const strip = elt.querySelector(".strip");
  strip?.classList.add("strip-off");
  const word = elt.querySelector("[data-strip-word]");
  if (word) word.textContent = "Can’t reach this computer";
  const free = elt.querySelector("[data-strip-free]");
  if (free) free.textContent = "";
});
announceChanges();

// --- "Generating…" --------------------------------------------------------------
// The pill links to work running elsewhere. Video and speech have separate job
// lists. Poll those at 10s while busy, 60s otherwise.
// Fall back to the target's Studio page for runs started in another browser.
const RUN_PAGES = { "/v1/images/generations": "/app/studio/image", "/v1/images/edits": "/app/studio/image", "/v1/audio/transcriptions": "/app/studio/transcribe", "/v1/audio/translations": "/app/studio/transcribe" };
// The landing shows these itself, in Recent.
const ON_LANDING = new Set(["/app/studio/image", "/app/studio/video", "/app/studio/speech", "/app/studio/transcribe"]);
const OWN_PAGES = { video: "/app/studio/video", speech: "/app/studio/speech" };
const OWN_LABELS = { video: "Video", speech: "Speech" };
let ownLast = { video: 0, speech: 0 };
let ownAskedAt = -Infinity;

async function ownJobs() {
  const onOwnPage = Object.values(OWN_PAGES).includes(location.pathname);
  const running = ownLast.video + ownLast.speech > 0;
  if (!onOwnPage && !document.hidden && performance.now() - ownAskedAt >= (running ? 10_000 : 60_000)) {
    ownAskedAt = performance.now();
    try {
      const response = await fetch("/app/lab/active", { cache: "no-store", redirect: "manual" });
      ownLast = response.ok ? await response.json() : { video: 0, speech: 0 };
    } catch {
      // Unreachable: keep the last answer until the next ask.
    }
  }
  if (onOwnPage) ownAskedAt = -Infinity;
  return Object.entries(ownLast).flatMap(([tool, count]) =>
    OWN_PAGES[tool] === location.pathname ? [] : Array.from({ length: count }, () => ({ place: { href: OWN_PAGES[tool], label: OWN_LABELS[tool] } })),
  );
}

async function syncRuns() {
  if (document.hidden || !document.querySelector("[data-run-pill]")) return;
  let list = [];
  try {
    list = await runs.active();
  } catch {
    // Unreachable or signed out: session.js reports it; keep the pill hidden.
  }
  list.push(...(await ownJobs()));
  const here = document.body.dataset.runPage;
  // A run started in another browser has no place here: send it to its page.
  const shown = list
    .map((run) => ({
      href: run.place?.href || (run.target?.includes("chat") ? "/app/chat" : RUN_PAGES[run.target] || "/app/studio"),
      label: run.place?.label || run.label || "Generating",
    }))
    .filter((run) => run.href !== here && run.href !== location.pathname && !(location.pathname === "/app/studio" && ON_LANDING.has(run.href)));
  for (const pill of document.querySelectorAll("[data-run-pill]")) {
    pill.hidden = !shown.length;
    if (!shown.length) continue;
    pill.href = shown[0].href;
    const label = shown[0].label;
    pill.querySelector("[data-run-label]").textContent =
      shown.length > 1 ? `${shown.length} running · ${label}` : `${label}…`;
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncRuns();
});
document.addEventListener("htmx:afterSettle", syncRuns);
document.addEventListener("localbase:runs", syncRuns); // a page started or ended one
syncKeyboard();
syncRuns();

// A chat removed in another tab also goes from what this tab keeps by itself, on every page.
if (holdsChats()) import("./chat-saving.js").then((saving) => saving.keepTidy());

// The prompt's real height, for the space kept under a page's results. It grows with what
// it holds (a template chip, a long question), and a fixed space would let it cover them.
let dockSeen = null;
const dockSize = new ResizeObserver(([entry]) => {
  document.documentElement.style.setProperty("--lb-dock-h", `${Math.ceil(entry.target.getBoundingClientRect().height)}px`);
});
function watchDock() {
  const dock = document.querySelector("[data-docked]");
  if (dock === dockSeen) return;
  if (dockSeen) dockSize.unobserve(dockSeen);
  dockSeen = dock;
  if (dock) dockSize.observe(dock);
}
watchDock();
document.addEventListener("htmx:afterSettle", watchDock);

function showCurrentChip() {
  for (const chip of document.querySelectorAll('.chip-row > [aria-current="true"]')) {
    const row = chip.parentElement;
    const box = chip.getBoundingClientRect(), room = row.getBoundingClientRect();
    if (box.right > room.right) row.scrollLeft += box.left - room.left - (room.width - box.width) / 2;
  }
}
showCurrentChip();
document.addEventListener("htmx:afterSettle", showCurrentChip);

// First run: the button says what picking this model will do.
document.addEventListener("change", (event) => {
  const choice = event.target;
  if (!choice.dataset?.actionLabel || !choice.form) return;
  const form = choice.form;
  const warning = form.querySelector("[data-confirm-model]");
  const confirming = warning?.dataset.confirmModel === choice.value;
  if (warning) warning.hidden = !confirming;
  const label = form.querySelector("[data-action-label-text]");
  if (label) label.textContent = confirming ? "Download anyway" : choice.dataset.actionLabel;
});
