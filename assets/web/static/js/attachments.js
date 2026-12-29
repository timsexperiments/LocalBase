// Chat attachments: text, code, PDF and Office files and recordings for every
// chat model, PNG/JPEG/WebP images for models that accept images. Files are
// read in the browser (chat-files.js) and sent inline. A model
// here is the page's chat model JSON: {inputs: ["text", "image", …]}.
import { messageToChat } from "./chat-core.js";

export const textExtensions = ["txt", "md", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml", "log", "js", "jsx", "ts", "tsx", "py", "go", "rs", "java", "c", "h", "cpp", "css", "html", "sql", "sh", "toml"];
export const imageTypes = ["image/png", "image/jpeg", "image/webp"];
export const recordingExtensions = ["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac", "webm", "mp4", "m4v", "mov"];
export const attachmentLimits = {
  count: 4,
  imageBytes: 5 * 1024 * 1024,
  textBytes: 128 * 1024,
  totalTextBytes: 256 * 1024,
  conversationBytes: 16 * 1024 * 1024,
  requestBytes: 20 * 1024 * 1024,
};

const encoder = new TextEncoder();
export const encodedBytes = (value) => encoder.encode(value).byteLength;
const attachmentBytes = (a) => encodedBytes(a.name) + (a.kind === "image" ? (a.url?.length ?? 0) : a.size);

export function attachmentStorageError(attachments) {
  if (attachments.reduce((bytes, a) => bytes + attachmentBytes(a), 0) > attachmentLimits.conversationBytes)
    return "The files in one chat must total 16 MiB or less. Remove a file, or start a new chat.";
  return null;
}

export const supports = (model, kind) => !!model?.inputs?.includes(kind);

export function attachmentAccept(model) {
  return [...(supports(model, "text") ? [...[...textExtensions, "pdf", "docx", "docm", "xlsx", "xlsm", "pptx", "pptm", ...recordingExtensions].map((e) => `.${e}`), "audio/*"] : []), ...(supports(model, "image") ? imageTypes : [])].join(",");
}

export function attachmentError(attachments, model) {
  if (attachments.length > attachmentLimits.count) return "Attach up to 4 files per message.";
  for (const a of attachments)
    if (!supports(model, a.kind)) return `Choose a model that supports ${a.kind} inputs, or remove ${a.name}.`;
  if (attachments.reduce((bytes, a) => bytes + (a.kind === "text" ? a.size : 0), 0) > attachmentLimits.totalTextBytes)
    return "Text attachments must total 256 KiB or less.";
  return null;
}

export function conversationAttachmentError(messages, model) {
  // A file that is gone isn't sent, so it can't stop the rest.
  const sent = messages.map((m) => (m.attachments ?? []).filter((a) => !a.gone));
  const retainedError = attachmentStorageError(sent.flat());
  if (retainedError) return retainedError;
  for (const attachments of sent) {
    const error = attachmentError(attachments, model);
    if (error) return error;
  }
  return null;
}

export function chatRequestError(messages, model) {
  const problem = conversationAttachmentError(messages, model);
  if (problem) return problem;
  if (encodedBytes(JSON.stringify(messages.flatMap(messageToChat))) > attachmentLimits.requestBytes)
    return "This conversation is too large to send. Start a new conversation with a shorter prompt or fewer attachments.";
  return null;
}
