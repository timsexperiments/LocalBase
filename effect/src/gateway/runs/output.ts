// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A chat run's result so far, accumulated from its chunks (internal/gateway/runs/writer.go's
 * runOutput, add and snapshot).
 */
import { goStruct } from "../../obs/json.ts"
import { RUN_MAX_TOOL_CALLS } from "./runs.ts"

export interface ToolCall {
  [key: string]: unknown
  function: { name: string; arguments: string; [key: string]: unknown }
}

export interface RunOutput {
  content: string
  reasoning: string
  toolCalls: Array<ToolCall>
  finishReason: string
  usage: Record<string, unknown> | undefined
}

export const emptyOutput = (): RunOutput => ({
  content: "",
  reasoning: "",
  toolCalls: [],
  finishReason: "",
  usage: undefined
})

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const recordOr = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {})

/** add: folds one chat.completion.chunk into the output. */
export const addChunk = (o: RunOutput, chunk: Record<string, unknown>): void => {
  const usage = chunk["usage"]
  if (isRecord(usage)) o.usage = usage
  const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : []
  for (const c of choices) {
    const ch = recordOr(c)
    const idx = ch["index"]
    if (typeof idx === "number" && idx !== 0) continue
    const fr = ch["finish_reason"]
    if (typeof fr === "string") o.finishReason = fr
    const d = recordOr(ch["delta"])
    if (typeof d["content"] === "string") o.content += d["content"]
    if (typeof d["reasoning"] === "string") o.reasoning += d["reasoning"]
    const calls = Array.isArray(d["tool_calls"]) ? d["tool_calls"] : []
    for (const tc of calls) {
      const call = recordOr(tc)
      let i = 0
      const f = call["index"]
      if (typeof f === "number") {
        // The backend chooses this number: a delta that does not name a real slot is left out of the
        // output (its chunk is still relayed).
        if (f < 0 || f >= RUN_MAX_TOOL_CALLS || !Number.isInteger(f)) continue
        i = f
      }
      while (o.toolCalls.length <= i) o.toolCalls.push({ type: "function", function: { name: "", arguments: "" } })
      const dst = o.toolCalls[i]
      if (dst === undefined) continue
      const id = call["id"]
      if (typeof id === "string" && id !== "") dst["id"] = id
      const fn = recordOr(call["function"])
      if (typeof fn["name"] === "string") dst.function.name += fn["name"]
      if (typeof fn["arguments"] === "string") dst.function.arguments += fn["arguments"]
    }
  }
}

/**
 * snapshot: a copy sharing nothing that add changes in place, as the JSON object Go encodes for a
 * runOutput (a struct: its fields in order, the empty ones left out). Usage is replaced whole, never
 * changed.
 */
export const snapshot = (o: RunOutput): Record<string, unknown> => {
  const out: Record<string, unknown> = { content: o.content }
  if (o.reasoning !== "") out["reasoning"] = o.reasoning
  if (o.toolCalls.length > 0) out["toolCalls"] = o.toolCalls.map((c) => ({ ...c, function: { ...c.function } }))
  if (o.finishReason !== "") out["finishReason"] = o.finishReason
  if (o.usage !== undefined && Object.keys(o.usage).length > 0) out["usage"] = o.usage
  return goStruct(out)
}

/** The output a checkpoint holds, read back; undefined when it isn't one. */
export const outputFrom = (v: unknown): RunOutput | undefined => {
  if (v === null || v === undefined) return emptyOutput()
  if (!isRecord(v)) return undefined
  const o = emptyOutput()
  const str = (k: string): string | undefined => {
    const x = v[k]
    if (x === undefined || x === null) return ""
    return typeof x === "string" ? x : undefined
  }
  const content = str("content")
  const reasoning = str("reasoning")
  const finishReason = str("finishReason")
  if (content === undefined || reasoning === undefined || finishReason === undefined) return undefined
  o.content = content
  o.reasoning = reasoning
  o.finishReason = finishReason
  const usage = v["usage"]
  if (isRecord(usage)) o.usage = usage
  else if (usage !== undefined && usage !== null) return undefined
  const calls = v["toolCalls"]
  if (Array.isArray(calls)) {
    for (const c of calls) {
      if (c === null) {
        o.toolCalls.push({ type: "function", function: { name: "", arguments: "" } })
        continue
      }
      if (!isRecord(c)) return undefined
      const fn = recordOr(c["function"])
      o.toolCalls.push({
        ...c,
        function: {
          ...fn,
          name: typeof fn["name"] === "string" ? fn["name"] : "",
          arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : ""
        }
      })
    }
  } else if (calls !== undefined && calls !== null) return undefined
  return o
}
