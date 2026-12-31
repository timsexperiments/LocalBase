// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Chat completions and embeddings. The last user message selects the behaviour:
 * - "fake:reply <text>" answers <text>.
 * - "fake:context" is refused as a prompt over the context size; "fake:overflow" only while the
 *   request has more than four messages, so a compacted retry succeeds.
 * - "fake:call <name> <arguments>" asks for that tool, and answers once it has the result.
 * - "fake:steps <json>", also in the system message, gives a stream's answers in turn: a text, or a tool call
 *   as [name, arguments]. The next comes once the one before is in the request.
 * - "fake:room <part>¦<part>" runs out of room after each part but the last, and goes on when the request ends with
 *   the parts before. "fake:thinking <answer>" uses it all for thoughts, unless told not to think or to answer.
 * - "fake:reasoning" adds reasoning_content.
 * - "fake:truncated" ends a stream without [DONE].
 * - "fake:slow <n>" streams n words 50 ms apart; "fake:burst <n>" with no pause.
 * - "fake:event <json>" streams one word and then this as the last event.
 * - "fake:stall" streams one word and then nothing until the client leaves.
 *
 * A research's requests are answered by research.ts.
 *
 * Embeddings are made from each input's words, so texts that share words point the same way and a
 * page's ranking can be tested. They mean nothing else.
 */
import {
  appendLine,
  batchOverflow,
  body,
  crash,
  errorJson,
  type Handler,
  json,
  noteCancelled,
  str,
  stringify
} from "./wire.ts"
import { researchAnswer } from "./research.ts"

const count = (value: string) => (/^[+-]?\d+$/.test(value) ? Number(value) : 0)
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `w${i + 1} `).join("")

/** Streamed words. A reply of several lines keeps its own whitespace, so markdown blocks survive. */
const parts = (content: string) =>
  content.includes("\n")
    ? (content.match(/\s*\S+\s*/g) ?? [])
    : content
        .split(/\s+/)
        .filter((word) => word !== "")
        .map((word) => `${word} `)

interface Message {
  readonly role?: unknown
  readonly content?: unknown
}

/** The answer whose turn it is among a request's "fake:steps", if it has any. */
const stepOf = (messages: ReadonlyArray<Message | null>): string | readonly [string, object] | undefined => {
  const last = messages.findLastIndex((m) => m?.role === "user")
  const from = [messages[last], messages.find((m) => m?.role === "system")]
  const steps = from.flatMap((m) => /^fake:steps (.*)$/m.exec(str(m?.content))?.[1] ?? [])[0]
  if (steps === undefined) return undefined
  return JSON.parse(steps)[messages.slice(last).filter((m) => m?.role === "assistant").length] ?? "That was all."
}

const streamCall = (model: string, [name, args]: readonly [string, object]) => {
  const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model }
  const call = { index: 0, id: "call_fake", type: "function", function: { name, arguments: JSON.stringify(args) } }
  const sent = [
    JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] }),
    JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], timings: TIMINGS }),
    "[DONE]"
  ]
  return new Response(sent.map((data) => `data: ${data}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  })
}

/** The next part of a "fake:room" or "fake:thinking" reply. */
const streamRoom = (
  model: string,
  req: Record<string, unknown>,
  mode: string,
  messages: ReadonlyArray<Message | null>
) => {
  const last = messages.at(-1)
  const before = req["continue_final_message"] && last?.role === "assistant" ? str(last.content) : undefined
  const { enable_thinking } = (req["chat_template_kwargs"] ?? {}) as { readonly enable_thinking?: boolean }
  const parts = mode.slice(mode.indexOf(" ") + 1).split("¦")
  const at = parts.findIndex((_, i) => parts.slice(0, i).join("") === (before ?? ""))
  const thinks = mode.startsWith("fake:thinking ") && before === undefined && enable_thinking !== false
  const delta = thinks
    ? { reasoning_content: "Let me think about it. " }
    : { content: parts[at] ?? "(not where it stopped)" }
  const finish_reason = thinks || at < parts.length - 1 ? "length" : "stop"
  const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model }
  const timings = { ...TIMINGS, predicted_n: req["max_tokens"] }
  const sent = [
    JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] }),
    JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason }], timings }),
    "[DONE]"
  ]
  return new Response(sent.map((data) => `data: ${data}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  })
}

/** The counts a real llama-server puts in the last chunk of every stream, and in every answer. */
const TIMINGS = { cache_n: 1, prompt_n: 2, prompt_ms: 4, predicted_n: 5, predicted_ms: 20 }
const USAGE = { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 }

const stream = (
  request: Request,
  model: string,
  mode: string,
  content: string,
  pauseMs: number,
  includeUsage: boolean
) => {
  let left = false
  const leave = () => {
    if (left) return
    left = true
    noteCancelled()
  }
  const encoder = new TextEncoder()
  const events = new ReadableStream<Uint8Array>({
    start: async (controller) => {
      const send = (data: string) => controller.enqueue(encoder.encode(`data: ${data}\n\n`))
      for (const part of parts(content)) {
        if (request.signal.aborted) return leave()
        const delta = { content: part, ...(mode === "fake:reasoning" ? { reasoning_content: "hm" } : {}) }
        send(
          JSON.stringify({
            choices: [{ delta, finish_reason: null, index: 0 }],
            created: 1,
            id: "c",
            model,
            object: "chat.completion.chunk"
          })
        )
        if (mode === "fake:stall") {
          request.signal.addEventListener("abort", leave)
          return
        }
        if (pauseMs > 0) await Bun.sleep(pauseMs)
      }
      if (left) return
      if (mode.startsWith("fake:event ")) send(mode.slice("fake:event ".length))
      else if (mode !== "fake:truncated") {
        const choices = [{ index: 0, delta: {}, finish_reason: "stop" }]
        const last = { id: "c", object: "chat.completion.chunk", created: 1, model }
        send(JSON.stringify({ ...last, choices, timings: TIMINGS }))
        if (includeUsage) send(JSON.stringify({ ...last, choices: [], usage: USAGE }))
        send("[DONE]")
      }
      controller.close()
    },
    cancel: leave
  })
  return new Response(events, { headers: { "content-type": "text/event-stream" } })
}

