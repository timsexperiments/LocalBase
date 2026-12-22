// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Obj } from "./validate.ts"
import { isObject } from "../../shared/guards.ts"

// Keep the native Jev/SystemOne representation inside the gateway. The SDK uses
// ordered questions, with a predicate instead of a noul and arrays of weighted options.
export function translateDecisions(body: Obj) {
  const { model, input, questions, safety_identifier, prompt_cache_key, ...unknown } = body
  if (Object.keys(unknown).length) return "Unsupported decision option."
  if ([safety_identifier, prompt_cache_key].some((v) => v != null && typeof v !== "string"))
    return "Expected string identifiers."
  const state: unknown[] = [],
    files: string[] = []
  const messages = typeof input === "string" ? [{ role: "user", content: input }] : input
  if (!Array.isArray(messages) || messages.length !== 1) return "Supply a single user message or text."
  const message = messages[0]
  if (!isObject(message) || message.role !== "user") return "Expected a user message."
  const parts = typeof message.content === "string" ? [{ type: "input_text", text: message.content }] : message.content
  if (!Array.isArray(parts) || !parts.length) return "Expected decision input."
  for (const p of parts) {
    if (!isObject(p)) return "Invalid decision input part."
    if (p.type === "input_text" && typeof p.text === "string") state.push(p.text)
    else if (p.type === "input_json" && (isObject(p.data) || Array.isArray(p.data))) state.push(p.data)
    else if (p.type === "input_image" && typeof p.image_url === "string" && p.image_url.startsWith("data:image/"))
      files.push(p.image_url)
    else return "Use text, JSON or inline image data."
  }
  if (!Array.isArray(questions) || !questions.length) return "Expected at least one question."
  const native: Obj = Object.create(null)
  const order: { id: string; name: string | null; labels: string[] }[] = []
  for (const [i, q] of questions.entries()) {
    if (!isObject(q) || (q.name !== undefined && (typeof q.name !== "string" || !q.name)))
      return "Invalid question name."
    const id = q.name ?? "question_" + i
    if (Object.hasOwn(native, id)) return "Duplicate question name."
    const entry: Obj = { type: q.type === "predicate" ? "noul" : q.type }
    if (q.instructions !== undefined) entry.instructions = q.instructions
    const labels: string[] = []
    if (q.type === "choice") {
      if (!Array.isArray(q.choices)) return "Expected choices."
      const criteria: Obj = Object.create(null)
      for (const option of q.choices) {
        if (!isObject(option) || typeof option.value !== "string" || Object.hasOwn(criteria, option.value))
          return "Use unique string choice values."
        criteria[option.value] = option.description ?? null
      }
      entry.criteria = criteria
    } else if (q.type === "score") {
      if (!Array.isArray(q.levels)) return "Expected score levels."
      const criteria: string[] = []
      for (const level of q.levels) {
        if (
          !isObject(level) ||
          typeof level.label !== "string" ||
          (level.description !== undefined && typeof level.description !== "string")
        )
          return "Invalid score level."
        labels.push(level.label)
        criteria.push(typeof level.description === "string" ? level.description : level.label)
      }
      entry.criteria = criteria
    } else if (q.type !== "predicate") return "Supported question types are predicate, choice and score."
    native[id] = entry
    order.push({ id, name: typeof q.name === "string" ? q.name : null, labels })
  }
  const request: Obj = { model, state: state.length === 1 ? state[0] : state, questions: native }
  if (files.length) request.files = files
  const project = (obj: Obj): Obj | undefined => {
    if (!isObject(obj.answers) || Object.keys(obj.answers).length !== order.length) return
    const answers: Obj[] = []
    for (const { id, name, labels } of order) {
      const a = obj.answers[id]
      const q = native[id]
      if (!isObject(a) || !isObject(q) || a.type !== q.type) return
      if (a.type === "noul") {
        if (!probability(a.noul)) return
        answers.push({ name, type: "predicate", probability: a.noul })
        continue
      }
      if (!isObject(a.probabilities) || !probability(a.confidence)) return
      const probabilities: Obj[] = []
      // The AI SDK validates score against the expectation of the discrete levels.
      let mean = 0,
        total = 0
      const values = Object.keys(q.criteria as object)
      if (values.length !== Object.keys(a.probabilities).length) return
      for (const value of values) {
        const weight = a.probabilities[value]
        if (!probability(weight)) return
        total += weight
        if (labels.length) mean += Number(value) * weight
        probabilities.push(
          labels.length
            ? { value: Number(value), label: labels[Number(value)], probability: weight }
            : { value, probability: weight }
        )
      }
      if (Math.abs(total - 1) > 0.01) return
      if (a.type === "choice" && (typeof a.choice !== "string" || !values.includes(a.choice))) return
      answers.push({
        name,
        type: a.type,
        confidence: a.confidence,
        probabilities,
        ...(labels.length ? { score: mean } : { choice: a.choice })
      })
    }
    if (
      !isObject(obj.usage) ||
      typeof obj.usage.input_tokens !== "number" ||
      typeof obj.usage.output_tokens !== "number"
    )
      return
    return {
      model: obj.model,
      answers,
      usage: {
        input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
        ...obj.usage,
        total_tokens: obj.usage.input_tokens + obj.usage.output_tokens
      }
    }
  }
  return { request, project }
}
const probability = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1

export function base64Embeddings(obj: Obj): Obj | undefined {
  if (!Array.isArray(obj.data)) return
  for (const row of obj.data) {
    if (!isObject(row) || !Array.isArray(row.embedding)) return
    const bytes = Buffer.allocUnsafe(row.embedding.length * 4)
    for (const [i, v] of row.embedding.entries()) {
      if (typeof v !== "number" || !Number.isFinite(Math.fround(v))) return
      bytes.writeFloatLE(v, i * 4)
    }
    row.embedding = bytes.toString("base64")
  }
  return obj
}
