// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reads the inner /v1 answer into its run: a chat event stream becomes run events and accumulated
 * output, and any other body is kept (a media result, or the error).
 */
import { Effect, Stream } from "effect"
import type { HttpServerResponse } from "effect/http"
import { isObject } from "../../shared/guards.ts"
import { utf8Text } from "../httpx/encode.ts"
import { decodeBody } from "../httpx/json.ts"
import type { Checkpoints } from "./checkpoints.ts"
import { addChunk } from "./output.ts"
import type { RunPolicy } from "./policy.ts"
import type { RetainedRuns } from "./retention.ts"
import type { Run } from "./run.ts"
import { CHAT_TARGET, listError, RUN_CHECKPOINT_EVERY, RUN_EVENT_HELD_FOR, RUN_FAILED, type RunError } from "./runs.ts"

const encoder = new TextEncoder()
const byteLength = (s: string): number => Buffer.byteLength(s, "utf8")

const EVENT_STREAM = "text/event-stream"

/** What an answer is counted against, and where its run is checkpointed. */
export interface AnswerSinks {
  readonly policy: RunPolicy
  readonly retained: RetainedRuns
  readonly checkpoints: Checkpoints
}

export class RunAnswer {
  headers = new Headers()
  status = 0
  sse = false
  private buf: Buffer = Buffer.alloc(0)
  private chunks: Array<Uint8Array> = []
  bodyLength = 0

  constructor(
    private readonly sinks: AnswerSinks,
    readonly r: Run
  ) {}

  /** The error the kept body holds, if it is an error envelope. */
  envelopeError(): RunError | undefined {
    const value = decodeBody(utf8Text(this.body()))?.value
    return isObject(value) && isObject(value["error"]) ? value["error"] : undefined
  }

  /** The kept body. */
  body(): Uint8Array {
    return Buffer.concat(this.chunks)
  }

  writeHeader(code: number): void {
    if (this.status !== 0) return
    this.status = code
    const ct = (this.headers.get("content-type") ?? "").split(";", 1)[0]?.trim() ?? ""
    // Only chat streams become chunks; any other target's body is its result, whatever its type
    // (speech can answer as SSE).
    this.sse = this.r.target === CHAT_TARGET && code >= 200 && code < 300 && ct.toLowerCase() === EVENT_STREAM
  }

  write(b: Uint8Array): void {
    if (this.status === 0) this.writeHeader(200)
    const { policy, retained } = this.sinks
    const r = this.r
    if (!this.sse) {
      if (this.bodyLength + b.length > policy.maxResult) {
        r.stop(RUN_FAILED, "output_limit")
        return
      }
      if (!retained.fits(b.length)) {
        r.stop(RUN_FAILED, "memory_limit")
        return
      }
      retained.hold(r, b.length)
      this.chunks.push(b.slice())
      this.bodyLength += b.length
      return
    }
    this.buf = this.buf.length === 0 ? Buffer.from(b) : Buffer.concat([this.buf, b])
    for (;;) {
      const i = this.buf.indexOf("\n\n")
      if (i < 0) break
      const block = utf8Text(this.buf.subarray(0, i))
      this.buf = this.buf.subarray(i + 2)
      this.event(block)
    }
  }

  /** Takes one relayed SSE event: a chunk, [DONE], or an error. */
  event(block: string): void {
    const data: Array<string> = []
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        const d = line.slice(5)
        data.push(d.startsWith(" ") ? d.slice(1) : d)
      }
    }
    const payload = data.join("\n")
    if (payload === "" || payload === "[DONE]") return
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    if (!isObject(parsed)) return
    const { checkpoints, policy, retained } = this.sinks
    const r = this.r
    const e = parsed["error"]
    if (isObject(e)) {
      // Only bounded, redacted fields are kept and relayed; nothing keeps the backend's bytes.
      r.error = listError(e)
      const event = JSON.stringify({ error: r.error })
      retained.hold(r, byteLength(event))
      r.emit("error", event)
      return
    }
    const size = byteLength(payload)
    r.bytes += size
    if (r.bytes > policy.maxOutput) {
      r.stop(RUN_FAILED, "output_limit")
      return
    }
    // Twice: it is kept as an event and folded into the output, which can't grow by more than it.
    const overLimit = retained.charge(r, 2 * size + RUN_EVENT_HELD_FOR)
    if (overLimit !== undefined) {
      r.stop(RUN_FAILED, overLimit)
      return
    }
    addChunk(r.output, parsed)
    r.emit("chunk", payload)
    if (policy.now() - r.saved >= RUN_CHECKPOINT_EVERY) checkpoints.save(r)
  }
}

/** The answer's body, read as the handler would have written it: piece by piece into w. */
export const readBody = (body: HttpServerResponse.HttpServerResponse["body"], w: RunAnswer): Effect.Effect<void> => {
  switch (body._tag) {
    case "Empty":
      return Effect.void
    case "Uint8Array":
      return Effect.sync(() => w.write(body.body))
    case "Stream":
      return body.stream.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => w.write(chunk))),
        Effect.catchCause(() => Effect.void)
      )
    case "Raw":
    case "FormData": {
      const raw: unknown = body._tag === "Raw" ? body.body : body.formData
      if (typeof raw === "string") return Effect.sync(() => w.write(encoder.encode(raw)))
      if (raw instanceof Uint8Array) return Effect.sync(() => w.write(raw))
      const web = raw instanceof Response ? raw : new Response(raw as ConstructorParameters<typeof Response>[0])
      return readStream(web.body, w)
    }
  }
}

/** Reads a web stream into w; the stream is cancelled if the reading is interrupted. */
const readStream = (stream: ReadableStream<Uint8Array> | null, w: RunAnswer): Effect.Effect<void> =>
  stream === null
    ? Effect.void
    : Effect.acquireUseRelease(
        Effect.sync(() => stream.getReader()),
        (reader) =>
          Effect.tryPromise(async () => {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) return
              w.write(value)
            }
          }).pipe(Effect.catchCause(() => Effect.void)),
        (reader) => Effect.promise(() => reader.cancel().catch(() => {}))
      )
