// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The chat stream relay (internal/gateway/infer/relay.go relaySSE, readSSELine, idleReader).
 *
 * It forwards an upstream event stream event by event. Data events get the public model id and
 * `reasoning` normalization; an upstream `{"error":...}` event is forwarded and ends the stream;
 * unparseable data ends it with upstream_error. Lines are cut from the bytes as Go's bufio reader
 * cuts them, so the per-event limit counts bytes. Nothing but the current event is held, however
 * long the stream runs.
 */
import { Data, Effect } from "effect"
import { marshal, marshalParsed } from "../../obs/json.ts"
import { MAX_NESTING_DEPTH } from "../httpx/encode.ts"
import { isObj, type Obj } from "./validate.ts"

/** The most one line or event of an upstream stream may hold in memory: 16 MiB. */
export const SSE_EVENT_LIMIT = 16 << 20

/** How long a chat stream may go quiet once it has started: 5 minutes. */
export const STREAM_IDLE_LIMIT_MS = 5 * 60_000

/** How a read of the upstream body failed. */
export class ReadFailure extends Data.TaggedError("ReadFailure")<{
  /**
   * idle: the stream went quiet past its limit; error: anything else. A client that goes away
   * (Go's ctx.Err(), request_aborted) interrupts the relay instead of failing a read: the caller
   * records request_aborted when it is interrupted.
   */
  readonly kind: "idle" | "error"
}> {}

/** The next bytes of the upstream body, or undefined at its end. */
export type Read = Effect.Effect<Uint8Array | undefined, ReadFailure>

/** Writes to the client; false when the client can no longer be written to. */
export type Write = (s: string) => Effect.Effect<boolean>

export interface SseResult {
  readonly outcome: "completed" | "error" | "cancelled"
  readonly source: string
}

export interface SseOptions {
  readonly modelId: string
  /** Reads usage, timings and finish reasons from a data event. */
  readonly observe: (event: Obj) => void
  readonly interrupted?: (() => boolean) | undefined
  readonly eventLimit: number
  /** The quiet period that ends the stream, for its message. */
  readonly idleLimitMs: number
}

/** upstreamErrorEvent: an upstream_error event (json.Marshal of httpx.APIError keeps its field order). */
export const upstreamErrorEvent = (message: string): string =>
  "data: " + marshal({ error: { message, type: "server_error", param: null, code: "upstream_error" } }) + "\n\n"

export const UPSTREAM_INVALID_STREAM = `data: {"error":{"message":"The upstream service returned an invalid event stream.","type":"server_error","param":null,"code":"upstream_error"}}\n\n`

/** Ends a stream whose runtime was stopped because memory turned critical. */
export const MEMORY_EMERGENCY_EVENT = `data: {"error":{"message":"Inference service is currently restarting or unavailable. Please try again shortly.","type":"api_error","param":null,"code":"service_unavailable"}}\n\n`

/** idleText says how long a stream was quiet: in minutes when it is whole minutes, else as Go's Duration.String. */
export const idleText = (ms: number): string => {
  if (ms === 60_000) return "1 minute"
  if (ms > 0 && ms % 60_000 === 0) return `${ms / 60_000} minutes`
  return durationText(ms)
}

/** time.Duration.String for a whole number of milliseconds or more. */
export const durationText = (ms: number): string => {
  if (ms === 0) return "0s"
  const neg = ms < 0
  let rest = Math.abs(ms)
  let out: string
  if (rest < 1000) out = `${trimZeros(rest)}ms`
  else {
    const h = Math.floor(rest / 3_600_000)
    rest -= h * 3_600_000
    const m = Math.floor(rest / 60_000)
    rest -= m * 60_000
    const s = trimZeros(rest / 1000)
    out = h > 0 ? `${h}h${m}m${s}s` : m > 0 ? `${m}m${s}s` : `${s}s`
  }
  return (neg ? "-" : "") + out
}

const trimZeros = (n: number): string => String(Number(n.toFixed(9)))

