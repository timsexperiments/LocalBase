// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Finds out by trying whether a model calls tools. A chat template only says that it was made to, which can be
 * wrong either way. A loaded model that nobody is using is asked, once per file, chat template and engine, to
 * call a tool that does nothing. The question goes straight to the engine, so it is in no usage, request log or queue.
 */
import { Effect, Option } from "effect"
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
  max_tokens: 512,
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
 */
export const checkTools = (store: Store, endpoint: Endpoint, subject: ToolSubject, spare: SpareTime) => {
  const seen = store.toolCheckFor(subject.modelId, subject.artifactSha256)
  const oneTry = Effect.gen(function* () {
    // Another chat may have shown it while this waited.
    const { usesTools, misses = 0 } = (yield* seen) ?? {}
    if (usesTools !== undefined) return "call"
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
      if (tried.value === "unclear") return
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
