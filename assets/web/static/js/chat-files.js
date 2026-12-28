// Reads the files chosen in Chat into attachments. chat.js loads this with the first file.
import { attachmentError, attachmentLimits, attachmentStorageError, encodedBytes, imageTypes, supports, textExtensions } from "./attachments.js";
import { bytesOf, isDocument, readDocument } from "./documents.js";

function imageMime(bytes) {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

/**
 * Reads chosen files into attachments, or throws the reason they can't be used. `retained` is what the
 * chat's earlier messages hold. Notes say what isn't in an attachment, and are to be shown.
 */
export async function readAttachments(files, model, existing, { retained = [], signal, onProgress } = {}) {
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
        signal,
        onProgress: (...at) => onProgress?.(file.name, ...at),
      });
      notes.push(...read.notes);
      added.push({ ...identity, size: encodedBytes(read.text), text: read.text });
    } else {
      if (!image && !textExtensions.includes(extension))
        throw new Error("Choose a PDF, or a UTF-8 text or code file. Office documents and archives are not supported.");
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
