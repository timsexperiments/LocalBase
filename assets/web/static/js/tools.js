// What requests to the gateway from Chat and Studio share: the call itself, what a model can do, and the
// settings it generates with. Models are the gateway's own metadata (/_localbase/models).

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
