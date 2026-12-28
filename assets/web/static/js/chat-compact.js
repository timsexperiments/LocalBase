// Folding a chat's earlier messages into a summary. Loaded when a chat first needs it; what to fold is
// decided in chat-context.js.
import { interruptedNote, streamText } from "./chat-core.js";

function middle(text, limit) {
  if (text.length <= limit) return text;
  const half = Math.max(0, Math.floor((limit - 20) / 2));
  return `${text.slice(0, half)}\n[… ${text.length - half * 2} characters omitted …]\n${text.slice(-half)}`;
}

/** Plain-text transcript for the summarizer; reasoning and media are omitted. */
export function transcript(messages, characters) {
  const entries = messages.flatMap((message) => {
    const names = (message.attachments ?? []).map(({ name }) => name);
    const media = message.artifacts?.filter((a) => a.state === "complete");
    const notes = [
      ...(names.length ? [`[attached: ${names.join(", ")}]`] : []),
      ...(message.attachmentsMissing && !names.length ? ["[attachments not available]"] : []),
      ...(media?.length ? [`[generated: ${media.map((a) => a.label).join(", ")}]`] : []),
      ...(message.interrupted ? [interruptedNote] : []),
    ];
    const text = [message.text.trim(), ...notes].filter(Boolean).join("\n");
    return text ? [{ role: message.role === "user" ? "User" : "Assistant", text }] : [];
  });
  const share = Math.max(400, Math.floor(characters / (entries.length || 1)));
  return entries.map(({ role, text }) => `${role}: ${middle(text, share)}`).join("\n\n");
}

export function stripThinking(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*$/, "").trim();
}

const summaryPrompt =
  "You compress chat history. Write a concise summary of the conversation below as short bullet points. Preserve facts, decisions, names, numbers, file names, code identifiers, user preferences, and open questions. Do not add commentary, do not answer the conversation, and do not mention that you are summarizing.";

/** The summarizer request body. */
export function summaryRequest(options) {
  const maxTokens = Math.min(2048, Math.floor(options.context / 4));
  // ~3 characters per token keeps the summarizer prompt within ~60% of context.
  const characters = Math.max(2000, Math.floor(options.context * 0.6 * 3));
  const previous = options.previous ? `Earlier summary:\n${middle(options.previous, Math.floor(characters / 4))}\n\n` : "";
  return {
    model: options.model.id,
    stream: true,
    temperature: 0.2,
    max_tokens: maxTokens,
    // Reasoning templates would otherwise spend the budget thinking.
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: "system", content: summaryPrompt },
      { role: "user", content: `${previous}Conversation:\n${transcript(options.messages, characters - previous.length)}` },
    ],
  };
}

/**
 * Asks the chat model for a summary; throws when it fails or returns nothing.
 * `post(body, signal)` sends a chat-completions request and resolves to an ok
 * Response (or throws).
 */
export async function summarize(options) {
  let content = "";
  await streamText(await options.post(summaryRequest(options), options.signal), (text) => {
    content += text;
  });
  const summary = stripThinking(content);
  if (!summary) throw new Error("The model returned an empty summary.");
  return summary.length > 12_000 ? `${summary.slice(0, 12_000)}…` : summary;
}

/**
 * Compacts `covered` into the conversation's summary. If summarization fails
 * (and was not cancelled), falls back to dropping those messages from context.
 */
export async function compact(options) {
  const previous = options.compaction && options.messages.some(({ id }) => id === options.compaction?.through) ? options.compaction : undefined;
  const count = (previous?.count ?? 0) + options.covered.length;
  try {
    const summary = await summarize({ ...options, messages: options.covered, previous: previous?.summary });
    return { compaction: { through: options.through.id, summary, method: "summary", count } };
  } catch (error) {
    options.signal.throwIfAborted();
    return {
      // Keep the previous summary; only the newly covered turns are lost.
      compaction: { through: options.through.id, summary: previous?.summary ?? "", method: "dropped", count },
      error: error instanceof Error ? error.message : "Summarization failed.",
    };
  }
}
