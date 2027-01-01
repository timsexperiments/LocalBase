// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One short request to the model. An answer comes in a set shape when the engine can hold to one, and is
 * otherwise read out of whatever was written: small models get this wrong often enough to plan for it.
 */
import { Data, Effect } from "effect"
import { isObject } from "../shared/guards.ts"
import { parse } from "../shared/json.ts"
import { start } from "../websearch/text.ts"

export interface Question {
  readonly system: string
  readonly user: string
  readonly maxTokens: number
  /** The shape of the answer, as JSON Schema. */
  readonly schema?: object
}

/**
 * `long`: the model has no room for it. `refused`: this request isn't answered, another may be.
 * `gone`: no request will be.
 */
export class AskError extends Data.TaggedError("AskError")<{
  readonly reason: "long" | "refused" | "gone"
  readonly message: string
}> {}

export interface Model {
  readonly ask: (q: Question) => Effect.Effect<string, AskError>
  /** Tokens it has room for, question and answer together. */
  readonly context: number
}

/** Few enough for a language written with several tokens a word. */
const CHARS_PER_TOKEN = 2.6
const MAX_ROOM = 24_000

/** How many characters a request has for what it is given, besides its instructions and its answer. */
export const room = (m: Model, maxTokens: number, most = MAX_ROOM): number =>
  Math.max(1500, Math.min(most, Math.floor((m.context - maxTokens - 700) * CHARS_PER_TOKEN)))

/** An answer without what a model thinks aloud before it. */
export const spoken = (s: string): string => s.replace(/^[\s\S]*<\/think>/, "").trim()

/** The first JSON object in what a model wrote, or undefined. */
export const objectIn = (written: string): Record<string, unknown> | undefined => {
  const s = spoken(written)
  const from = s.indexOf("{")
  const to = s.lastIndexOf("}")
  if (from < 0) return undefined
  // An answer cut off at its limit keeps the whole items before the cut.
  const cut = s.slice(from)
  const tries = [s.slice(from, to + 1), ...[cut + "]}", cut + '"}]}', cut + '"]}', cut + '"}', cut + "}"]]
  const last = cut.lastIndexOf("},")
  if (last > 0) tries.push(cut.slice(0, last + 1) + "]}")
  for (const t of tries) {
    const v = parse(t)
    if (v._tag === "Success" && isObject(v.success)) return v.success as Record<string, unknown>
  }
  return undefined
}

export const strings = (v: unknown): Array<string> =>
  Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" ? x : [])) : []

/** Whole numbers from a list, also when a model wrote them as text such as "[3]". */
export const numbers = (v: unknown): Array<number> =>
  Array.isArray(v)
    ? v.flatMap((x) => {
        const n = typeof x === "number" ? x : typeof x === "string" ? parseInt(x.replace(/^\D+/, ""), 10) : NaN
        return Number.isSafeInteger(n) ? n : []
      })
    : []

export const objects = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? v.filter((x) => isObject(x)) : []

export const words = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "")

/** Asks, and again with half of what it is given when that was too long. */
const fitted = (m: Model, q: Question, given: string, most: number) =>
  Effect.gen(function* () {
    let size = most
    for (;;) {
      const answer = yield* Effect.result(m.ask({ ...q, user: q.user + start(given, size) }))
      if (answer._tag === "Success") return spoken(answer.success)
      if (answer.failure.reason !== "long" || size < 1000) return yield* answer.failure
      size = Math.floor(Math.min(size, given.length) / 2)
    }
  })

export const askText = (m: Model, q: Question, given = "") => fitted(m, q, given, room(m, q.maxTokens))

/**
 * Asks for an object of q's schema. Undefined when the model can't give one: the caller then goes on by
 * itself. It fails only when no request will be answered.
 */
export const askObject = <A>(
  m: Model,
  q: Question & { readonly schema: object },
  given: string,
  take: (o: Record<string, unknown>) => A | undefined
): Effect.Effect<A | undefined, AskError> =>
  Effect.gen(function* () {
    const { schema, ...plain } = q
    const loose = { ...plain, system: `${q.system}\nAnswer with JSON only, of this shape:\n${JSON.stringify(schema)}` }
    for (const attempt of [q, loose]) {
      const answer = yield* Effect.result(askText(m, attempt, given))
      if (answer._tag === "Failure") {
        if (answer.failure.reason === "gone") return yield* answer.failure
        continue
      }
      const o = objectIn(answer.success)
      const taken = o === undefined ? undefined : take(o)
      if (taken !== undefined) return taken
    }
    return undefined
  })

const list = (items: object, maxItems: number) => ({ type: "array", items, maxItems })
const object = (properties: Record<string, object>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false
})
export const shape = {
  list,
  object,
  string: { type: "string" },
  integer: { type: "integer" },
  flag: { type: "boolean" }
}
