import "./icon-names.js";
import { coverPicture, openPicture } from "./picture.js";

// The Video studio's starting picture: from a file, a recent result, or a picture's Animate button. It
// is cropped to fill the chosen model's frame and put in the file input, so the server receives a
// picture the model accepts. The picture as chosen is kept for as long as the form, to crop it again
// for another model.

const chosen = new WeakMap(); // form -> { file }, or { loading } while a kept picture is fetched

const theForm = () => document.querySelector("form[data-video-form]");
const inputOf = (form) => form.querySelector("[data-video-source]");
const frameOf = (form) =>
  form.querySelector("[name=model]:checked, input[type=hidden][name=model]")?.dataset.frame?.split("x").map(Number);

function say(form, text) {
  for (const box of form.querySelectorAll("[data-video-said]")) box.textContent = text;
}

// The row in the dock, the chip and the prompt's hint follow what the model takes and what is chosen.
function show(form, png) {
  const row = form.querySelector("[data-video-start]");
  const thumb = row.querySelector("img");
  if (thumb.src) URL.revokeObjectURL(thumb.src);
  if (png) thumb.src = URL.createObjectURL(png);
  else thumb.removeAttribute("src");
  row.hidden = !png;
  form.querySelector("[data-video-chip]").hidden = !frameOf(form);
  form.querySelector("[data-video-chip-value]").textContent = png ? "Picture" : "Words";
  form.querySelector("#lab-prompt").placeholder = png ? "Describe how it moves" : "Describe the video";
}

async function use(form, file) {
  const input = inputOf(form);
  const mine = { file };
  chosen.set(form, mine);
  const frame = frameOf(form);
  input.value = "";
  if (!file || !frame) {
    show(form);
    say(form, file ? "This model starts from words only." : "");
    return;
  }
  say(form, "Preparing the picture…");
  try {
    const png = await coverPicture(await openPicture(file), ...frame);
    if (chosen.get(form) !== mine) return; // another was chosen meanwhile
    const transfer = new DataTransfer();
    transfer.items.add(new File([png], "start.png", { type: "image/png" }));
    input.files = transfer.files;
    show(form, png);
    say(form, "");
    document.getElementById("video-start")?.close();
  } catch (error) {
    if (chosen.get(form) !== mine) return;
    chosen.delete(form);
    show(form);
    say(form, error.message);
  }
}

async function useKept(form, url) {
  const mine = { loading: true };
  chosen.set(form, mine); // from here on, the video waits for it
  const response = await fetch(url).catch(() => null);
  const file = response?.ok ? await response.blob() : null;
  if (chosen.get(form) !== mine) return;
  await use(form, file);
  if (!file) say(form, response?.status === 404 ? "That picture is no longer here. Choose another." : "That picture couldn’t be loaded. Try again.");
}

document.addEventListener("change", (event) => {
  const form = event.target.form;
  if (!form?.matches("[data-video-form]")) return;
  if (event.target.matches("[data-video-source]")) {
    if (event.target.files?.[0]) use(form, event.target.files[0]);
  } else if (event.target.name === "model" && !chosen.get(form)?.loading) use(form, chosen.get(form)?.file);
});

document.addEventListener("click", (event) => {
  const form = theForm();
  if (!form) return;
  const kept = event.target.closest?.("[data-video-use]");
  if (kept) useKept(form, kept.dataset.videoUse);
  else if (event.target.closest?.("[data-video-clear]")) {
    use(form, null);
    document.getElementById("lab-prompt").focus({ preventScroll: true });
  }
});

// Not before the picture is ready, or the video would start from the words alone.
document.addEventListener("htmx:beforeRequest", (event) => {
  const form = event.detail.elt;
  if (!form.matches?.("[data-video-form]") || !frameOf(form)) return;
  const picture = chosen.get(form);
  if ((picture?.loading || picture?.file) && !inputOf(form).files.length) event.preventDefault();
});

// A page opened to animate a picture starts with it.
function start() {
  const form = theForm();
  const url = form?.dataset.startFrom;
  if (!url) return;
  delete form.dataset.startFrom;
  useKept(form, url);
}
document.addEventListener("htmx:load", start);
start();
