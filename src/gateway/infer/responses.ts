// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Obj } from "./validate.ts"
import { isObject } from "../../shared/guards.ts"

export type ToolNames = Map<string, { name: string; namespace: string }>
function toolName(fn: Obj) {
  if (typeof fn.name !== "string" || !fn.name) return undefined
  if (fn.namespace === undefined) return fn.name
  return typeof fn.namespace === "string" && fn.namespace ? fn.namespace + "__" + fn.name : undefined
}

// Stateless Responses subset. Only the translated fields reach the chat backend.
export function asChat(body: Obj, names: ToolNames = new Map()): Obj | string {
  const {
    model,
    input,
    instructions,
    tools,
    tool_choice,
    store,
    stream,
    max_output_tokens,
    temperature,
    top_p,
    parallel_tool_calls,
    text,
    reasoning,
    include,
    prompt_cache_key,
    client_metadata,
    ...other
  } = body
  if (Object.keys(other).length) return "Unsupported Responses option: " + Object.keys(other)[0]?.slice(0, 64)
  if (store !== undefined && store !== false) return "Only stateless requests (store: false) are supported."
  // Stateless local inference has no encrypted reasoning, remote cache or client metadata store.
  if (include !== undefined && (!Array.isArray(include) || include.some((v) => v !== "reasoning.encrypted_content")))
    return "Unsupported Responses include."
  if (prompt_cache_key !== undefined && typeof prompt_cache_key !== "string") return "Expected a prompt cache key."
  if (client_metadata !== undefined && !isObject(client_metadata)) return "Expected client metadata."
  if (
    reasoning !== undefined &&
    (!isObject(reasoning) ||
      Object.keys(reasoning).some((k) => k !== "effort" && k !== "summary") ||
      (reasoning.summary !== undefined && reasoning.summary !== "none" && reasoning.summary !== "auto") ||
      (reasoning.effort !== undefined && reasoning.effort !== "none"))
  )
    return "Only default or disabled reasoning is supported."
  let format: Obj | undefined
  if (text !== undefined) {
    if (!isObject(text) || Object.keys(text).some((k) => k !== "format") || !isObject(text.format))
      return "Expected text.format."
    const { type, ...fields } = text.format
    format = type === "json_schema" ? { type, json_schema: fields } : text.format
  }
  const messages: Obj[] = []
  if (instructions != null) {
    if (typeof instructions !== "string") return "Expected text instructions."
    messages.push({ role: "system", content: instructions })
  }
  const items = typeof input === "string" ? [{ role: "user", content: input }] : input
  if (!Array.isArray(items) || !items.length) return "Provide text or a nonempty input list."
  for (const item of items) {
    if (!isObject(item)) return "Expected a message or function item."
    if (item.type === "function_call") {
      const call = { type: "function", id: item.call_id, function: { name: toolName(item), arguments: item.arguments } }
      const prev = messages.at(-1)
      if (prev && Array.isArray(prev.tool_calls)) prev.tool_calls.push(call)
      else messages.push({ role: "assistant", content: null, tool_calls: [call] })
    } else if (item.type === "function_call_output") {
      let output = item.output
      if (
        Array.isArray(output) &&
        output.every((p) => isObject(p) && p.type === "input_text" && typeof p.text === "string")
      )
        output = output.map((p) => p.text).join("")
      if (typeof output !== "string") return "Expected a text function result."
      messages.push({ role: "tool", tool_call_id: item.call_id, content: output })
    } else {
      if (item.type !== undefined && item.type !== "message") return "Unsupported input item."
      if (typeof item.role !== "string" || !["system", "developer", "user", "assistant"].includes(item.role))
        return "Invalid message role."
      let content = item.content
      if (Array.isArray(content)) {
        if (
          !content.length ||
          !content.every(
            (p) => isObject(p) && (p.type === "input_text" || p.type === "output_text") && typeof p.text === "string"
          )
        )
          return "Only text content parts are supported."
        content = content.map((p) => p.text).join("")
      }
      if (typeof content !== "string") return "Expected message text."
      // llama.cpp templates typically allow only one leading system message.
      if (
        (item.role === "developer" || item.role === "system") &&
        (!messages.length || (messages.length === 1 && messages[0]?.role === "system"))
      ) {
        if (!messages.length) messages.push({ role: "system", content })
        else messages[0]!.content += "\n\n" + content
      } else messages.push({ role: item.role, content })
    }
  }
  const req: Obj = { model, messages }
  if (isObject(reasoning) && reasoning.effort === "none") req.chat_template_kwargs = { enable_thinking: false }
  if (format) req.response_format = format
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return "Expected tools."
    const flat: Obj[] = []
    const used = new Set<string>()
    for (const entry of tools) {
      if (!isObject(entry)) return "Expected a tool."
      const grouped = entry.type === "namespace"
      const members = grouped ? entry.tools : [entry]
      if (!Array.isArray(members) || !members.length || (grouped && (typeof entry.name !== "string" || !entry.name)))
        return "Invalid tool namespace."
      for (const member of members) {
        if (
          !isObject(member) ||
          member.type !== "function" ||
          typeof member.name !== "string" ||
          !member.name ||
          member.namespace !== undefined
        )
          return "Only function tools are supported."
        const { type, ...fn } = member
        const name = grouped ? toolName({ namespace: entry.name, name: member.name }) : member.name
        if (typeof name !== "string" || used.has(name)) return "Ambiguous tool name."
        used.add(name)
        if (grouped) names.set(name, { namespace: entry.name as string, name: member.name })
        flat.push({ type, function: { ...fn, name } })
      }
    }
    req.tools = flat
  }
  if (tool_choice !== undefined)
    req.tool_choice =
      isObject(tool_choice) && tool_choice.type === "function"
        ? { type: "function", function: { name: toolName(tool_choice) } }
        : tool_choice
  if (max_output_tokens !== undefined) {
    if (typeof max_output_tokens !== "number" || !Number.isSafeInteger(max_output_tokens) || max_output_tokens <= 0)
      return "Expected positive max_output_tokens."
    req.max_tokens = max_output_tokens
  }
  if (parallel_tool_calls !== undefined) {
    if (typeof parallel_tool_calls !== "boolean") return "Expected boolean parallel_tool_calls."
    req.parallel_tool_calls = parallel_tool_calls
  }
  if (stream !== undefined) req.stream = stream
  if (stream === true) req.stream_options = { include_usage: true }
  if (temperature !== undefined) req.temperature = temperature
  if (top_p !== undefined) req.top_p = top_p
  return req
}

