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

/** The longest reply Chat asks for: a model that never stops ends here. */
const mostReply = 32_768;
/** What a reply may always have, as the estimates can be wrong. The engine stops where its context ends. */
const leastReply = 4096;
/** The most a model may think in one go. */
const mostThinking = 8192;

/**
 * The limits of one request: a reply gets the room its context has left, or what the person set. Thinking gets
 * at most half of that, and the engine then has the model answer, so there is room for the answer.
 */
export function replyLimits({ context, messages, tools = [], chosen }) {
  const room = context - estimateTokens(messages) - (tools.length ? estimateTextTokens(JSON.stringify(tools)) : 0);
  const limit = chosen ?? Math.min(mostReply, Math.max(leastReply, room));
  return { max_tokens: limit, reasoning_budget_tokens: Math.min(mostThinking, Math.floor(Math.min(limit, Math.max(512, room)) / 2)) };
}

/** Whether a chat's model is to think first, or undefined for one that can't be told. */
export const thinks = (chat, model) => (model?.thinks ? chat.think === "on" : undefined);

/**
 * What a reply that ended for want of room can do: "room", go on once it is asked to, or "full", as it fills
 * the context by itself. `counts` are the engine's, which show the real context if that is what ended it. The
 * answer keeps as `rest` what it is gone on from, unless what its tools said takes too much to be sent again.
 */
export function cutOf({ storage, model, messages, answer, limits, counts, ...rest }) {
  const used = (counts?.prompt_n ?? 0) + (counts?.cache_n ?? 0) + (counts?.predicted_n ?? 0);
  if (counts && used && counts.predicted_n < limits.max_tokens) learnContext(storage, model.id, used);
  const context = contextWindow(storage, model);
  if (estimateTokens(rest.did) < context / 4) answer.rest = rest;
  const question = messages.findLast(({ role }) => role === "user");
  const needs = estimateTokens([...(question ? [question] : []), { role: "assistant", content: answer.text }]);
  return needs > context * 0.9 ? "full" : "room";
}

/**
 * The messages that have the engine go on from a reply, as if it had never stopped. `rest` is what that reply did
 * before its last words and those, known only on the page that got it. Thoughts are sent closed, so the model writes its answer next; what matters most is at their end.
 */
export function goingOn({ text, reasoning = "", rest }, context) {
  const whole = rest ?? { did: [], text, reasoning };
  const characters = Math.max(0, Math.floor((context / 2 - estimateTokens(whole.did) - estimateTextTokens(whole.text)) * 3));
  const thoughts = whole.reasoning.slice(Math.max(0, whole.reasoning.length - characters));
  return { messages: whole.did, last: { role: "assistant", content: whole.text, ...(thoughts ? { reasoning_content: thoughts } : {}) } };
}

const fixedOverhead = (chat, instructions, context) => toolOverhead + estimateTextTokens(instructions) + (chat.own ? ownRoom(context) : 0);

/** How much of a message one file may take: what fits beside the instructions and tools, less some for the questions after it. */
export const roomForFile = ({ chat, model, instructions, storage }) => {
  const context = contextWindow(storage, model);
  const budget = promptBudget(context, modelGenerationSettings(chat.settings ?? {}, model.id).llm.max_tokens);
  return Math.floor((budget - fixedOverhead(chat, instructions, context)) * 0.8);
};

/**
 * What to fold of a chat before its next message. Room is always kept for the tools and the system message, and
 * for `from`, a reply that is gone on with.
 */
export const planFor = ({ chat, model, instructions, context, from, ...given }) => planCompaction({
  ...given,
  overhead: fixedOverhead(chat, instructions, context) + (from ? estimateTextTokens(from.text) : 0),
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
