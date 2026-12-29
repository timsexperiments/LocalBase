// Reads the stream of a chat model's reply. Loaded with the first request of a page.

// --- reasoning -------------------------------------------------------------------

/** Reasoning text carried by a streamed delta, preferring `reasoning`. */
export function deltaReasoning(delta) {
  return delta.reasoning || delta.reasoning_content || "";
}

const open = "<think>";
const close = "</think>";

function partialTag(text, tag) {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length--)
    if (text.endsWith(tag.slice(0, length))) return length;
  return 0;
}

/**
 * Splits streamed content into answer text and inline `<think>` reasoning.
 * Only a leading <think> opens reasoning; a possible partial tag is held
 * back until the next chunk (or flush) resolves it.
 */
export function thinkSplitter() {
  let thinking = false;
  let pending = "";
  let started = false;
  function push(chunk) {
    let text = pending + chunk;
    pending = "";
    let content = "";
    let reasoning = "";
    while (text) {
      if (!thinking) {
        const leading = !started && !content.trim();
        const index = leading ? text.indexOf(open) : -1;
        if (leading && index !== -1 && !text.slice(0, index).trim()) {
          thinking = true;
          started = true;
          text = text.slice(index + open.length);
          continue;
        }
        if (leading && !text.trim()) {
          pending = text;
          break;
        }
        const hold = leading ? partialTag(text.trimStart(), open) : 0;
        if (hold && hold === text.trimStart().length) {
          pending = text;
          break;
        }
        started = true;
        content += text;
        text = "";
      } else {
        const index = text.indexOf(close);
        if (index !== -1) {
          reasoning += text.slice(0, index);
          thinking = false;
          text = text.slice(index + close.length).replace(/^\s+/, "");
          started = true;
          continue;
        }
        const hold = partialTag(text, close);
        reasoning += text.slice(0, text.length - hold);
        pending = text.slice(text.length - hold);
        break;
      }
    }
    return { content, reasoning };
  }
  function flush() {
    const rest = pending;
    pending = "";
    return thinking ? { content: "", reasoning: rest } : { content: rest, reasoning: "" };
  }
  return { push, flush };
}

const isString = (v) => typeof v === "string";
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// --- streaming -------------------------------------------------------------------

export const streamFinishGraceMs = 2000;

/**
 * Reads an OpenAI chat-completions event stream: content
 * and reasoning go to the callbacks; an error event throws its message.
 * Tool-call deltas are collected and returned. ended gets why the model stopped, and the engine's counts.
 */
export async function streamText(response, append, reasoning, ended) {
  if (!response.body) throw new Error("The gateway returned an empty response.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  let finished = false;
  const calls = new Map();
  const splitter = thinkSplitter();
  const emit = (part) => {
    if (part.reasoning) reasoning?.(part.reasoning);
    if (part.content) append(part.content);
  };
  const event = (raw) => {
    const data = raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    if (data === "[DONE]") {
      done = true;
      return;
    }
    const value = JSON.parse(data);
    if (isObject(value?.error) && isString(value.error.message)) throw Object.assign(new Error(value.error.message), { code: value.error.code });
    for (const choice of value.choices ?? []) {
      if (choice.index !== undefined && choice.index !== 0) continue;
      if (choice.finish_reason) {
        finished = true;
        ended?.(choice.finish_reason, value.timings);
      }
      if (!choice.delta) continue;
      const thought = deltaReasoning(choice.delta);
      if (thought) reasoning?.(thought);
      if (choice.delta.content) emit(splitter.push(choice.delta.content));
      for (const delta of choice.delta.tool_calls ?? []) {
        const call = calls.get(delta.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
        call.id += delta.id ?? "";
        call.function.name += delta.function?.name ?? "";
        call.function.arguments += delta.function?.arguments ?? "";
        if (call.id.length > 256 || call.function.name.length > 128 || call.function.arguments.length > 20000)
          throw new Error("Tool call exceeds browser limits.");
        calls.set(delta.index, call);
      }
    }
  };
  try {
    while (!done) {
      const read = reader.read();
      let grace;
      const part = finished
        ? await Promise.race([read, new Promise((resolve) => { grace = setTimeout(() => resolve(null), streamFinishGraceMs); })]).finally(() => clearTimeout(grace))
        : await read;
      if (part === null) {
        // Finished, but the stream tail never arrived: treat it as complete.
        read.catch(() => {});
        done = true;
        break;
      }
      buffer += decoder.decode(part.value, { stream: !part.done });
      buffer = buffer.replace(/\r\n/g, "\n");
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        event(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
      }
      if (part.done) {
        if (buffer.trim()) event(buffer);
        break;
      }
    }
    emit(splitter.flush());
    if (!done) throw new Error("Connection ended before the response finished. You can retry.");
    const result = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    if (result.some((call) => !call.id || !call.function.name) || new Set(result.map((call) => call.id)).size !== result.length)
      throw new Error("Malformed tool call: missing or duplicate ID or missing function name.");
    return result;
  } finally {
    // Never let cleanup of a finished (or aborted) stream block the caller.
    reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
}