/** normalizeReasoning reports reasoning_content as `reasoning`; reasoning_content itself is dropped. */
export const normalizeReasoning = (m: Obj): void => {
  if (!Object.hasOwn(m, "reasoning_content")) return
  const rc = m["reasoning_content"]
  delete m["reasoning_content"]
  if (!Object.hasOwn(m, "reasoning") && rc !== null) m["reasoning"] = rc
}

const SPACE = " \t\r\n"

/**
 * The first JSON value of text as json.Decoder.Decode into a map reads it: an object, whatever
 * follows it. undefined when it is not one (null included).
 */
export const firstObject = (text: string): Obj | undefined => {
  // A complete, short JSON value cannot exceed the nesting limit. Most
  // token events take this path. Fall back to Go's first-value semantics
  // when there is trailing data or we need to check depth before parsing.
  if (text.length <= MAX_NESTING_DEPTH * 2 && text.startsWith("{") && text.endsWith("}")) {
    try {
      const object: unknown = JSON.parse(text)
      if (isObj(object)) return object
    } catch {
      /* scan the first value below */
    }
  }
  let i = 0
  while (i < text.length && SPACE.includes(text[i] ?? "")) i++
  if (text[i] !== "{") return undefined
  let depth = 0
  let inString = false
  let end = -1
  for (let j = i; j < text.length; j++) {
    const ch = text[j]
    if (inString) {
      if (ch === "\\") j++
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === "{" || ch === "[") {
      if (++depth > MAX_NESTING_DEPTH) return undefined
    } else if (ch === "}" || ch === "]") {
      depth--
      if (depth === 0) {
        end = j + 1
        break
      }
    }
  }
  if (end < 0) return undefined
  const slice = text.slice(i, end)
  try {
    const v: unknown = JSON.parse(slice)
    return isObj(v) ? v : undefined
  } catch {
    return undefined
  }
}

const NL = 0x0a
/**
 * relaySSE: forwards a chat stream event by event, writing each one as it completes. Returns the
 * inference outcome and terminal source.
 */
