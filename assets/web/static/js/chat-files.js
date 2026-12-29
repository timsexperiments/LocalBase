// Reads the files chosen in Chat into attachments. chat.js loads this with the first file.
import { attachmentError, attachmentLimits, attachmentStorageError, encodedBytes, imageTypes, supports, textExtensions } from "./attachments.js";
import { api } from "./tools.js";
import { bytesOf, isDocument, readDocument } from "./documents.js";

function imageMime(bytes) {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

const sees = (inputs) => inputs?.includes("image");

/** For a PDF's scanned pages: the chat's model when it sees, or what to do about one that doesn't. */
async function reading(model, models) {
  if (supports(model, "image")) return {
    name: model.name,
    read: async (...page) => (await import("./read-picture.js")).readPicture(model.id, ...page),
  };
  const ready = models.filter((m) => m.ready && sees(m.inputs));
  const chosen = `${model.name} can’t see pictures.`;
  if (ready.length) return { advice: `${chosen} To have them read, choose ${ready[0].name} for this chat and attach the file again.` };
  let smallest;
  try {
    const { data } = await (await api("/_localbase/models")).json();
    smallest = data.filter(({ catalog: c }) => c.kind === "llm" && !c.features.includes("decision") && sees(c.inputModalities))
      .toSorted((a, b) => a.catalog.memory.storageEstimateGb - b.catalog.memory.storageEstimateGb)[0]?.catalog.displayName;
  } catch {
    // The advice goes without a name.
  }
  return { advice: `${chosen} To have them read, get one that can under Models${smallest ? `, such as ${smallest}` : ""}.` };
}

/**
 * Reads chosen files into attachments, or throws the reason they can't be used. `retained` is what the
 * chat's earlier messages hold. Notes say what isn't in an attachment, and are to be shown.
 */
export async function readAttachments(files, model, existing, { retained = [], models = [], signal, onProgress } = {}) {
  if (files.length + existing.length > attachmentLimits.count) throw new Error("Attach up to 4 files per message.");
  const added = [], notes = [];
  for (const file of files) {
    const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
    const image = imageTypes.includes(file.type) || ["png", "jpg", "jpeg", "webp"].includes(extension);
    const kind = image ? "image" : "text";
    const identity = { id: crypto.randomUUID(), name: file.name, kind };
    if (!supports(model, kind)) throw new Error(`This model does not support ${kind} inputs.`);
    if (!image && isDocument(file)) {
      const read = await readDocument(file, {
        maxBytes: attachmentLimits.textBytes,
        see: extension === "pdf" || file.type === "application/pdf" ? await reading(model, models) : undefined,
        signal,
        onProgress: (...at) => onProgress?.(file.name, ...at),
      });
      notes.push(...read.notes);
      // Said in the name, which stays with the file, that a model read it.
      const name = read.scanned ? `${file.name} (read from a scan)` : file.name;
      added.push({ ...identity, name, size: encodedBytes(read.text), text: read.text });
    } else {
      if (!image && !textExtensions.includes(extension))
        throw new Error("Choose a PDF, a Word, Excel or PowerPoint file, or a UTF-8 text or code file.");
      const limit = image ? attachmentLimits.imageBytes : attachmentLimits.textBytes;
      if (file.size === 0 || file.size > limit) throw new Error(`${file.name}: choose a nonempty file under ${image ? "5 MiB" : "128 KiB"}.`);
      const bytes = new Uint8Array(await bytesOf(file));
      if (image) {
        const mime = imageMime(bytes);
        if (!mime) throw new Error(`${file.name}: choose a PNG, JPEG, or WebP image.`);
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        added.push({ ...identity, size: file.size, url: `data:${mime};base64,${btoa(binary)}` });
      } else {
        let text;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new Error(`${file.name}: the file must contain UTF-8 text.`);
        }
        if (text.includes("\0")) throw new Error(`${file.name}: binary files are not supported.`);
        added.push({ ...identity, size: file.size, text });
      }
    }
    const error = attachmentError([...existing, ...added], model);
    if (error) throw new Error(error);
    const retainedError = attachmentStorageError([...retained, ...existing, ...added]);
    if (retainedError) throw new Error(retainedError);
  }
  return { added, notes };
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
  return (file, n, count, unit) => {
    if (!button.isConnected) place.replaceChildren(name, " ", at, " ", button);
    const reading = `Reading ${file}…`;
    if (name.textContent !== reading) name.textContent = reading;
    at.textContent = n ? `${unit} ${n} of ${count}` : "";
  };
}
