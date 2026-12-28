// The memory strip after a refused chat request. shell.js loads this at the first one.

// A refused chat request overrides “Ready” until the gateway would admit it.
// Preview assumes stopped models and may be stale. If another attempt fails,
// wait for memory to change before suggesting a retry again.
let refusedWord = null;
let refusedModel = null;
let refusedAdmitted = false;
let askingAdmission = false;
let lookedFree = null; // { model, available }: the reading we last said "looks free" on
let notBefore = null; // { model, available }: refused after saying so; wait for more than this
const moreThanDrift = 2 ** 30; // A judgment, not measured: what's free moves about this much by itself.
function showRefused() {
  if (!refusedWord) return;
  const strip = document.querySelector("[data-strip] .strip");
  const word = strip?.querySelector("[data-strip-word]");
  if (!word) return;
  if (refusedAdmitted) {
    if (strip.classList.contains("strip-settling")) return;
    // Short by the gateway's own say, not because this function marked it after the refusal.
    if (!strip.classList.contains("strip-short") || strip.dataset.refusedHere) {
      strip.classList.remove("strip-short");
      word.textContent = "Memory looks free. Try again.";
      return;
    }
  }
  word.textContent = refusedWord;
  if (!strip.classList.contains("strip-short")) strip.dataset.refusedHere = "1";
  strip.classList.add("strip-short");
}
// The gateway's preview, which changes nothing. Asked once per strip refresh, only while a refusal
// stands, one at a time. No answer changes nothing.
async function askAdmission() {
  const model = refusedModel;
  if (!refusedWord || !model || askingAdmission) return;
  askingAdmission = true;
  try {
    const res = await fetch(`/app/api/_localbase/models/${encodeURIComponent(model)}/admission`, { headers: { "x-localbase-ui": "1" } });
    if (!res.ok) return;
    const answer = await res.json();
    if (model !== refusedModel) return;
    const available = answer.availableBytes ?? null;
    const held = notBefore?.model === model && (available === null || available < notBefore.available + moreThanDrift);
    refusedAdmitted = answer.admitted === true && !held;
    if (refusedAdmitted) lookedFree = { model, available };
    showRefused();
  } catch {
    // No answer: the words stand.
  } finally {
    askingAdmission = false;
  }
}
/** Says why the last request was refused, or with nothing that it no longer is. True when that ends one. */
export function refused(detail) {
  const cleared = refusedWord && !detail;
  refusedWord = detail?.word ?? null;
  refusedModel = detail?.model ?? null;
  refusedAdmitted = false;
  // Refused after we said it looked free: don't say so again on the same reading.
  if (refusedWord && lookedFree?.model === refusedModel && lookedFree.available !== null) notBefore = lookedFree;
  if (refusedWord) lookedFree = null;
  showRefused();
  return Boolean(cleared);
}
document.addEventListener("htmx:afterOnLoad", (event) => {
  if (!event.detail.elt?.hasAttribute?.("data-strip")) return;
  showRefused();
  askAdmission();
});
document.addEventListener("htmx:afterSettle", showRefused);
