// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Finds out by trying whether a model calls tools. A chat template only says that it was made to, which can be
 * wrong either way. A loaded model that nobody is using is asked, once per file, chat template and engine, to
 * call a tool that does nothing. The question goes straight to the engine, so it is in no usage, request log or queue.
 */
import { Effect, Option } from "effect"
import { type Geometry, kvCacheBytes } from "../gguf/gguf.ts"
import { makeFetch } from "../localhttp/localhttp.ts"
import { errorText } from "../shared/errors.ts"
import { isObject } from "../shared/guards.ts"
import type { Store } from "../store/handle.ts"
import type { ToolSubject } from "../store/records.ts"
import type { Endpoint } from "./access.ts"
import type { SpareTime } from "./supervisor.ts"
import { ToolUse } from "./toolUse.ts"

/** Tries begun, however they ended. After these a model stays unknown until its file, template or engine changes. */
export const MAX_TRIES = 12
/** Most tokens of an answer, and of one with its question. */
const ANSWER_TOKENS = 256
const TRY_TOKENS = 512
/** A slower answer says nothing about the model. */
const TRY_LIMIT_MS = 30_000

const TOOL = "report_number"

const QUESTIONS = [
  "Use the tool to report the number 42.",
  `Call ${TOOL} with the number 7.`,
  "Report the number 318. Do it with the tool you were given, not in words."
] as const

/** Streamed, because the engine only notices at its next piece of a stream that nobody is waiting any more. */
const question = (nth: number) => ({
  stream: true,
  messages: [{ role: "user", content: QUESTIONS[nth % QUESTIONS.length] }],
  tools: [
    {
      type: "function",
      function: {
        name: TOOL,
        description: "Reports a number.",
        parameters: {
          type: "object",
          properties: { number: { type: "integer", description: "The number to report" } },
          required: ["number"]
        }
      }
    }
  ],
  temperature: 0,
  max_tokens: ANSWER_TOKENS,
  chat_template_kwargs: { enable_thinking: false }
})

/** "call": a valid call, whatever the number. "none": an answer without one. "unclear": it says neither. */
export type Answer = "call" | "none" | "unclear"

/** Reads a whole event stream. One that broke off or reports an error has no finish reason, so it is unclear. */
export const readAnswer = (use: ToolUse, events: string): Answer => {
  let finish: unknown
  for (const line of events.split("\n")) {
    const data = line.startsWith("data:") ? line.slice(5).trim() : "[DONE]"
    if (data === "[DONE]") continue
    const event: unknown = JSON.parse(data)
    if (!isObject(event)) return "unclear"
    use.observe(event)
    const choice: unknown = Array.isArray(event["choices"]) ? event["choices"][0] : undefined
    if (isObject(choice)) finish = choice["finish_reason"] ?? finish
  }
  if (finish === undefined) return "unclear"
  if (use.tried()) return use.called((args) => typeof args["number"] === "number") ? "call" : "unclear"
  return finish === "stop" ? "none" : "unclear"
}

const localFetch = makeFetch(TRY_LIMIT_MS)

export interface Held {
  /** Tokens the engine has read and written since it started. */
  readonly tokens: number
  /** Requests it has had, without the tries. */
  readonly requests: number
  readonly tries: number
}

/** Tokens between the points an engine keeps in a long prompt. */
const POINT_EVERY = 8192

/**
 * Estimates the memory llama-server needs to put aside the conversations it has seen, and these tries. A model with
 * a sliding window or a recurrent state also keeps points to go back to, each as large as that state: at the start,
 * three at the end of each prompt, and one now and then between them.
 *
 * It is no upper bound: the engine doesn't count tokens it reuses, so chats with the same opening count it once.
 */
export const heldBytes = (g: Geometry, kvType: string, { tokens, requests, tries }: Held): number => {
  const all = (n: number) => kvCacheBytes(g, n, 1, kvType, kvType)
  const point = (n: number) => kvCacheBytes({ ...g, fullKVHeads: 0 }, n, 1, kvType, kvType)
  const chats = all(tokens) + (3 * requests + 1 + Math.floor(tokens / POINT_EVERY)) * point(tokens)
  return chats + tries * (all(TRY_TOKENS) + 4 * point(TRY_TOKENS))
}

/** Tokens the engine has read and written since it started; undefined when it doesn't say. */
const tokensSeen = ({ baseUrl, headers }: Endpoint): Effect.Effect<number | undefined> =>
  Effect.tryPromise(async (signal) => {
    const answer = await localFetch(`${baseUrl}/metrics`, { headers, signal })
    const text = await answer.text()
    const count = (name: string) => Number(new RegExp(`^llamacpp:${name} (\\S+)$`, "m").exec(text)?.[1])
    const sum = count("prompt_tokens_total") + count("tokens_predicted_total")
    return answer.status === 200 && Number.isFinite(sum) ? sum : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))

const ask = ({ baseUrl, headers }: Endpoint, nth: number): Effect.Effect<Answer> =>
  Effect.tryPromise(async (signal) => {
    const asked = question(nth)
    const answer = await localFetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(asked),
      signal
    })
    const events = await answer.text()
    const use = ToolUse.of(asked)
    return answer.status === 200 && use !== undefined ? readAnswer(use, events) : "unclear"
  }).pipe(Effect.orElseSucceed((): Answer => "unclear"))

/**
 * Tries until it is known, the tries are used up or the model stops. An unclear answer ends it for this load; a
 * try that a request cut short is made again once there is time.
 *
 * The engine puts the conversation it holds aside for a try, but drops one that is too large for its prompt cache,
 * and the next message would wait while all of it is read again. fits says whether there is room, by an estimate.
 */
export const checkTools = (
  store: Store,
  endpoint: Endpoint,
  subject: ToolSubject,
  spare: SpareTime,
  fits: (tokens: number, tries: number) => boolean
) => {
  let tries = 0
  const seen = store.toolCheckFor(subject.modelId, subject.artifactSha256)
  const oneTry = Effect.gen(function* () {
    // Another chat may have shown it while this waited.
    const { usesTools, misses = 0 } = (yield* seen) ?? {}
    if (usesTools !== undefined) return "call"
    const tokens = yield* tokensSeen(endpoint)
    if (tokens === undefined || !fits(tokens, tries + 1)) return "no room"
    tries++
    yield* store.beginToolTry(subject) // before it is asked, so that one that ends LocalBase counts too
    const answer = yield* ask(endpoint, misses)
    if (answer === "call") yield* store.recordToolsWork(subject)
    if (answer === "none") yield* store.recordToolMiss(subject)
    return answer
  })
  return Effect.gen(function* () {
    while (true) {
      const before = yield* seen
      if (before?.usesTools !== undefined || (before?.tries ?? 0) >= MAX_TRIES) return
      const tried = yield* spare(oneTry)
      if (tried === "stopped") return
      if (Option.isNone(tried)) continue
      if (tried.value === "unclear" || tried.value === "no room") return
      const { usesTools } = (yield* seen) ?? {}
      if (usesTools === undefined) continue
      yield* Effect.logInfo(`Tried whether ${subject.modelId} uses tools: ${usesTools ? "yes" : "no"}.`).pipe(
        Effect.annotateLogs({
          event: "runtime.tools-tried",
          category: "runtime",
          runtime: "llm",
          model_id: subject.modelId,
          uses_tools: usesTools
        })
      )
    }
  }).pipe(
    Effect.catch((e) =>
      Effect.logDebug("Could not find out whether a model uses tools.").pipe(
        Effect.annotateLogs({ runtime: "llm", model_id: subject.modelId, error: errorText(e) })
      )
    )
  )
}
