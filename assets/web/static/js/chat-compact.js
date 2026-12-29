// Folding a chat's earlier messages into a summary. Loaded when a chat first needs it; what to fold is
// decided in chat-context.js.
import { contextWindow, planFor } from "./chat-context.js";
import { withoutCalls } from "./chat-markup.js";
import { interruptedNote, phaseLabel, touch } from "./chat-core.js";
import { streamText } from "./chat-stream.js";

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
      warning: `Couldn’t summarize earlier messages (${error instanceof Error ? error.message : "Summarization failed."}); they were dropped from the model’s context.`,
    };
  }
}

/** Folds all but the newest turn of a chat that isn't replying, and says how long it takes in its line. */
export async function compactChat({ chat, model, work, storage, post, instructions, announce, warn }) {
  announce(phaseLabel("compacting", 0));
  const tick = setInterval(() => {
    const line = document.querySelector("[data-messages] [data-compacting]");
    if (line) line.textContent = phaseLabel("compacting", (Date.now() - work.compactingSince) / 1000);
  }, 1000);
  try {
    const { compaction } = chat;
    const messages = withoutCalls(chat.messages);
    const context = contextWindow(storage, model);
    const plan = planFor({ chat, model, instructions, messages, compaction, context, force: true });
    if (!plan) return;
    const result = await compact({ model, messages, compaction, ...plan, context, signal: work.controller.signal, post });
    chat.compaction = result.compaction;
    touch(chat, "compaction");
    if (result.warning) warn(result.warning);
    else announce("Earlier messages compacted");
  } finally {
    clearInterval(tick);
  }
}

/** Marks where the folded messages end. */
export function dividerNode(c) {
  const count = `${c.count} earlier message${c.count === 1 ? "" : "s"}`;
  const details = document.createElement("details");
  details.className = "compaction";
  const summary = document.createElement("summary");
  summary.textContent = c.method === "summary" ? `Earlier messages compacted · ${count}` : `Earlier messages dropped from context · ${count}`;
  const body = document.createElement("div");
  body.className = "grid gap-2 pt-2 text-sm";
  const note = (text) => {
    const p = document.createElement("p");
    p.className = "text-muted";
    p.textContent = text;
    return p;
  };
  if (c.method === "dropped") body.append(note("Summarization failed, so these messages are no longer sent to the model. They are still shown above."));
  if (c.summary) {
    const p = document.createElement("p");
    p.className = "whitespace-pre-wrap wrap-anywhere";
    p.textContent = c.summary;
    body.append(p);
  }
  if (c.method === "summary") body.append(note("The model sees this summary instead of the messages above."));
  details.append(summary, body);
  return details;
}
