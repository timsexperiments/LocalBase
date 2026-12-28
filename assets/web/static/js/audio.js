import { canRecord, dropRecording, isRecording, record } from "./record.js";

// Audio inputs on the Lab and My voices pages (forms marked data-audio-form):
// record from the microphone or pick a file, then replace the file input's
// value with a mono 16-bit WAV, the only format the server decodes. The
// browser does the decoding, so anything it can play works.
// data-audio-rate on the form resamples (transcription wants 16 kHz).

function encodeWav(samples, rate) {
  const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const ascii = (at, s) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  out.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVEfmt ");
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  ascii(36, "data");
  out.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => {
    const v = Math.max(-1, Math.min(1, s));
    out.setInt16(44 + i * 2, v < 0 ? v * 32768 : v * 32767, true);
  });
  return new Blob([out], { type: "audio/wav" });
}

/** `max` seconds at most: a recorder runs on for a moment after it is told to stop. */
async function toWav(blob, rate, max = Infinity) {
  // Decoding filters out what a lower rate can't hold. A buffer source doesn't, and turns it into noise.
  const context = rate ? new OfflineAudioContext(1, 1, rate) : new AudioContext();
  let decoded;
  try {
    decoded = await context.decodeAudioData(await blob.arrayBuffer());
  } finally {
    context.close?.();
  }
  const target = rate || decoded.sampleRate;
  const seconds = Math.min(decoded.duration, max);
  const frames = seconds === max ? Math.floor(max * target) : Math.ceil(seconds * target);
  const offline = new OfflineAudioContext(1, Math.max(frames, 1), target);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination); // mixes down to the one channel
  source.start();
  const rendered = await offline.startRendering();
  return { wav: encodeWav(rendered.getChannelData(0), target), seconds };
}

function setup(form) {
  const input = form.querySelector("[data-audio-input]");
  const status = form.querySelector("[data-audio-status]");
  const preview = form.querySelector("[data-audio-preview]");
  const start = form.querySelector("[data-record]");
  const panel = form.querySelector("[data-record-panel]");
  const rate = Number(form.dataset.audioRate) || 0;
  // How long a recording may be, where the form says.
  const limits = () => [Number(form.dataset.recordLeast) || 0, Number(form.dataset.recordMost) || Infinity];

  const say = (text) => { if (status) status.textContent = text; };
  const use = async (blob, name, max) => {
    say("Converting…");
    try {
      const { wav, seconds } = await toWav(blob, rate, max);
      const [least, most] = limits();
      if (seconds < least || seconds > most) {
        input.value = "";
        preview?.classList.add("hidden");
        say(`That is ${seconds.toFixed(1)} s. It needs ${least} to ${most} s.`);
        return;
      }
      const transfer = new DataTransfer();
      transfer.items.add(new File([wav], name.replace(/\.[^.]*$/, "") + ".wav", { type: "audio/wav" }));
      input.files = transfer.files;
      if (preview) {
        if (preview.src) URL.revokeObjectURL(preview.src);
        preview.src = URL.createObjectURL(wav);
        preview.classList.remove("hidden");
      }
      if (form.hasAttribute("data-audio-autosubmit")) {
        say("Sending…");
        form.requestSubmit();
        return;
      }
      say(`Ready: ${seconds.toFixed(1)} s, converted to WAV.`);
    } catch {
      input.value = "";
      say("This browser could not read that audio. Try a WAV or MP3 file.");
    }
  };

  input?.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file && (rate || file.type !== "audio/wav")) use(file, file.name);
    else if (file) say("Ready.");
  });

  if (start && !canRecord()) start.hidden = true;
  else if (start) {
    const sheet = form.closest("dialog");
    let session = null;
    const show = (on) => {
      panel.hidden = !on;
      start.hidden = on;
      input.hidden = on;
    };
    const done = (blob, full) => {
      session = null;
      show(false);
      start.focus();
      if (!blob) say("");
      else {
        const [, most] = limits();
        use(blob, "recording", most).then(() => {
          if (full && input.files.length) say(`Ready. It stopped at ${most} s, the most that is used.`);
        });
      }
    };
    start.addEventListener("click", async () => {
      if (isRecording()) return;
      const [, max] = limits();
      const find = (part) => (form.isConnected ? form.querySelector(part) : null);
      const opening = record({ find, max, showMax: Number.isFinite(max), done });
      say("Allow the microphone to start recording.");
      try {
        const started = await opening;
        if (!started) return;
        session = started;
        say("");
        show(true);
        panel.querySelector("[data-record-stop]").focus();
      } catch (error) {
        say(error.message);
      }
    });
    panel.querySelector("[data-record-stop]").addEventListener("click", () => session?.stop());
    // Closing the sheet turns the microphone off.
    sheet?.addEventListener("close", dropRecording);
  }

  if (form.hasAttribute("data-reset-on-success")) {
    form.addEventListener("htmx:afterRequest", (event) => {
      if (event.detail.successful && !document.querySelector("#voice-list [role=alert]")) {
        form.reset();
        preview?.classList.add("hidden");
        say("");
      }
    });
  }
}

const init = () => document.querySelectorAll("form[data-audio-form]:not([data-audio-ready])").forEach((form) => {
  form.setAttribute("data-audio-ready", "");
  setup(form);
});
init();
document.addEventListener("htmx:load", init);
