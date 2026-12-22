// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Decisions, each answered in its question's shape. The state chooses how sure the answers are, so a
 * test can reach every word: "fake:close", "fake:unsure", "fake:leaning", "fake:strong". A yes-or-no
 * question stays at even odds unless told otherwise. "fake:slow" takes 3 s a question.
 */
import { batchOverflow, body, crash, type Handler, json, str } from "./wire.ts"

interface Question {
  readonly type?: unknown
  readonly criteria?: unknown
}

const sureness = (state: string): { odds: ReadonlyArray<number>; noul: number } => {
  if (state.includes("fake:close")) return { odds: [0.52, 0.44, 0.04], noul: 0.55 }
  if (state.includes("fake:unsure")) return { odds: [0.41, 0.33, 0.26], noul: 0.5 }
  if (state.includes("fake:leaning")) return { odds: [0.68, 0.22, 0.1], noul: 0.7 }
  return { odds: [0.91, 0.06, 0.03], noul: state.includes("fake:strong") ? 0.95 : 0.5 }
}

const answer = async (question: Question, state: string) => {
  if (state.includes("fake:slow")) await Bun.sleep(3000)
  const { odds, noul } = sureness(state)
  /** The i-th of n probabilities; the last of a few takes what is left. */
  const share = (i: number, n: number) => {
    if (n > odds.length) return i === 0 ? odds[0]! : (1 - odds[0]!) / (n - 1)
    return i < n - 1 ? odds[i]! : odds.slice(0, Math.max(n - 1, 0)).reduce((rest, p) => rest - p, 1)
  }
  const { type, criteria } = question
  if (type === "choice") {
    const names = Object.keys((criteria ?? {}) as object).sort()
    const probabilities = Object.fromEntries(names.map((name, i) => [name, share(i, names.length)]))
    return { type, choice: names[0] ?? "", probabilities, confidence: share(0, names.length) }
  }
  if (type === "score") {
    const levels = Array.isArray(criteria) ? criteria : []
    const probabilities = Object.fromEntries(levels.map((_, i) => [i, share(i, levels.length)]))
    const legend = Object.fromEntries(levels.map((level, i) => [i, level as unknown]))
    return { type, score: 0, probabilities, confidence: share(0, levels.length), legend }
  }
  return { type: "noul", noul }
}

export const decisions =
  (model: string): Handler =>
  async (request) => {
    const req = await body(request)
    const state = str(req["state"])
    const failure = crash(state) ?? batchOverflow(state)
    if (failure !== undefined) return failure
    const answers: Record<string, unknown> = {}
    for (const [id, question] of Object.entries((req["questions"] ?? {}) as Record<string, Question>)) {
      answers[id] = await answer(question, state)
    }
    return json({ model, answers, usage: { input_tokens: 4, output_tokens: 1 } })
  }
