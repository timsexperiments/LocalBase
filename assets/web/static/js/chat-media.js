// Making the pictures, speech and video a chat model asks for. Loaded when one first does.
import { blockOf, keyed, make, rowNode, stepLine } from "./chat-steps.js";
import { ArgumentsError, imageLora, imageSizesOf, parseArguments } from "./chat-tools.js";
import { api, check, defaultGenerationSettings, defined, isInt, jsonRequest } from "./tools.js";

export function imageParameters(s, model) {
  check(s.negative_prompt === undefined || (typeof s.negative_prompt === "string" && s.negative_prompt.length <= 16384), "negative prompt");
  check(s.seed === undefined || (isInt(s.seed) && s.seed >= 0 && s.seed <= 2147483647), "seed");
  check(s.steps === undefined || (isInt(s.steps) && s.steps >= 1 && s.steps <= 150), "steps");
  check(s.cfg_scale === undefined || (typeof s.cfg_scale === "number" && s.cfg_scale >= 0 && s.cfg_scale <= 30), "guidance");
  // Studio-only fields (strength, n) are not sent from chat.
  // A saved size that the model doesn't make gives way to its default.
  const size = imageSizesOf(model).find(({ value }) => value === s.size)?.value;
  const tuning = defined({ size, negative_prompt: s.negative_prompt, seed: s.seed, steps: s.steps, cfg_scale: s.cfg_scale });
  const lora = imageLora(model);
  if (!lora || s.lora_strength === undefined) return tuning;
  check(typeof s.lora_strength === "number" && s.lora_strength >= 0 && s.lora_strength <= lora.maximum, "LoRA strength");
  return { ...tuning, lora_strength: s.lora_strength };
}

// The gateway's default seed is fixed, so without this a chat would repeat the
// same image for the same prompt.
export function randomImageSeed() {
  return Math.floor(Math.random() * 2147483648);
}

export function videoParameters(s) {
  check(s.negative_prompt === undefined || (typeof s.negative_prompt === "string" && s.negative_prompt.length <= 16384), "negative prompt");
  return defined({ negative_prompt: s.negative_prompt });
}

export function speechParameters(model, s) {
  const cap = model.catalog.capabilities;
  if (cap?.kind !== "speech") throw new Error("Speech voice metadata is unavailable.");
  const voice = s.voice ?? cap.voice.defaultRequestValue;
  if (!cap.voice.requestValues.some((value) => value === voice))
    throw new Error(`Voice ${voice} is not available for ${model.id}. Reset generation settings or choose an advertised voice.`);
  return { voice };
}

// RFC 9562 versions 1-8 and the nil and max UUIDs.
const uuid = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const jobStatuses = ["queued", "in_progress", "completed", "failed", "cancelled"];
function parseJob(value) {
  if (!value || typeof value.id !== "string" || !uuid.test(value.id) || !jobStatuses.includes(value.status))
    throw new Error("The gateway returned an invalid video job.");
  return value;
}

function pause(signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 1000);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function generateVideo({ model, signal, progress, warning, prompt, image, settings = defaultGenerationSettings() }) {
  const cap = model.catalog.capabilities;
  if (cap?.kind !== "video" || cap.mode === "s2v")
    throw new Error("Speech-to-video needs portrait and audio inputs, which Model Lab does not support yet.");
  signal.throwIfAborted();
  // Finish the short submission even after Stop so its job ID can be cancelled.
  let job = parseJob(await (await api("/v1/videos", jsonRequest({
    model: model.id,
    prompt,
    ...videoParameters(settings.video),
    width: cap.width,
    height: cap.height,
    frames: cap.frames,
    fps: cap.fps,
    input: image ? { kind: "image", image: { format: "png", data: image } } : { kind: "text" },
  }, AbortSignal.timeout(30000)))).json());
  const path = `/v1/videos/${job.id}`;
  const workSignal = AbortSignal.any([signal, AbortSignal.timeout(cap.jobDeadlineMs)]);
  let completed = false;
  try {
    while (true) {
      workSignal.throwIfAborted();
      progress(`Video ${job.status.replaceAll("_", " ")}`);
      if (job.status === "completed") {
        const blob = await (await api(`${path}/content`, { signal: workSignal })).blob();
        completed = true;
        if (blob.type.split(";")[0]?.trim() !== "video/mp4")
          throw new Error(`Unsupported video response type: ${blob.type || "missing content type"}. Expected video/mp4.`);
        return { blob, format: "mp4" };
      }
      if (job.status === "failed" || job.status === "cancelled")
        throw new Error(`Video ${job.status}: ${job.error?.message ?? job.cancellation_reason ?? job.error?.code ?? "check gateway diagnostics"}`);
      await pause(workSignal);
      job = parseJob(await (await api(path, { signal: workSignal })).json());
    }
  } finally {
    // Cleanup runs even after Stop.
    const cleanup = async (url, method) => {
      try {
        await (await api(url, { method, signal: AbortSignal.timeout(15000) })).arrayBuffer();
      } catch (error) {
        warning(`Video job ${job.id}: ${method === "POST" ? "cancellation" : "cleanup"} could not be confirmed. ${error instanceof Error ? error.message : "Request failed."}`);
      }
    };
    if (!completed) await cleanup(`${path}/cancel`, "POST");
    await cleanup(path, "DELETE");
  }
}

