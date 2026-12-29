// Turns a recording into text with the times it was said at, for Chat's attachments. The browser takes the
// sound out of the file, and the transcription model on LocalBase writes it out in parts, so that there is
// progress to show, Cancel works at once and a part that fails doesn't lose the others. chat-files.js loads
// this with the first recording.
import { estimateTextTokens, roomForFile } from "./chat-context.js";
import { dictationForm, encodePcm16Wav } from "./dictation.js";
import { api } from "./tools.js";

const MiB = 1024 * 1024;
const RATE = 16_000; // what Whisper hears
const LEAST = 800; // tokens: with less room than for about three minutes, there is no point
// A browser unpacks the sound of a file as a whole. An hour then takes 230 MB, or twice that in stereo, and for a
// few seconds, while Chrome unpacks it, 3 to 5 GB.
const MAX_BYTES = 500 * MiB, MAX_SECONDS = 90 * 60;
// Seconds sent at a time. It takes as long in all as sending the whole, a slow computer or a proxy in between
// manages one, and in a long piece Whisper more often repeats a sentence and loses the next ones.
const PART = 60;
const LOOK = 15; // the last seconds of a part, in which it is cut at the quietest place
const FRAME = RATE / 10;

const says = {
  size: (name) => `${name} is too large. A recording can be up to 500 MiB. Save only its sound, as MP3 or M4A, and attach that.`,
  long: (name, length) => `${name} is ${clock(length)} long. A recording can be up to 90 minutes. Attach it in shorter pieces.`,
  unread: (name) => `This browser can’t read the sound in ${name}. It may be damaged, protected or without sound, or of a kind this browser doesn’t know. MP3, M4A and WAV work in every browser.`,
  room: (name) => `This chat has no room left for ${name}. Remove another file, or start a new chat.`,
  none: (name) => `No speech was heard in ${name}, so there is nothing to attach. Only words are written out, not music or other sounds.`,
};

/** Seconds as people write them: 1:05, or 1:02:03. */
export function clock(seconds) {
  const total = Math.floor(seconds);
  const [hours, minutes, rest] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, String(total % 60).padStart(2, "0")];
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

/** How long a file says it plays, read without unpacking it. Some don't say, and one that can't be played is left to the decoder. */
function lengthOf(file) {
  const url = URL.createObjectURL(file);
  const player = new Audio();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    const done = () => {
      clearTimeout(timer);
      resolve(Number.isFinite(player.duration) ? player.duration : undefined);
    };
    player.onloadedmetadata = player.onerror = done;
    player.preload = "metadata";
    player.src = url;
  }).finally(() => {
    player.removeAttribute("src");
    URL.revokeObjectURL(url);
  });
}

/** The sound of a file: { seconds, piece(from, to), quietest(from, to) }, with one channel at 16 kHz. */
async function soundOf(file, bytes) {
  const buffer = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(bytes).catch(() => { throw new Error(says.unread(file.name)); });
  if (!buffer.length) throw new Error(says.unread(file.name));
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const at = (seconds) => Math.max(0, Math.min(buffer.length, Math.round(seconds * RATE)));
  const piece = (from, to) => {
    const start = at(from);
    const samples = channels[0].slice(start, at(to));
    for (const channel of channels.slice(1)) for (let i = 0; i < samples.length; i++) samples[i] += channel[start + i];
    if (channels.length > 1) for (let i = 0; i < samples.length; i++) samples[i] /= channels.length;
    return samples;
  };
  return { seconds: buffer.length / RATE, piece, quietest: (from, to) => from + quietest(piece(from, to)) };
}

/** The middle of the quietest 0.3 seconds, in seconds from the start: a pause, where there is one. */
export function quietest(samples) {
  const loud = [];
  for (let i = 0; i + FRAME <= samples.length; i += FRAME) {
    let sum = 0;
    for (let j = i; j < i + FRAME; j++) sum += samples[j] ** 2;
    loud.push(sum);
  }
  let best = Math.floor(loud.length / 2), least = Infinity;
  for (let i = 1; i + 1 < loud.length; i++) {
    const sum = loud[i - 1] + loud[i] + loud[i + 1];
    if (sum < least) [best, least] = [i, sum];
  }
  return ((best + 0.5) * FRAME) / RATE;
}

/** About how long it takes to say: slowly, with 10 letters a second, or 3 characters of Chinese or Japanese. */
const spoken = (text) => {
  const dense = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  return dense / 3 + (text.length - dense) / 10;
};

// The voice detector takes long pauses out before Whisper listens. A sentence next to one can be given the
// time from before the pause, or be put in one segment with what was said before it.
const PAUSE = 10;

/** Where to cut a long pause inside a segment: { from, to }, which is all pause, or undefined without one. */
export function pauseIn(segments) {
  const over = segments.find(({ start, end, text }) => end - start - spoken(text) >= PAUSE);
  if (!over) return;
  const { start, end, text } = over;
  const edge = Math.max((end - start) / 3, Math.min(spoken(text), (end - start - 2) / 2));
  return { from: start + edge, to: end - edge };
}

/** The middle of a piece in which Whisper got stuck on a sentence: it gets past it when it begins elsewhere. */
export function stuckIn(segments, from, to) {
  const again = segments.some(({ text }, i) => i > 1 && text === segments[i - 1].text && text === segments[i - 2].text);
  return again && to - from > 20 ? { from: from + (to - from) * 0.4, to: from + (to - from) * 0.6 } : undefined;
}

