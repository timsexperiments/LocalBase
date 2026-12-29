// Chat generation tools: a
// tool-calling chat model may create images, speech and text-to-video clips
// with the installed media models the person may use. Models are the
// gateway's own metadata (/_localbase/models).
import { streamText } from "./chat-core.js";

/** The signed-in session ended; the page needs a reload to sign in again. */
export class SessionRequiredError extends Error {
  constructor() {
    super("Your session ended. Reload the page to sign in again.");
    this.name = "SessionRequiredError";
  }
}

/** The sign-in in front of LocalBase (such as Cloudflare Access) expired. */
export class EdgeSignInExpiredError extends SessionRequiredError {
  constructor() {
    super();
    this.message = "Your sign-in expired. Reload to sign in again.";
    this.name = "EdgeSignInExpiredError";
  }
}

// iOS Safari often fails the first requests after a backgrounded tab
// resumes: reads are retried within this window.
const resumeWindowMs = 10_000;
const resumeRetryDelaysMs = [400, 1200];
let shownAt = Number.NEGATIVE_INFINITY;
if (typeof document !== "undefined")
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) shownAt = Date.now();
  });
const resumedRecently = () => Date.now() - shownAt < resumeWindowMs;

function pauseFor(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * fetch for the gateway: redirects are not followed, so an
 * expired edge sign-in reads as such rather than as a network error, and a
 * read that fails right after the tab resumes is retried.
 */
export async function gatewayFetch(path, init = {}) {
  const method = (init.method ?? "GET").toUpperCase();
  const retryable = method === "GET" || method === "HEAD";
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch(path, { ...init, redirect: "manual" });
      break;
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const delay = resumeRetryDelaysMs[attempt];
      if (!retryable || delay === undefined || !resumedRecently())
        throw new Error("Could not reach the gateway. Check the connection and try again.");
      await pauseFor(delay, init.signal);
    }
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw new EdgeSignInExpiredError();
  }
  return response;
}

/** A gateway request as the signed-in person: errors carry the gateway's message. */
export async function api(path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("x-localbase-ui", "1");
  const response = await gatewayFetch(`/app/api${path}`, { ...init, headers, cache: "no-store", credentials: "same-origin" });
  if (!response.ok) {
    const value = await response.json().catch(() => null);
    if (response.status === 401) throw new SessionRequiredError();
    const message = value?.error?.code === "model_unloading"
      ? "The model’s memory was being freed, so this didn’t run. Try again: it loads again when needed."
      : typeof value?.error?.message === "string" ? value.error.message : `Request failed (${response.status}). Try again.`;
    const error = new Error(message);
    error.status = response.status;
    error.code = value?.error?.code;
    throw error;
  }
  if (response.headers.get("content-type")?.includes("text/html")) {
    await response.body?.cancel();
    throw new Error("The gateway returned an unexpected HTML response. Reload this page or try again.");
  }
  return response;
}

export function jsonRequest(body, signal) {
  return { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

// --- models -----------------------------------------------------------------------

export function modelHasCapability(model, capability) {
  const resolution = model.catalog.capabilityResolution;
  if (resolution) return resolution.capabilities.some(({ id }) => id === capability);
  return model.catalog.features.includes(capability);
}

// --- generation settings ----------------------------------------------------------

export const defaultGenerationSettings = () => ({ llm: {}, image: {}, video: {}, tts: {}, stt: {}, embedding: {} });

export function modelGenerationSettings(preferences, modelId) {
  return modelId !== undefined && Object.hasOwn(preferences, modelId) ? preferences[modelId] : defaultGenerationSettings();
}

// Settings arrive from bounded inputs; these checks throw
// for anything out of range.
export const isInt = (v) => Number.isInteger(v);
export function check(ok, field) {
  if (!ok) throw new Error(`Invalid ${field}.`);
}
export const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export function chatParameters(s) {
  check(s.temperature === undefined || (typeof s.temperature === "number" && s.temperature >= 0 && s.temperature <= 2), "temperature");
  check(s.max_tokens === undefined || (isInt(s.max_tokens) && s.max_tokens > 0), "maximum output tokens");
  return defined({ temperature: s.temperature, max_tokens: s.max_tokens });
}

// The chat-completions request; Chat passes one that runs it detached.
const defaultPost = (body, signal) => api("/v1/chat/completions", jsonRequest(body, signal));

/**
 * One chat turn: streams the reply and runs up to four tool
 * calls over at most four rounds, or more with options.web (chat-web.js). Resolves to the protocol messages to keep
 * as the reply's context. options.post makes the chat-completions request
 * (default: directly; Chat runs it detached).
 */
export async function runChat(options) {
  const { model, models, signal, append, web } = options;
  // Making media is loaded for a model that can ask for it.
  const making = options.toolsEnabled && modelHasCapability(model, "tool-calling") && (await import("./chat-tools.js"));
  const makers = making ? making.generationTools(models, model, options.permissions) : [];
  const tools = [...makers, ...(web?.tools ?? [])];
  // One system message: some chat templates take no more.
  const system = [options.instructions?.trim(), makers.length && making.toolSystemPrompt, web?.prompt].filter(Boolean).join("\n\n");
  const history = [...options.messages];
  const result = [];
  const last = (web?.rounds ?? 4) - 1;
  let count = 0;
  const browserIds = new Set(history.flatMap((message) =>
    message.role === "assistant" ? (message.tool_calls ?? []).map((call) => call.id) : message.role === "tool" ? [message.tool_call_id] : []));
  for (let round = 0; round <= last; round++) {
    signal.throwIfAborted();
    let content = "";
    const stream = async () => streamText(
      await (options.post ?? defaultPost)({
        model: model.id,
        stream: true,
        ...chatParameters(modelGenerationSettings(options.preferences ?? {}, model.id).llm),
        messages: system ? [{ role: "system", content: system }, ...history] : history,
        ...(tools.length ? { tools, tool_choice: round === last || (!web && count >= 4) ? "none" : "auto", parallel_tool_calls: false } : {}),
      }, signal),
      (text) => {
        content += text;
        append(text);
      },
      options.reasoning,
    );
    const rawCalls = await stream().catch((error) => {
      if (content || !web?.shorten(error, history)) throw error;
      return stream();
    });
    signal.throwIfAborted();
    // Nine alphanumeric characters work with strict chat templates; the UI owns both sides of each tool call.
    const calls = rawCalls.map((call) => {
      let id;
      do id = crypto.randomUUID().replaceAll("-", "").slice(0, 9);
      while (browserIds.has(id));
      browserIds.add(id);
      return { ...call, id };
    });
    const message = { role: "assistant", content: content || null, ...(calls.length ? { tool_calls: calls } : {}) };
    history.push(message);
    result.push(message);
    if (!calls.length) return result;
    if (!tools.length) throw new Error("This chat model has no available generation tools.");
    const searches = new Set(web && calls.filter((call) => !makers.some((t) => t.function.name === call.function.name)));
    count += calls.length - searches.size;
    if (round === last || count > 4) throw new Error("Generation tool limit reached. Ask to continue in a new turn.");
    for (const call of calls) {
      const response = { role: "tool", tool_call_id: call.id, content: await (searches.has(call) ? web.run(call, history) : making.runTool(call, makers, options)) };
      history.push(response);
      result.push(response);
    }
  }
  throw new Error("Chat round limit reached.");
}
