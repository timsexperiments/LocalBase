// The copy of a chat that "Continue in a new chat" makes. Loaded when it is chosen.
import { addMessage } from "./chat-core.js";

/** Puts `from`'s settings and messages up to `last` into the empty `chat`. Files get ids of their own. */
export function continued(from, last, chat) {
  const kept = from.messages.slice(0, from.messages.indexOf(last) + 1);
  const { model, instructions, settings, search, think, compaction } = from;
  const title = `${from.title.replace(/ \(continued\)$/, "").slice(0, 48)} (continued)`;
  Object.assign(chat, { title, model, instructions, settings, search, think, ...(kept.some((m) => m.id === compaction?.through) ? { compaction } : {}) });
  for (const { pick, ...m } of kept)
    addMessage(chat, { ...m, ...(m.attachments ? { attachments: m.attachments.map(({ stored, ...a }) => ({ ...a, id: crypto.randomUUID() })) } : {}) });
  return chat;
}
