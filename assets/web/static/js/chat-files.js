// Reads the files chosen in Chat into attachments. chat.js loads this with the first file.
import { attachmentError, attachmentLimits, attachmentStorageError, encodedBytes, imageTypes, recordingExtensions, supports, textExtensions } from "./attachments.js";
import { api } from "./tools.js";
import { bytesOf, isDocument, readDocument } from "./documents.js";

function imageMime(bytes) {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

const sees = (inputs) => inputs?.includes("image");

/** The name of the smallest model in the catalog that suits, or undefined: then advice goes without a name. */
async function smallestModel(suits) {
  try {
    const { data } = await (await api("/_localbase/models")).json();
    return data.filter(({ catalog }) => suits(catalog))
      .toSorted((a, b) => a.catalog.memory.storageEstimateGb - b.catalog.memory.storageEstimateGb)[0]?.catalog.displayName;
  } catch {
    return undefined;
  }
}

/** For a PDF's scanned pages: the chat's model when it sees, or what to do about one that doesn't. */
async function reading(model, models) {
  if (supports(model, "image")) return {
    name: model.name,
    read: async (...page) => (await import("./read-picture.js")).readPicture(model.id, ...page),
  };
  const ready = models.filter((m) => m.ready && sees(m.inputs));
  const chosen = `${model.name} can’t see pictures.`;
  if (ready.length) return { advice: `${chosen} To have them read, choose ${ready[0].name} for this chat and attach the file again.` };
  const smallest = await smallestModel((c) => c.kind === "llm" && !c.features.includes("decision") && sees(c.inputModalities));
  return { advice: `${chosen} To have them read, get one that can under Models${smallest ? `, such as ${smallest}` : ""}.` };
}

/** The transcription model's id, or the reason there is none: undefined when this person may not use one, "" when none is installed. */
async function transcriber(id) {
  if (id) return id;
  if (id === undefined) throw new Error("Recordings are written out by a transcription model, and your role here can’t use one. Whoever runs LocalBase can allow it.");
  const smallest = await smallestModel((c) => c.kind === "stt");
  throw new Error(`Recordings are written out by a transcription model, and none is ready here. Get one under Models${smallest ? `, such as ${smallest}` : ""}, or ask whoever runs LocalBase. Then reload this page and attach the file again.`);
}

/** Files whose sound may be read: what the browser takes for sound or video, or a name that says so. */
const isRecording = (file, extension) => /^(audio|video)\//.test(file.type) || recordingExtensions.includes(extension);

/**
 * Reads chosen files into attachments, or throws the reason when none can be used. `retained` is what the
 * chat's earlier messages hold. `hears` is the id of the transcription model, and `chat` what read-recording.js
 * fits a transcript in. Notes say what isn't in an attachment, and which files couldn't be used and why, and are
 * to be shown.
 */
export async function readAttachments(files, model, existing, { retained = [], ...options } = {}) {
  if (files.length + existing.length > attachmentLimits.count) throw new Error("Attach up to 4 files per message.");
  const added = [], notes = [], failed = [];
  for (const file of files) {
    try {
      const read = await readFile(file, model, [...existing, ...added], options);
      const now = [...existing, ...added, read.attachment];
      const error = attachmentError(now, model) ?? attachmentStorageError([...retained, ...now]);
      if (error) throw new Error(error);
      added.push(read.attachment);
      notes.push(...read.notes);
    } catch (e) {
      options.signal?.throwIfAborted();
      failed.push({ name: file.name, why: e instanceof Error ? e.message : "It could not be read. Choose it again.", e });
    }
  }
  if (!added.length && failed.length === 1) throw failed[0].e;
  const reasons = failed.map(({ name, why }) => `${name} wasn’t attached. ${why}`);
  if (!added.length && failed.length) throw new Error(reasons.join(" "));
  return { added, notes: [...reasons, ...notes] };
}

/** One file as { attachment, notes }. `beside` are the message's other attachments. */
async function readFile(file, model, beside, { models = [], hears, chat, signal, onProgress }) {
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  const image = imageTypes.includes(file.type) || ["png", "jpg", "jpeg", "webp"].includes(extension);
  const kind = image ? "image" : "text";
  const identity = { id: crypto.randomUUID(), name: file.name, kind };
  if (!supports(model, kind)) throw new Error(`This model does not support ${kind} inputs.`);
  if (!image && isDocument(file)) {
    const { text, scanned, notes } = await readDocument(file, {
      maxBytes: attachmentLimits.textBytes,
      see: extension === "pdf" || file.type === "application/pdf" ? await reading(model, models) : undefined,
      signal,
      onProgress: (...at) => onProgress?.(file.name, ...at),
    });
    // Said in the name, which stays with the file, that a model read it.
    const name = scanned ? `${file.name} (read from a scan)` : file.name;
    return { attachment: { ...identity, name, size: encodedBytes(text), text }, notes };
  }
  if (!image && !textExtensions.includes(extension) && isRecording(file, extension)) {
    const id = await transcriber(hears);
    const { readRecording } = await import("./read-recording.js");
    const { text, notes } = await readRecording(file, {
      model: id,
      maxBytes: attachmentLimits.textBytes,
      chat: { ...chat, model },
      beside: beside.flatMap((a) => a.text ?? []),
      signal,
      onProgress: (at, length, hint) => onProgress?.(file.name, at, length, "", { doing: "Writing out", hint }),
    });
    return { attachment: { ...identity, name: `${file.name} (transcript)`, size: encodedBytes(text), text }, notes };
  }
  if (!image && !textExtensions.includes(extension))
    throw new Error("Choose a PDF, a Word, Excel or PowerPoint file, a recording, or a UTF-8 text or code file.");
  const limit = image ? attachmentLimits.imageBytes : attachmentLimits.textBytes;
  if (file.size === 0 || file.size > limit) throw new Error(`${file.name}: choose a nonempty file under ${image ? "5 MiB" : "128 KiB"}.`);
  const bytes = new Uint8Array(await bytesOf(file));
  if (image) {
    const mime = imageMime(bytes);
    if (!mime) throw new Error(`${file.name}: choose a PNG, JPEG, or WebP image.`);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    return { attachment: { ...identity, size: file.size, url: `data:${mime};base64,${btoa(binary)}` }, notes: [] };
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${file.name}: the file must contain UTF-8 text.`);
  }
  if (text.includes("\0")) throw new Error(`${file.name}: binary files are not supported.`);
  return { attachment: { ...identity, size: file.size, text }, notes: [] };
}

/** Shows in `place`, a status line, which document is being read and how far, with Cancel. */
export function progressLine(place, cancel) {
  const name = document.createElement("span");
  name.className = "wrap-anywhere";
  // Not announced: a screen reader would read out every page.
  const at = document.createElement("span");
  at.setAttribute("aria-hidden", "true");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "md-copy ml-2";
  button.textContent = "Cancel";
  button.addEventListener("click", cancel);
  return (file, n, count, unit, { doing = "Reading", hint } = {}) => {
    if (!button.isConnected) place.replaceChildren(name, " ", at, " ", button);
    const reading = [`${doing} ${file}…`, hint].filter(Boolean).join(" ");
    if (name.textContent !== reading) name.textContent = reading;
    at.textContent = n ? `${unit} ${n} of ${count}`.trim() : "";
  };
}
