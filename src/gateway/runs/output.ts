// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A chat run's result so far, accumulated from its chunks. */
import { RUN_MAX_TOOL_CALLS } from "./runs.ts"
import { isObject } from "../../shared/guards.ts"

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

const recordOr = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {})

/** Folds one chat.completion.chunk into the output. */
export const addChunk = (o: RunOutput, chunk: Record<string, unknown>): void => {
  const usage = chunk["usage"]
  if (isObject(usage)) o.usage = usage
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

/** A copy sharing nothing that {@link addChunk} changes in place; empty fields are left out. */
export const snapshot = (o: RunOutput): Record<string, unknown> => ({
  content: o.content,
  ...(o.reasoning !== "" && { reasoning: o.reasoning }),
  ...(o.toolCalls.length > 0 && { toolCalls: o.toolCalls.map((c) => ({ ...c, function: { ...c.function } })) }),
  ...(o.finishReason !== "" && { finishReason: o.finishReason }),
  ...(o.usage !== undefined && Object.keys(o.usage).length > 0 && { usage: o.usage })
})

const toolCall = (value: Record<string, unknown>): ToolCall => {
  const fn = recordOr(value["function"])
  return {
    ...value,
    function: {
      ...fn,
      name: typeof fn["name"] === "string" ? fn["name"] : "",
      arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : ""
    }
  }
}

/** The output a checkpoint holds, read back; undefined when it isn't one. */
export const outputFrom = (v: unknown): RunOutput | undefined => {
  if (v === null || v === undefined) return emptyOutput()
  if (!isObject(v)) return undefined
  const { content = "", reasoning = "", finishReason = "", usage, toolCalls = [] } = v
  if (typeof content !== "string" || typeof reasoning !== "string" || typeof finishReason !== "string") return undefined
  if ((usage !== undefined && !isObject(usage)) || !Array.isArray(toolCalls) || !toolCalls.every(isObject)) {
    return undefined
  }
  return { content, reasoning, finishReason, usage, toolCalls: toolCalls.map(toolCall) }
}
