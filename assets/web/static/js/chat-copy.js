// A new chat that begins as another one did. Loaded when a chat is continued in a new one.
import { addMessage } from "./chat-core.js";

/** Puts what `from` holds up to a message, with its files and what was set for it, in `chat`, a new one. */
export function copyUpTo(last, from, chat) {
  const kept = from.messages.slice(0, from.messages.indexOf(last) + 1);
  const { model, instructions, settings, search, think, compaction } = from;
  const title = `${from.title.replace(/ \(continued\)$/, "").slice(0, 48)} (continued)`;
  Object.assign(chat, { title, model, instructions, settings, search, think, ...(kept.some((m) => m.id === compaction?.through) ? { compaction } : {}) });
  for (const { pick, ...m } of kept)
    addMessage(chat, { ...m, ...(m.attachments ? { attachments: m.attachments.map(({ stored, ...a }) => ({ ...a, id: crypto.randomUUID() })) } : {}) });
  return chat;
}
