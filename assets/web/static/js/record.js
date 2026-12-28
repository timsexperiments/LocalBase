// Recording from the microphone with a clock and a level, shared by Transcribe and My voices. The
// level is reassurance that it can hear you, not a measurement. No listeners here.

const QUIET = 0.01;
const LOUD = 0.95;
const QUIET_AFTER_MS = 3000;

export const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

export const canRecord = () => !!navigator.mediaDevices?.getUserMedia && !!window.MediaRecorder;

/**
 * Starts recording, or throws an error that says why not. `find` looks up the panel's parts, which hold
 * [data-record-time], [data-record-word] and [data-record-level]; a page that no longer has them ends the
 * recording. It stops by itself after `max` seconds. `done` gets what was recorded, and whether it was
 * cut there.
 */
export async function record({ find, max, showMax = false, done }) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    throw new Error(error?.name === "NotAllowedError"
      ? "The microphone is off for this site. Turn it on in the browser’s site settings, or choose a file."
      : "No microphone was found. Choose a file instead.");
  }
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  context.resume().catch(() => {});
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const chunks = [];
  const recorder = new MediaRecorder(stream);
  let banked = 0; // ms before the last pause
  let resumedAt = performance.now();
  let heardAt = resumedAt;
  let heard = false;
  let level = 0;
  let full = false;
  let dropped = false;
  let frame = 0;

  const seconds = () => (banked + (resumedAt ? performance.now() - resumedAt : 0)) / 1000;
  const show = (part, text) => {
    const box = find(part);
    if (box && box.textContent !== text) box.textContent = text;
  };
  const showLevel = (width) => {
    const bar = find("[data-record-level]");
    if (bar) bar.style.width = `${width}%`;
  };
  const stop = () => {
    if (recorder.state !== "inactive") recorder.stop();
  };
  const drop = () => {
    dropped = true;
    stop();
  };
  // Apart from the drawing, which a page in the background doesn't do.
  const watch = () => {
    if (!find("[data-record-time]")) drop();
    else if (seconds() >= max) {
      full = true;
      stop();
    }
  };
  const timer = setInterval(watch, 250);

  const paint = () => {
    frame = requestAnimationFrame(paint);
    show("[data-record-time]", clock(Math.min(seconds(), max)) + (showMax ? ` of ${clock(max)}` : ""));
    if (recorder.state !== "recording") return;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0, peak = 0;
    for (const v of samples) {
      sum += v * v;
      peak = Math.max(peak, Math.abs(v));
    }
    const rms = Math.sqrt(sum / samples.length);
    // Up at once, down calmly.
    level = Math.max(Math.min(1, rms * 4), level * 0.92);
    showLevel(Math.round(level * 100));
    const now = performance.now();
    if (rms >= QUIET) {
      heardAt = now;
      heard = true;
    }
    show("[data-record-word]", peak >= LOUD ? "Too loud" : now - heardAt > QUIET_AFTER_MS ? "Very quiet" : heard ? "Hearing you" : "Listening…");
  };

  recorder.addEventListener("dataavailable", (e) => chunks.push(e.data));
  recorder.addEventListener("stop", () => {
    clearInterval(timer);
    cancelAnimationFrame(frame);
    stream.getTracks().forEach((t) => t.stop());
    context.close().catch(() => {});
    done(dropped ? null : new Blob(chunks, { type: recorder.mimeType }), full);
  });
  recorder.start();
  paint();

  return {
    stop,
    drop,
    get paused() {
      return recorder.state === "paused";
    },
    pause() {
      recorder.pause();
      banked += performance.now() - resumedAt;
      resumedAt = 0;
      show("[data-record-word]", "Paused");
      showLevel(0);
    },
    resume() {
      recorder.resume();
      resumedAt = performance.now();
      heardAt = resumedAt;
    },
  };
}
