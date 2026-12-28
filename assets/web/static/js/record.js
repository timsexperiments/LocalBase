// Recording from the microphone with a clock and a level, shared by Transcribe and My voices. The
// level is reassurance that it can hear you, not a measurement.

const QUIET = 0.01;
const LOUD = 0.95;
const QUIET_AFTER_MS = 3000;

export const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

export const canRecord = () => !!navigator.mediaDevices?.getUserMedia && !!window.MediaRecorder;

// What is asking for the microphone or has it: one at a time.
let current = null;

/** Says whether a recording is starting or running, for a second press to be ignored. */
export const isRecording = () => !!current && !current.gone();

/** Turns the microphone off, also when the browser is still opening it. What was recorded is dropped. */
export const dropRecording = () => current?.drop();
window.addEventListener("pagehide", dropRecording);

const endTracks = (stream) => stream.getTracks().forEach((track) => track.stop());

/**
 * Starts recording, or throws an error that says why not. Resolves to nothing when it was dropped while
 * the microphone opened. `find` looks up the panel's parts, which hold [data-record-time],
 * [data-record-word] and [data-record-level]; a page that no longer has them ends the recording. It stops
 * by itself after `max` seconds. `done` gets what was recorded, and whether it was cut there; or nothing,
 * at once, when it is dropped, so a dropped recording has no more to say once another starts.
 */
export async function record({ find, max, showMax = false, done }) {
  dropRecording();
  const place = find("[data-record-time]");
  let dropped = false;
  const mine = {
    gone: () => !place?.isConnected,
    drop: () => {
      dropped = true;
      release();
      done(null, false);
    },
  };
  let release = () => {
    if (current === mine) current = null;
  };
  current = mine;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    if (dropped || mine.gone()) return;
    release();
    throw new Error(error?.name === "NotAllowedError"
      ? "The microphone is off for this site. Turn it on in the browser’s site settings, or choose a file."
      : "No microphone was found. Choose a file instead.");
  }
  if (dropped || mine.gone()) {
    endTracks(stream);
    release();
    return;
  }
  let context, analyser, recorder;
  try {
    context = new AudioContext();
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.resume().catch(() => {});
    context.createMediaStreamSource(stream).connect(analyser);
    recorder = new MediaRecorder(stream);
    recorder.start();
  } catch {
    endTracks(stream);
    context?.close().catch(() => {});
    release();
    throw new Error("This browser could not record. Choose a file instead.");
  }
  const samples = new Float32Array(analyser.fftSize);
  const chunks = [];
  let banked = 0; // ms before the last pause
  let resumedAt = performance.now();
  let heardAt = resumedAt;
  let heard = false;
  let level = 0;
  let full = false;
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
  const free = release;
  release = () => {
    free();
    clearInterval(timer);
    cancelAnimationFrame(frame);
    endTracks(stream);
    context.close().catch(() => {});
    stop();
  };
  // Apart from the drawing, which a page in the background doesn't do.
  const watch = () => {
    if (mine.gone()) mine.drop();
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
    if (dropped) return;
    release();
    done(new Blob(chunks, { type: recorder.mimeType }), full);
  });
  paint();

  return {
    stop,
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