export const relaySSE = (read: Read, write: Write, o: SseOptions): Effect.Effect<SseResult> =>
  Effect.gen(function* () {
    const decoder = new TextDecoder()
    let partial = ""
    let event: Array<string> = []
    let sawDone = false
    let eventBytes = 0

    /** Re-encodes one complete event; a result ends the stream. */
    const emit = (): { readonly out: string; readonly end?: SseResult } => {
      if (event.length === 0) return { out: "" }
      let out = ""
      for (const line of event) {
        if (!line.startsWith("data:")) {
          out += line + "\n"
          continue
        }
        let data = line.slice(5)
        if (data.startsWith(" ")) data = data.slice(1)
        if (data === "[DONE]") {
          sawDone = true
          out += "data: [DONE]\n"
          continue
        }
        const obj = firstObject(data)
        if (obj === undefined)
          return { out: UPSTREAM_INVALID_STREAM, end: { outcome: "error", source: "response_validation" } }
        if (Object.hasOwn(obj, "error")) {
          return { out: `data: ${data}\n\n`, end: { outcome: "error", source: "upstream_error_event" } }
        }
        o.observe(obj)
        const choices = obj["choices"]
        if (Array.isArray(choices)) {
          for (const c of choices) {
            if (isObj(c) && isObj(c["delta"])) normalizeReasoning(c["delta"])
          }
        }
        if (Object.hasOwn(obj, "model")) obj["model"] = o.modelId
        out += "data: " + marshalParsed(obj) + "\n"
      }
      event = []
      return { out: out + "\n" }
    }

    // Scan each byte once. Batch only events already in hand, flushing before
    // the next read so a slow model never delays delivery of a complete token.
    for (;;) {
      const result = yield* Effect.result(read)
      if (result._tag === "Success" && result.success !== undefined) {
        const bytes = result.success
        let output = ""
        for (let start = 0; start < bytes.length;) {
          const nl = bytes.indexOf(NL, start)
          const end = nl < 0 ? bytes.length : nl + 1
          eventBytes += end - start
          if (eventBytes > o.eventLimit) {
            yield* write(
              output + upstreamErrorEvent(`The upstream sent an event over the ${o.eventLimit >> 20} MiB limit.`)
            )
            return { outcome: "error", source: "response_event_limit" } satisfies SseResult
          }
          if (nl < 0) {
            partial += decoder.decode(bytes.subarray(start), { stream: true })
            break
          }
          let line = ""
          // A bare delimiter at the start of a new line needs no decoder.
          // A split UTF-8 code point may be buffered even when partial is empty.
          if (nl !== start || start === 0 || partial !== "") {
            line = partial + decoder.decode(bytes.subarray(start, nl))
            partial = ""
            if (line.endsWith("\r")) line = line.replace(/\r+$/, "")
          }
          start = end
          if (line !== "") {
            event.push(line)
            continue
          }
          eventBytes = 0
          const e = emit()
          output += e.out
          if (e.end !== undefined) {
            yield* write(output)
            return e.end
          }
          if (output.length >= 16384) {
            if (!(yield* write(output)))
              return { outcome: "cancelled", source: "response_cancelled" } satisfies SseResult
            output = ""
          }
        }
        if (output && !(yield* write(output)))
          return { outcome: "cancelled", source: "response_cancelled" } satisfies SseResult
        continue
      }
      const err = result._tag === "Failure" ? result.failure : "eof"
      if (o.interrupted?.() === true) {
        yield* write(MEMORY_EMERGENCY_EVENT)
        return { outcome: "error", source: "memory_emergency" } satisfies SseResult
      }
      if (err !== "eof" && err.kind === "idle") {
        yield* write(upstreamErrorEvent(`The model stopped sending output for ${idleText(o.idleLimitMs)}.`))
        return { outcome: "error", source: "response_idle" } satisfies SseResult
      }
      if (err !== "eof") {
        yield* write(upstreamErrorEvent("The upstream stream failed."))
        return { outcome: "error", source: "response_stream_error" } satisfies SseResult
      }
      if (eventBytes > 0) {
        yield* write(upstreamErrorEvent("The upstream stream ended mid-event."))
        return { outcome: "error", source: "response_stream_error" } satisfies SseResult
      }
      if (!sawDone) {
        yield* write(UPSTREAM_INVALID_STREAM)
        return { outcome: "error", source: "response_validation" } satisfies SseResult
      }
      return { outcome: "completed", source: "" } satisfies SseResult
    }
  })

/**
 * The upstream body as a Read: once its first bytes have come, `idleLimitMs` with nothing more
 * aborts the backend call (abort) and the read fails with kind "idle". No limit before the first
 * byte: a long prompt can take many minutes to process, and the client can always cancel.
 */
export const bodyRead = (body: ReadableStream<Uint8Array> | null, idleLimitMs: number, abort: () => void): Read => {
  if (body === null) return Effect.succeed(undefined)
  // Bun exposes readMany at runtime, but node:stream/web omits it from the reader type.
  type Batch = Bun.ReadableStreamDefaultReadManyResult<Uint8Array>
  const reader = body.getReader() as ReturnType<typeof body.getReader> & { readMany(): Batch | Promise<Batch> }
  let started = false
  let idle = false
  const once: Read = Effect.tryPromise({
    // Drain already queued chunks together without waiting for a future token.
    try: async () => reader.readMany(),
    catch: () => new ReadFailure({ kind: idle ? "idle" : "error" })
  }).pipe(
    Effect.map((r) => {
      if (r.done) return undefined
      const bytes = r.value.length === 1 ? r.value[0]! : Buffer.concat(r.value)
      if (bytes.length > 0) started = true
      return bytes
    })
  )
  return Effect.suspend(() =>
    started
      ? once.pipe(
          Effect.timeoutOrElse({
            duration: idleLimitMs,
            orElse: () =>
              Effect.sync(() => {
                idle = true
                abort()
              }).pipe(Effect.andThen(Effect.fail(new ReadFailure({ kind: "idle" }))))
          })
        )
      : once
  )
}