const uid = (prefix: string) => prefix + crypto.randomUUID().replaceAll("-", "")
type Part =
  | { type: "message"; id: string; text: string }
  | { type: "function_call"; id: string; call_id: string; name: string; arguments: string }
const textPart = (text: string) => ({ type: "output_text", text, annotations: [], logprobs: [] })
const item = (p: Part, status: string) =>
  p.type === "message"
    ? { type: p.type, id: p.id, role: "assistant", status, content: status === "in_progress" ? [] : [textPart(p.text)] }
    : { ...p, status }

// Both buffered answers and SSE use the same output item order, IDs and usage accounting.
export class ResponseOutput {
  private id = uid("resp_")
  private created = Math.floor(Date.now() / 1000)
  private seq = 0
  private parts: Part[] = []
  private calls = new Map<number, number>()
  private message = -1
  private usage: Obj | null = null
  private reason = ""
  private bytes = 0
  private ended = false
  failed = false
  constructor(
    private model: string,
    private limit: number,
    private names: ToolNames = new Map()
  ) {}
  private snapshot(status: string) {
    return {
      id: this.id,
      object: "response",
      created_at: this.created,
      model: this.model,
      status,
      store: false,
      error:
        status === "failed" ? { code: "upstream_error", message: "Invalid or interrupted upstream response." } : null,
      incomplete_details:
        status === "incomplete" ? { reason: this.reason === "length" ? "max_output_tokens" : "content_filter" } : null,
      output: this.parts.map((p) => item(p, status)),
      usage: this.usage
    }
  }
  private event(type: string, fields: Obj) {
    return "event: " + type + "\ndata: " + JSON.stringify({ type, sequence_number: this.seq++, ...fields }) + "\n\n"
  }
  private add(chunk: Obj, stream: boolean) {
    let out = ""
    const u = chunk.usage
    if (isObject(u))
      this.usage = {
        input_tokens: u.prompt_tokens ?? 0,
        output_tokens: u.completion_tokens ?? 0,
        total_tokens: u.total_tokens ?? 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 }
      }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (!choice && isObject(u)) return out
    if (!isObject(choice)) throw Error()
    if (typeof choice.finish_reason === "string") this.reason = choice.finish_reason
    const m = stream ? choice.delta : choice.message
    if (
      !isObject(m) ||
      (m.content != null && typeof m.content !== "string") ||
      (m.tool_calls != null && !Array.isArray(m.tool_calls))
    )
      throw Error()
    if (typeof m.content === "string" && m.content.length) {
      if (this.message < 0) {
        this.message = this.parts.length
        const p: Part = { type: "message", id: uid("msg_"), text: "" }
        this.parts.push(p)
        if (stream) {
          out += this.event("response.output_item.added", { output_index: this.message, item: item(p, "in_progress") })
          out += this.event("response.content_part.added", {
            output_index: this.message,
            item_id: p.id,
            content_index: 0,
            part: textPart("")
          })
        }
      }
      const p = this.parts[this.message]!
      if (p.type !== "message") throw Error()
      p.text += m.content
      if (stream)
        out += this.event("response.output_text.delta", {
          output_index: this.message,
          item_id: p.id,
          content_index: 0,
          delta: m.content,
          logprobs: []
        })
    }
    if (Array.isArray(m.tool_calls))
      for (const [i, t] of m.tool_calls.entries()) {
        if (!isObject(t) || !isObject(t.function)) throw Error()
        const index = stream ? t.index : i
        if (typeof index !== "number" || index >= 128 || !Number.isSafeInteger(index) || index < 0) throw Error()
        let n = this.calls.get(index)
        if (n === undefined) {
          if (typeof t.id !== "string" || !t.id || typeof t.function.name !== "string" || !t.function.name)
            throw Error()
          const p: Part = {
            id: uid("fc_"),
            type: "function_call",
            call_id: t.id,
            name: t.function.name,
            ...this.names.get(t.function.name),
            arguments: ""
          }
          n = this.parts.length
          this.calls.set(index, n)
          this.parts.push(p)
          if (stream) out += this.event("response.output_item.added", { output_index: n, item: item(p, "in_progress") })
        }
        const p = this.parts[n]!
        const delta = t.function.arguments ?? ""
        if (p.type !== "function_call" || typeof delta !== "string") throw Error()
        p.arguments += delta
        if (stream && delta)
          out += this.event("response.function_call_arguments.delta", { output_index: n, item_id: p.id, delta })
      }
    return out
  }
  private status() {
    if (this.reason === "tool_calls" && !this.calls.size) throw Error()
    if (!["length", "content_filter", "stop", "tool_calls"].includes(this.reason)) throw Error()
    return this.reason === "length" || this.reason === "content_filter" ? "incomplete" : "completed"
  }
  json(obj: Obj) {
    try {
      this.add(obj, false)
      return this.snapshot(this.status())
    } catch {
      return undefined
    }
  }
  // The relay hands us complete normalized events, even across split UTF-8 reads.
  encode(batch: string) {
    if (this.ended) return ""
    let out = ""
    if (!this.seq)
      for (const name of ["created", "in_progress"])
        out += this.event("response." + name, { response: this.snapshot("in_progress") })
    try {
      for (const line of batch.split("\n")) {
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (data === "[DONE]") {
          const status = this.status()
          for (const [output_index, p] of this.parts.entries()) {
            const ref = { output_index, item_id: p.id }
            if (p.type === "message") {
              out += this.event("response.output_text.done", { ...ref, content_index: 0, text: p.text, logprobs: [] })
              out += this.event("response.content_part.done", { ...ref, content_index: 0, part: textPart(p.text) })
            } else
              out += this.event("response.function_call_arguments.done", {
                ...ref,
                name: p.name,
                arguments: p.arguments
              })
            out += this.event("response.output_item.done", { output_index, item: item(p, status) })
          }
          this.ended = true
          return out + this.event("response." + status, { response: this.snapshot(status) })
        }
        this.bytes += Buffer.byteLength(data)
        if (this.bytes > this.limit) throw Error()
        const chunk: unknown = JSON.parse(data)
        if (!isObject(chunk) || chunk.error) throw Error()
        out += this.add(chunk, true)
      }
      return out
    } catch {
      this.ended = this.failed = true
      return out + this.event("response.failed", { response: this.snapshot("failed") })
    }
  }
}
