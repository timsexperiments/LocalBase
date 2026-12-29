// How much of a chat its model can take, and what to fold when it is more. Loaded with the first message sent.
import { chatContext, visibleMessages } from "./chat-core.js";
import { modelGenerationSettings } from "./tools.js";

/** Compact once the prompt would use this share of the context window. */
export const compactionRatio = 0.75;
/** The browser can't see the runtime slot context; assume this until an overflow reports it. */
export const assumedRuntimeContext = 32_768;
const fallbackContext = 8192;
const messageOverhead = 8;
const imageTokens = 1024;
/** Tool schemas and the tool system prompt Chat adds. */
export const toolOverhead = 1500;
/** The most the definitions of a person's own tools may take of a context. */
export const ownRoom = (context) => Math.min(4000, Math.floor(context / 4));
export const contextKey = "localbase.playground.context.v1";

/** Rough token count: ~3.5 ASCII characters per token, one per other char. */
export function estimateTextTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3.5) + other;
}

export function estimateTokens(messages) {
  let total = 0;
  for (const message of messages) {
    total += messageOverhead;
    if (typeof message.content === "string") total += estimateTextTokens(message.content);
    else if (Array.isArray(message.content))
      for (const part of message.content) total += part.type === "text" ? estimateTextTokens(part.text) : imageTokens;
    if (message.role === "assistant")
      for (const call of message.tool_calls ?? [])
        total += messageOverhead + estimateTextTokens(call.function.name + call.function.arguments);
  }
  return total;
}

function learnedContexts(storage) {
  try {
    const value = JSON.parse(storage.getItem(contextKey) ?? "{}");
    if (!value || typeof value !== "object") return {};
    return Object.fromEntries(Object.entries(value).filter((e) => typeof e[1] === "number" && Number.isInteger(e[1]) && e[1] > 0));
  } catch {
    return {};
  }
}

/** Context size reported by a llama.cpp overflow error, if the text is one. */
export function overflowContext(message) {
  const match = /available context size \((\d+) tokens\)/i.exec(message);
  const size = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(size) && size > 0 ? size : null;
}

/** Remembers a model's runtime context; returns false if unchanged. */
export function learnContext(storage, modelId, size) {
  const contexts = learnedContexts(storage);
  if (contexts[modelId] === size) return false;
  try {
    storage.setItem(contextKey, JSON.stringify({ ...contexts, [modelId]: size }));
  } catch {
    // Best-effort; the next overflow reports the size again.
  }
  return true;
}

/** Best known runtime context for a chat model ({id, context}). */
export function contextWindow(storage, model) {
  const learned = learnedContexts(storage)[model.id];
  if (learned) return learned;
  return model.context ? Math.min(model.context, assumedRuntimeContext) : fallbackContext;
}

/** Prompt budget: leave room for the reply and stay under the ratio. */
export function promptBudget(context, maxTokens) {
  const reserve = Math.min(maxTokens ?? 1024, Math.floor(context / 2));
  return Math.floor(Math.min(context * compactionRatio, context - reserve));
}

const fixedOverhead = (chat, instructions, context) => toolOverhead + estimateTextTokens(instructions) + (chat.own ? ownRoom(context) : 0);

/** How much of a message one file may take: what fits beside the instructions and tools, less some for the questions after it. */
export const roomForFile = ({ chat, model, instructions, storage }) => {
  const context = contextWindow(storage, model);
  const budget = promptBudget(context, modelGenerationSettings(chat.settings ?? {}, model.id).llm.max_tokens);
  return Math.floor((budget - fixedOverhead(chat, instructions, context)) * 0.8);
};

/** What to fold of a chat before its next message. Room is always kept for the tools and the system message. */
export const planFor = ({ chat, model, instructions, context, ...given }) => planCompaction({
  ...given,
  overhead: fixedOverhead(chat, instructions, context),
  budget: promptBudget(context, modelGenerationSettings(chat.settings ?? {}, model.id).llm.max_tokens),
});

/**
 * Chooses the messages to fold so the prompt fits `budget`, keeping at least
 * the newest turn (a user message and what follows it) verbatim.
 */
export function planCompaction(options) {
  const { messages, compaction, budget } = options;
  const overhead = options.overhead ?? 0;
  const visible = visibleMessages(messages, compaction);
  const starts = visible.flatMap((message, index) => (message.role === "user" ? [index] : []));
  const fits = (kept, extra) => overhead + estimateTokens(chatContext(kept)) + extra <= budget;
  if (!options.force && fits(visible, compaction ? estimateTextTokens(compaction.summary) + 40 : 0)) return null;
  for (let keep = options.keepTurns ?? 2; keep >= 1; keep--) {
    const start = starts.at(-keep);
    if (start === undefined || start === 0) continue;
    const kept = visible.slice(start);
    // Leave room for the summary that will replace the covered turns.
    if (options.force || keep === 1 || fits(kept, Math.min(2048, Math.floor(budget / 4))))
      return { covered: visible.slice(0, start), through: visible[start - 1] };
  }
  return null;
}