export const chat =
  (model: string): Handler =>
  async (request) => {
    const req = await body(request)
    appendLine("GGML_FAKE_CHAT_LOG", stringify({ traceparent: request.headers.get("traceparent"), body: req }))
    await Bun.sleep(Number(process.env["GGML_FAKE_DELAY_MS"] ?? 0))
    const messages = (Array.isArray(req["messages"]) ? req["messages"] : []) as Array<Message | null>
    const mode = str(messages.findLast((m) => m?.role === "user")?.content)
    const failure = crash(mode) ?? batchOverflow(mode)
    if (failure !== undefined) return failure
    if (mode === "fake:context" || (mode === "fake:overflow" && messages.length > 4)) {
      const error = {
        code: 400,
        message: "request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it",
        type: "exceed_context_size_error",
        n_prompt_tokens: 9000,
        n_ctx: 8192
      }
      return errorJson(error, 400)
    }
    const maxTokens = typeof req["max_tokens"] === "number" ? Math.trunc(req["max_tokens"]) : 0
    let content = `hello from ${model} (max_tokens=${maxTokens})`
    let pauseMs = 10
    if (mode.startsWith("fake:event ")) content = "part"
    if (mode.startsWith("fake:reply ")) content = mode.slice("fake:reply ".length)
    if (mode.startsWith("fake:slow ")) [content, pauseMs] = [numbered(count(mode.slice("fake:slow ".length))), 50]
    if (mode.startsWith("fake:burst ")) [content, pauseMs] = [numbered(count(mode.slice("fake:burst ".length))), 0]
    const research = researchAnswer(str(messages[0]?.content), mode)
    if (research !== undefined) {
      const left = new Promise<void>((done) =>
        request.signal.addEventListener("abort", () => (noteCancelled(), done()))
      )
      await Promise.race([Bun.sleep(research.ms), left])
      content = research.text
    }
    const offered = process.env["GGML_FAKE_USES_TOOLS"] ? (req["tools"] as Array<any> | undefined)?.[0] : undefined
    if (req["stream"] === true) {
      if (offered !== undefined) return streamCall(model, [offered.function.name, { number: 5500000000000000 }])
      if (/^fake:(room|thinking) /.test(mode)) return streamRoom(model, req, mode, messages)
      const step = stepOf(messages)
      if (typeof step === "string") content = step
      else if (step !== undefined) return streamCall(model, step)
      const options = req["stream_options"]
      const includeUsage = typeof options === "object" && options !== null && "include_usage" in options
      return stream(request, model, mode, content, pauseMs, includeUsage && options.include_usage === true)
    }
    const asked = offered === undefined ? mode : `fake:call ${offered.function.name} {"number":5500000000000000}`
    const call = messages.at(-1)?.role === "tool" ? null : /^fake:call (\S+) (.*)$/.exec(asked)
    if (call !== null) {
      const [, name, args] = call
      const tool = { id: "call_fake", type: "function", function: { name, arguments: args } }
      const message = { role: "assistant", content: null, tool_calls: [tool] }
      const choices = [{ index: 0, finish_reason: "tool_calls", message }]
      return json({ id: "chatcmpl-fake", object: "chat.completion", created: 1, model, choices, usage: USAGE })
    }
    const message = {
      role: "assistant",
      content,
      ...(mode === "fake:reasoning" ? { reasoning_content: "hm" } : {})
    }
    return json({
      id: "chatcmpl-fake",
      object: "chat.completion",
      created: 1,
      model,
      choices: [{ index: 0, finish_reason: "stop", message }],
      usage: USAGE,
      timings: TIMINGS
    })
  }

/** Word counts in 64 buckets by FNV-1a hash, not normalized, since a real backend need not. */
const embedding = (input: string) => {
  const vector = new Array<number>(64).fill(0)
  for (const word of input.toLowerCase().split(/[^\p{L}\p{Nd}]+/u)) {
    if (word === "") continue
    let hash = 0x811c9dc5
    for (const byte of Buffer.from(word)) hash = Math.imul(hash ^ byte, 0x01000193)
    vector[(hash >>> 0) % 64]! += 1
  }
  return vector
}

export const embeddings =
  (model: string): Handler =>
  async (request) => {
    const { input } = await body(request)
    const inputs = typeof input === "string" ? [input] : Array.isArray(input) ? input.map(str) : []
    for (const one of inputs) {
      const failure = crash(one) ?? batchOverflow(one)
      if (failure !== undefined) return failure
    }
    const tokens = inputs.reduce((sum, one) => sum + one.split(/\s+/).filter((w) => w !== "").length, 0)
    return json({
      object: "list",
      model,
      data: inputs.map((one, index) => ({ object: "embedding", index, embedding: embedding(one) })),
      usage: { prompt_tokens: tokens, total_tokens: tokens }
    })
  }
