// The microphone in Chat's composer. chat.js loads this the first time it is used.
import { appendDictation, dictationUnavailable, NO_SPEECH, startRecording, transcribe } from "./dictation.js";

const button = document.querySelector("[data-dictate]");
const discard = document.querySelector("[data-dictate-discard]");
const { model } = button.dataset;
let current = null; // {abort, stop?, phase: "requesting" | "recording" | "transcribing"}

const notes = { requesting: "Waiting for microphone…", recording: "Recording…", transcribing: "Transcribing…" };

/** `page` is what the composer lends: note(text), input, messages(), changed(), showError(message), announce(message) and apiError(response). */
export function dictation(page) {
  function paint() {
    const phase = current?.phase;
    page.note(notes[phase] ?? "");
    button.setAttribute("aria-label", phase === "recording" ? "Stop recording for message" : phase ? "Cancel dictation for message" : "Dictate message");
    button.querySelector("[data-dictate-icon]").hidden = !!phase;
    button.querySelector("[data-dictate-stop]").hidden = phase !== "recording";
    button.querySelector("[data-dictate-cancel]").hidden = !phase || phase === "recording";
    button.classList.toggle("text-danger", phase === "recording");
    discard.hidden = phase !== "recording";
  }

  function cancel() {
    if (!current) return;
    current.abort.abort();
    current = null;
    paint();
  }

  async function start() {
    const operation = { abort: new AbortController(), phase: "requesting" };
    const { signal } = operation.abort;
    current = operation;
    paint();
    const phase = (p) => {
      operation.phase = p;
      if (current === operation) paint();
    };
    try {
      // The microphone doesn't wait for this, and names are only a help: dictation goes on without them.
      const names = import("./dictation-context.js").catch(() => null);
      const recording = await startRecording({ signal });
      if (signal.aborted) return recording.cancel();
      operation.stop = () => recording.stop();
      phase("recording");
      const audio = await recording.finished;
      if (signal.aborted) return;
      phase("transcribing");
      const context = (await names)?.dictationContext([...page.messages().slice(-8).map((m) => m.text), page.input.value]);
      if (signal.aborted) return;
      const text = await transcribe(audio, model, signal, page.apiError, context);
      if (signal.aborted) return;
      if (!text.trim()) return page.showError(NO_SPEECH);
      page.input.value = appendDictation(page.input.value, text);
      page.changed();
      page.announce("Dictation added to your message");
    } catch (e) {
      if (!signal.aborted) page.showError(e instanceof Error && e.name !== "NotAllowedError" ? e.message : "Microphone access was not allowed.");
    } finally {
      operation.abort.abort();
      if (current === operation) {
        current = null;
        paint();
        page.input.focus();
      }
    }
  }

  discard.addEventListener("click", () => {
    cancel();
    page.announce("Recording discarded");
    button.focus();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
  return {
    cancel,
    toggle() {
      const unavailable = dictationUnavailable(model);
      if (unavailable) page.showError(unavailable);
      else if (current?.phase === "recording") current.stop?.();
      else if (current) cancel();
      else start();
    },
  };
}
