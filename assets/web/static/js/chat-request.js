// Whether a chat can be sent, with its files. Loaded when a message is sent.
import { attachmentError, attachmentLimits, attachmentStorageError, encodedBytes } from "./attachments.js";
import { messageToChat } from "./chat-core.js";

function conversationAttachmentError(messages, model) {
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

/** Why these messages can't be sent to the model, or null. */
export function chatRequestError(messages, model) {
  const problem = conversationAttachmentError(messages, model);
  if (problem) return problem;
  if (encodedBytes(JSON.stringify(messages.flatMap(messageToChat))) > attachmentLimits.requestBytes)
    return "This conversation is too large to send. Start a new conversation with a shorter prompt or fewer attachments.";
  return null;
}
