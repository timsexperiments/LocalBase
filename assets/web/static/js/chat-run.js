// One chat turn: the reply streams in, and a tool-calling chat model may make images, speech and
// video clips with the installed models the person may use, or search the web. Loaded with a first message.
import { replyLimits } from "./chat-context.js";
import { streamText } from "./chat-stream.js";
import { api, check, defined, isInt, jsonRequest, modelGenerationSettings, modelHasCapability } from "./tools.js";

export function chatParameters(s) {
  check(s.temperature === undefined || (typeof s.temperature === "number" && s.temperature >= 0 && s.temperature <= 2), "temperature");
  check(s.max_tokens === undefined || (isInt(s.max_tokens) && s.max_tokens > 0), "maximum output tokens");
  return defined({ temperature: s.temperature, max_tokens: s.max_tokens });
}

// The chat-completions request; Chat passes one that runs it detached.
const defaultPost = (body, signal) => api("/v1/chat/completions", jsonRequest(body, signal));

/**
 * One chat turn: streams the reply and runs up to four tool
 * calls over at most four rounds. With options.web (chat-web.js) there are more rounds, and after four media
 * calls only the web's tools are left. Resolves to the protocol messages to keep
 * as the reply's context. options.post makes the chat-completions request
 * (default: directly; Chat runs it detached).
 *
 * options.goOn (chat-context.js goingOn) goes on from a reply that stopped early: append gets only what is new.
 * options.cut({messages, text, reasoning, limits, counts}) is told of a reply that ran out of room, with what it
 * did before its last words, and those. options.think has a model that can switch think first, or not.
 */
export async function runChat(options) {
  const { model, models, signal, append, web } = options;
  // Making media is loaded for a model that can ask for it.
  const making = options.toolsEnabled && modelHasCapability(model, "tool-calling") && (await import("./chat-tools.js"));
  const makers = making ? making.generationTools(models, model, options.permissions) : [];
  const tools = [...makers, ...(web?.tools ?? [])];
  // One system message: some chat templates take no more.
  const system = [options.instructions?.trim(), makers.length && making.toolSystemPrompt, web?.prompt].filter(Boolean).join("\n\n");
  const { goOn, context } = options;
  const history = [...options.messages, ...(goOn?.messages ?? [])];
  const result = [...(goOn?.messages ?? [])];
  const last = (web?.rounds ?? 4) - 1;
  let count = 0;
  let looked = false, reminded = false, wrote = false;
  const browserIds = new Set(history.flatMap((message) =>
    message.role === "assistant" ? (message.tool_calls ?? []).map((call) => call.id) : message.role === "tool" ? [message.tool_call_id] : []));
  for (let round = 0; round <= last; round++) {
    signal.throwIfAborted();
    let content = "", thoughts = "", end, counts, limits;
    const start = round === 0 ? goOn?.last : undefined;
    const offered = web && count >= 4 ? web.tools : tools;
    const stream = async () => {
      const messages = [...(system ? [{ role: "system", content: system }] : []), ...history, ...(start ? [start] : [])];
      const chosen = chatParameters(modelGenerationSettings(options.preferences ?? {}, model.id).llm);
      limits = context ? replyLimits({ context, messages, tools: offered, chosen: chosen.max_tokens }) : {};
      return streamText(await (options.post ?? defaultPost)({
        model: model.id,
        stream: true,
        ...chosen,
        ...limits,
        messages,
        ...(options.think === undefined ? {} : { chat_template_kwargs: { enable_thinking: options.think } }),
        ...(start ? { continue_final_message: "content", add_generation_prompt: false } : {}),
        ...(tools.length ? { tools: offered, tool_choice: round === last || (!web && count >= 4) ? "none" : "auto", parallel_tool_calls: false } : {}),
      }, signal), (text) => {
        content += text;
        append(text);
      }, (text) => {
        thoughts += text;
        options.reasoning?.(text);
      }, (reason, timings) => ([end, counts] = [reason, timings]));
    };
    const rawCalls = await stream().catch((error) => {
      if (content || !web?.shorten(error, history)) throw error;
      return stream();
    });
    signal.throwIfAborted();
    const text = (start?.content ?? "") + content;
    if (end === "length") {
      // A call it was writing is only half there, so it doesn't run.
      options.cut?.({ messages: [...result], text, reasoning: (start?.reasoning_content ?? "") + thoughts, limits, counts });
      return text ? [...result, { role: "assistant", content: text }] : result;
    }
    // Nine alphanumeric characters work with strict chat templates; the UI owns both sides of each tool call.
    const calls = rawCalls.map((call) => {
      let id;
      do id = crypto.randomUUID().replaceAll("-", "").slice(0, 9);
      while (browserIds.has(id));
      browserIds.add(id);
      return { ...call, id };
    });
    // Some models answer only in their thoughts once a tool has told them something. They are asked once more,
    // unless the reply says something already.
    wrote ||= !!text.trim();
    if (looked && !calls.length && !wrote && !reminded && round < last) {
      reminded = true;
      history.push({ role: "user", content: "Write your answer to me now." });
      continue;
    }
    if (calls.length && !tools.length) {
      // None was offered, so none runs. In the reply's text it is explained like one the model wrote there.
      for (const { function: { name, arguments: given } } of calls) {
        const said = `${content && "\n"}<tool_call>${JSON.stringify({ name, arguments: given.trim().startsWith("{") ? given : {} })}</tool_call>`;
        content += said;
        append(said);
      }
      calls.length = 0;
    }
    const words = (start?.content ?? "") + content;
    if (!words && !calls.length) return result; // it is no message to a model
    const message = { role: "assistant", content: words || null, ...(calls.length ? { tool_calls: calls } : {}) };
    history.push(message);
    result.push(message);
    if (!calls.length) return result;
    const searches = new Set(web && calls.filter((call) => !makers.some((t) => t.function.name === call.function.name)));
    if (round === last || (!web && count + calls.length > 4)) throw new Error("Generation tool limit reached. Ask to continue in a new turn.");
    looked = searches.size > 0;
    for (const call of calls) {
      const content = await (searches.has(call) ? web.run(call, history)
        : ++count > 4 ? "No more media in this reply. Answer with what you have."
        : making.runTool(call, makers, options));
      const response = { role: "tool", tool_call_id: call.id, content };
      history.push(response);
      result.push(response);
    }
  }
  throw new Error("Chat round limit reached.");
}
