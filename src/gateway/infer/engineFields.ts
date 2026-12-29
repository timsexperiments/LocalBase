// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What of llama-server's own request fields a chat may use. A field that isn't listed here is passed on:
 * sampling (top_k, min_p, dry_*, mirostat*, samplers), chat_template_kwargs, reasoning_*, timings and the
 * rest act on the request that sends them alone. To check the list after moving the pinned engine, read
 * make_llama_cmpl_schema in its tools/server/server-schema.cpp, and what server-context.cpp reads beside it.
 */
import { Result } from "effect"
import { type JsonObject, prepare, type StructuredOutputRejection } from "../../structuredoutput/schema.ts"
import { type Checker, expected, get, has, type Obj } from "./validate.ts"

/**
 * Left out in silence, because clients send them by habit and no answer depends on them. They choose the
 * slot or the kept prompts of an engine that everyone here shares, or change how it samples for all slots.
 */
const LEFT_OUT = ["id_slot", "cache_prompt", "n_cache_reuse", "backend_sampling"]

/** Refused, because the answer would be another one than was asked for. */
const REFUSED: Readonly<Record<string, string>> = {
  lora: "LoRA adapters are chosen by whoever runs LocalBase, not in a request."
}

export const MAX_GRAMMAR_BYTES = 64 * 1024
export const MAX_GRAMMAR_DEPTH = 64

/** The parts of a GBNF grammar in which a bracket is only text, and the brackets that nest. */
const GRAMMAR_PARTS = /"(?:\\[^]|[^"\\])*"?|\[(?:\\[^]|[^\]\\])*\]?|<[^>]*>?|#[^\r\n]*|[()]/g

const grammarIssue = (grammar: string): string => {
  if (Buffer.byteLength(grammar) > MAX_GRAMMAR_BYTES) return "A grammar can be at most 64 KiB."
  let depth = 0
  for (const [part] of grammar.matchAll(GRAMMAR_PARTS)) {
    if (part === "(" && ++depth > MAX_GRAMMAR_DEPTH) return `A grammar can nest at most ${MAX_GRAMMAR_DEPTH} groups.`
    if (part === ")") depth--
  }
  return ""
}

/** Checks the engine's fields of a chat. `n_predict` is the engine's own name for `max_tokens`, and wins over it. */
export const checkEngineFields = (c: Checker, req: Obj): void => {
  c.optNumber(req, "", "n_predict", 0, NaN, true)
  for (const [field, why] of Object.entries(REFUSED)) if (has(req, field)) c.fail(field, why)
  const grammar = get(req, "grammar") ?? "" // null is none to the engine
  if (typeof grammar !== "string") return c.fail("grammar", expected("string", grammar, true))
  const issue = grammarIssue(grammar)
  if (issue !== "") c.fail("grammar", issue)
}

/** Holds the engine's `json_schema` to the rules of `response_format`. */
export const prepareEngineSchema = (req: Obj): Result.Result<JsonObject | undefined, StructuredOutputRejection> => {
  const schema = get(req, "json_schema") ?? undefined
  return schema === undefined ? Result.succeed(undefined) : prepare({ type: "json_schema", json_schema: { schema } })
}

export const leaveOutEngineFields = (req: Obj): void => {
  for (const field of LEFT_OUT) delete req[field]
}
