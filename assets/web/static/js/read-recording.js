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
// For a file whose length can't be known before it is unpacked. At 24 kbit/s, about as low as such files go, it is two hours.
const MAX_BYTES_UNSTATED = 20 * MiB;
// Seconds sent at a time. It takes as long in all as sending the whole, a slow computer or a proxy in between
// manages one, and in a long piece Whisper more often repeats a sentence and loses the next ones.
const PART = 60;
const LOOK = 15; // the last seconds of a part, in which it is cut at the quietest place
const FRAME = RATE / 10;

const says = {
  size: (name) => `${name} is too large. A recording can be up to 500 MiB. Save only its sound, as MP3 or M4A, and attach that.`,
  long: (name, length) => `${name} is ${clock(length)} long. A recording can be up to 90 minutes. Attach it in shorter pieces.`,
  unstated: (name) => `This browser can’t tell how long ${name} is without unpacking all of it, and does that only up to 20 MiB. Save it as MP3 or M4A, and attach that.`,
  guessed: (name, length) => `${name} seems to be ${clock(length)} long, and a recording can be up to 90 minutes. This browser can’t tell for sure without unpacking all of it, and does that only up to 20 MiB. If it is shorter, save it as M4A and attach that. If not, attach it in shorter pieces.`,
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

/**
 * How long a file plays, without unpacking it, or undefined. One that a browser has recorded doesn't say: then a
 * jump to its end tells. Safari also says 0 of some, and can't play some that its decoder reads.
 */
function lengthOf(file, signal) {
  const url = URL.createObjectURL(file);
  const player = new Audio();
  let timer, stop;
  return new Promise((resolve) => {
    stop = () => resolve();
    // The way to the end of a large file takes a browser some seconds. A small one is unpacked even so.
    timer = setTimeout(stop, file.size > MAX_BYTES_UNSTATED ? 30_000 : 5000);
    signal?.addEventListener("abort", stop);
    player.onerror = stop;
    player.onloadedmetadata = player.ondurationchange = ({ type }) => {
      const { duration } = player;
      if (duration > 0 && duration < Infinity) resolve(duration);
      else if (type === "loadedmetadata") player.currentTime = 1e9;
    };
    player.preload = "metadata";
    player.src = url;
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    player.onerror = player.onloadedmetadata = player.ondurationchange = null;
    player.removeAttribute("src");
    URL.revokeObjectURL(url);
  });
}

/**
 * Whether a file is raw MP3 or AAC. Browsers guess the length of one from its start, unless it says it: a silence
 * there can turn 40 minutes into 11 hours.
 */
async function isGuessed(file) {
  const [a, b, c] = new Uint8Array(await file.slice(0, 3).arrayBuffer());
  return (a === 0xff && b >= 0xe0) || String.fromCharCode(a, b, c) === "ID3";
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

/** About how long it takes to say: slowly, with 10 letters, 3 characters of Chinese or Japanese or 2 digits a second. */
const spoken = (text) => {
  const count = (pattern) => text.match(pattern)?.length ?? 0;
  const dense = count(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu), digits = count(/\d/g);
  return dense / 3 + digits / 2 + (text.length - dense - digits) / 10;
};

// The voice detector takes long pauses out before Whisper listens. A sentence next to one can be given the
// time from before the pause, or be put in one segment with what was said before it.
const PAUSE = 4;

/** Where to cut a long pause inside a segment: { from, to }, which is all pause, or undefined without one. */
export function pauseIn({ start, end, text }) {
  if (end - start - spoken(text) < PAUSE) return;
  const edge = Math.max((end - start) / 3, Math.min(spoken(text), (end - start - 2) / 2));
  return { from: start + edge, to: end - edge };
}

const wordsOf = (segments) => segments.map(({ text }) => text).join(" ").toLowerCase().replace(/['’]/g, "").match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Whether `words` lacks what `first` has somewhere: fewer words there, or four or more others. A few others were heard differently. */
export function loses(first, words) {
  // How many words are in both, in the same order, from each place on.
  const same = Array.from({ length: first.length + 1 }, () => new Uint16Array(words.length + 1));
  for (let i = first.length - 1; i >= 0; i--)
    for (let j = words.length - 1; j >= 0; j--)
      same[i][j] = first[i] === words[j] ? same[i + 1][j + 1] + 1 : Math.max(same[i + 1][j], same[i][j + 1]);
  let i = 0, j = 0, gone = 0, come = 0; // words that only the first has, or only the other, since the last one in both
  const lost = () => gone > come || gone > 3;
  while (i < first.length || j < words.length) {
    if (i < first.length && first[i] === words[j]) {
      if (lost()) return true;
      [i, j, gone, come] = [i + 1, j + 1, 0, 0];
    } else if (j >= words.length || (i < first.length && same[i + 1][j] >= same[i][j + 1])) [i, gone] = [i + 1, gone + 1];
    else [j, come] = [j + 1, come + 1];
  }
  return lost();
}

/**
 * What is said between two times. Where a segment holds a long pause, the piece is cut in it and heard again, for
 * the times. That may not cost words: when some are missing, the hearing with more different words stays, or else
 * the longer one, and its first segment says until when it is `unsure`, in place of marks inside it.
 */
async function listen(hear, sound, from, to) {
  const first = await hear(from, to);
  const cuts = [from];
  for (const pause of first.map(pauseIn).filter(Boolean)) {
    const cut = sound.quietest(pause.from, pause.to);
    if (cut - cuts.at(-1) >= 1 && to - cut >= 1) cuts.push(cut);
  }
  if (cuts.length === 1) return first;
  const again = [];
  for (const [i, cut] of cuts.entries()) again.push(...(await listen(hear, sound, cut, cuts[i + 1] ?? to)));
  const [before, after] = [wordsOf(first), wordsOf(again)];
  if (!loses(before, after)) return again;
  const kept = (new Set(after).size - new Set(before).size || after.length - before.length) > 0 ? again : first;
  return kept.map((segment, i) => ({ ...segment, unsure: i ? undefined : to }));
}

const ENDS = /[.!?…。！？]["”’»)]*$/;

/**
 * Segments as lines that begin with their time, such as [12:40]. A new line begins after a pause, and
 * otherwise about every 15 seconds, where a sentence ends. A minute or more without speech has a line of its own,
 * and one that listen() is unsure of says so.
 */
export function linesOf(segments, until) {
  const lines = [], silent = [], unsure = [];
  let line, last = 0, slack = 0; // slack: by how much the last segment is longer than its words
  const gap = (from, to) => {
    if (to - from < 60) return;
    silent.push([from, to]);
    lines.push({ start: from, text: `(no speech heard until ${clock(to)})` });
    line = undefined;
  };
  for (const { start, end, text, unsure: to } of segments) {
    gap(last, start);
    if (to) {
      unsure.push([start, to]);
      lines.push({ start, text: `(words and times are uncertain until ${clock(to)})` });
      line = undefined;
    }
    const long = line && start - line.start;
    if (!line || start - last + slack >= 2 || long >= 30 || (long >= 12 && ENDS.test(line.text))) lines.push((line = { start, text }));
    else line.text += ` ${text}`;
    last = Math.max(last, end);
    slack = Math.max(0, end - start - spoken(text));
  }
  if (segments.length) gap(last, until);
  return { text: lines.map(({ start, text }) => `[${clock(start)}] ${text}`).join("\n"), silent, unsure };
}

// Reasons that pass: a full queue, or an engine that stopped or is being loaded.
const PASSING = [429, 502, 503], AGAIN_MS = 5000;

/** Asks once more after a few seconds, when it failed for a reason that passes. */
async function twice(ask, signal) {
  try {
    return await ask();
  } catch (e) {
    signal?.throwIfAborted();
    if (!PASSING.includes(e.status)) throw e;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, AGAIN_MS);
      signal?.addEventListener("abort", () => resolve(clearTimeout(timer)), { once: true });
    });
    signal?.throwIfAborted();
    return ask();
  }
}

/** What the model wrote for a piece, with times in the recording. */
async function hear(samples, from, model, signal) {
  const form = dictationForm(encodePcm16Wav(samples, { sampleRate: RATE, maxSeconds: PART + 1 }), model);
  form.set("response_format", "verbose_json");
  const { segments } = await twice(async () => (await api("/v1/audio/transcriptions", { method: "POST", body: form, signal })).json(), signal);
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
  const stated = await lengthOf(file, signal);
  signal?.throwIfAborted();
  if (stated === undefined && file.size > MAX_BYTES_UNSTATED) throw new Error(says.unstated(name));
  if (stated > MAX_SECONDS) {
    if (!(await isGuessed(file))) throw new Error(says.long(name, stated));
    if (file.size > MAX_BYTES_UNSTATED) throw new Error(says.guessed(name, stated));
  }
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
    const to = seconds - at <= PART ? seconds : sound.quietest(at + PART - LOOK, at + PART);
    let segments;
    try {
      segments = await listen((from, until) => hear(sound.piece(from, until), from, model, signal), sound, at, to);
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
  const { text, silent, unsure } = linesOf(heard, end);
  const only = end < seconds ? `Only the first ${clock(end)} is here.` : "";
  const notes = [`${name} was written out by a speech recognition model. It can get words, names and numbers wrong, and holds only words: not who says them, nor tone, music or other sounds. Check what matters in the recording itself.`];
  if (silent.length) notes.push(`No speech was heard in ${name} ${spans(silent)}.`);
  if (unsure.length) notes.push(`What is written ${spans(unsure)} of ${name} is uncertain: the model wrote something else when it heard that again, so words can be missing and times too early.`);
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