const ENDS = /[.!?…。！？]["”’»)]*$/;

/**
 * Segments as lines that begin with their time, such as [12:40]. A new line begins after a pause, and
 * otherwise about every 15 seconds, where a sentence ends. A minute or more without speech has a line of its own.
 */
export function linesOf(segments, until) {
  const lines = [], silent = [];
  let line, last = 0;
  const gap = (from, to) => {
    if (to - from < 60) return;
    silent.push([from, to]);
    lines.push({ start: from, text: `(no speech heard until ${clock(to)})` });
    line = undefined;
  };
  for (const { start, end, text } of segments) {
    gap(last, start);
    const long = line && start - line.start;
    if (!line || start - last >= 2 || long >= 30 || (long >= 12 && ENDS.test(line.text))) lines.push((line = { start, text }));
    else line.text += ` ${text}`;
    last = Math.max(last, end);
  }
  if (segments.length) gap(last, until);
  return { text: lines.map(({ start, text }) => `[${clock(start)}] ${text}`).join("\n"), silent };
}

/** What the model wrote for a piece, with times in the recording. */
async function hear(samples, from, model, signal) {
  const form = dictationForm(encodePcm16Wav(samples, { sampleRate: RATE, maxSeconds: PART + 1 }), model);
  form.set("response_format", "verbose_json");
  const { segments } = await (await api("/v1/audio/transcriptions", { method: "POST", body: form, signal })).json();
  if (!Array.isArray(segments)) throw new Error("The gateway returned an invalid transcription.");
  const until = from + samples.length / RATE;
  return segments.map(({ start, end, text }) => ({ start: from + start, end: Math.min(until, from + end), text }));
}

const head = (length, only) => `[A transcript of a recording that is ${length} long, written by a speech recognition model.${only ? ` ${only}` : ""} It can get words, names and numbers wrong. It holds only words, not who says them, nor tone, music or other sounds. The time in front of a line, such as [1:05], is when it begins. Give these times when you say what was said.]`;

/**
 * The transcript of a recording, and notes to show about it. `model` is the transcription model's id. `chat`
 * is what the text has to fit in: { chat, model, instructions, storage, context }, with `beside` the text of
 * the other files of the message. What doesn't fit is left out, and both the text and the notes say so.
 * onProgress gets how far it is, how long the recording is, and what to know meanwhile.
 */
export async function readRecording(file, { model, maxBytes, chat, beside = [], signal, onProgress }) {
  const { name } = file;
  if (file.size > MAX_BYTES) throw new Error(says.size(name));
  const tokens = roomForFile(chat) - beside.reduce((sum, text) => sum + estimateTextTokens(text), 0);
  if (tokens < LEAST) throw new Error(says.room(name));
  onProgress?.();
  const stated = await lengthOf(file);
  if (stated > MAX_SECONDS) throw new Error(says.long(name, stated));
  const bytes = await file.arrayBuffer().catch(() => { throw new Error(`${name} can’t be opened. It may have been moved, changed or taken away since it was chosen. Choose it again.`); });
  signal?.throwIfAborted();
  const sound = await soundOf(file, bytes);
  signal?.throwIfAborted();
  const { seconds } = sound, length = clock(seconds);
  if (seconds > MAX_SECONDS) throw new Error(says.long(name, seconds));

  const encoder = new TextEncoder();
  const fits = (text) => encoder.encode(text).byteLength <= maxBytes - 1000 && estimateTextTokens(text) <= tokens - 200;
  // An hour of steady talk is about 55 KB, or 16,000 tokens as they are counted here.
  const likely = Math.min(maxBytes / 55_000, tokens / 16_000) * 3600;
  const hint = likely < seconds ? `There is room for about the first ${Math.floor(likely / 60)} minutes.` : "";

  let heard = [], at = 0, full = false, why;
  while (at < seconds && !full) {
    onProgress?.(clock(at), length, hint);
    let to = seconds - at <= PART ? seconds : sound.quietest(at + PART - LOOK, at + PART);
    let segments;
    try {
      segments = await hear(sound.piece(at, to), at, model, signal);
      // What comes before the cut is heard again, and what comes after it is the next piece.
      for (let cut, tries = 0; tries < 10 && (cut = pauseIn(segments) ?? stuckIn(segments, at, to)); tries++) {
        to = sound.quietest(cut.from, cut.to);
        segments = await hear(sound.piece(at, to), at, model, signal);
      }
    } catch (e) {
      signal?.throwIfAborted();
      if (!heard.length) throw e;
      why = e.message;
      break;
    }
    heard.push(...segments);
    while (heard.length && !fits(linesOf(heard, heard.at(-1).end).text)) {
      heard.pop();
      full = true;
    }
    if (!full) at = to;
  }
  if (!heard.length) throw new Error(full ? says.room(name) : says.none(name));

  const end = full ? heard.at(-1).end : at;
  const { text, silent } = linesOf(heard, end);
  const only = end < seconds ? `Only the first ${clock(end)} is here.` : "";
  const notes = [`${name} was written out by a speech recognition model. It can get words, names and numbers wrong, and holds only words: not who says them, nor tone, music or other sounds. Check what matters in the recording itself.`];
  if (silent.length) notes.push(`No speech was heard in ${name} ${spans(silent)}.`);
  if (full) notes.push(`Only the first ${clock(end)} of ${name} was attached, of ${length}. More doesn’t fit in a chat with ${chat.model.name}. For the rest, attach a shorter recording of it in a new chat.`);
  else if (why) notes.push(`Only the first ${clock(end)} of ${name} was written out, of ${length}. ${why} To try again, remove the file and attach it once more.`);
  return { text: `${head(length, only)}\n\n${text}`, notes };
}

/** "from 2:00 to 9:30, and from 12:00 to 14:10", with a few at most. */
function spans(list) {
  const all = list.slice(0, 3).map(([from, to]) => `from ${clock(from)} to ${clock(to)}`);
  if (list.length > 3) all.push(`in ${list.length - 3} more places`);
  return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : all[0];
}