export async function generateMedia(options) {
  const { model, signal, name, register, settings = defaultGenerationSettings() } = options;
  const value = JSON.parse(options.arguments);
  signal.throwIfAborted();
  if (name === "generate_image") {
    const args = parseArguments(name, value);
    const result = await (await api("/v1/images/generations", jsonRequest({
      model: model.id,
      prompt: args.prompt,
      n: 1,
      seed: randomImageSeed(),
      ...imageParameters(settings.image, model),
      response_format: "b64_json",
    }, signal))).json();
    // An invalid body is reported as malformed.
    if (!Array.isArray(result?.data) || !result.data.length || !result.data.every((d) => typeof d?.b64_json === "string" && d.b64_json.length)) throw new ArgumentsError();
    const first = result.data[0];
    signal.throwIfAborted();
    const bytes = Uint8Array.from(atob(first.b64_json), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    register(url);
    return { kind: "image", url };
  }
  let blob;
  if (name === "synthesize_speech") {
    const args = parseArguments(name, value);
    blob = await (await api("/v1/audio/speech", jsonRequest({ ...args, ...speechParameters(model, settings.tts), model: model.id, response_format: "wav" }, signal))).blob();
  } else {
    const args = parseArguments(name, value);
    const video = await generateVideo({ ...options, prompt: args.prompt });
    signal.throwIfAborted();
    const url = URL.createObjectURL(video.blob);
    register(url);
    return { kind: "video", url, format: video.format };
  }
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  register(url);
  return { kind: "audio", url };
}

const kinds = { generate_image: "image", generate_video: "video", synthesize_speech: "speech" };
/** What a tool call that makes something is doing or did, as a step. */
function mediaStep(a) {
  const isStopped = a.state === "error" && ["Stopped", "Interrupted"].includes(a.detail);
  const state = a.state === "complete" ? "done" : isStopped ? "stopped" : a.state === "error" ? "failed" : "working";
  const step = { kind: kinds[a.label] ?? "tool", text: a.label, state };
  return state === "failed" ? { ...step, note: a.detail } : step;
}

export const mediaLine = (a) => (a.detail === "Video queued" ? "The video is waiting for its turn…" : stepLine(mediaStep(a)));

/** Shows a tool call that makes something: a row, and what it made. That lives in this page only; history keeps text. */
export function artifactNode(a) {
  const section = keyed(`made-${a.id}`, make("section", "steps mt-2 grid gap-1"));
  const step = mediaStep(a);
  const more = a.asked ? [blockOf(step.kind === "speech" ? "What it says" : "What was asked for", a.asked.text), make("p", "", `Made with ${a.asked.model}`)] : [];
  section.append(rowNode({ id: a.id, kind: step.kind, state: step.state, line: mediaLine(a), more }));
  if (a.state !== "complete") return section;
  const media = a.media;
  if (media.kind === "image") {
    const img = document.createElement("img");
    img.src = media.url;
    img.alt = a.asked ? `Generated picture: ${a.asked.text.slice(0, 300)}` : "Generated from your prompt";
    img.className = "max-h-[60dvh] w-auto max-w-full justify-self-start rounded-xl";
    section.append(img);
  } else {
    const player = document.createElement(media.kind);
    player.controls = true;
    player.src = media.url;
    player.className = "w-full max-w-full rounded-xl";
    if (media.kind === "video") {
      player.playsInline = true;
      player.preload = "metadata";
      player.setAttribute("aria-label", "Generated video");
      player.addEventListener("error", () => {
        const note = document.createElement("p");
        note.dataset.kept = "";
        note.setAttribute("role", "status");
        note.className = "text-sm text-muted";
        note.textContent = "This browser could not play the video. Download the MP4 to play it in another player.";
        player.after(note);
      }, { once: true });
    }
    section.append(player);
  }
  const download = document.createElement("a");
  download.href = media.url;
  download.download = `localbase.${media.kind === "image" ? "png" : media.kind === "audio" ? "wav" : media.format}`;
  download.className = "md-copy justify-self-start";
  download.textContent = `Download ${media.kind}`;
  section.append(download);
  return section;
}
