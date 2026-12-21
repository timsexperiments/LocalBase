// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Detached runs (DESIGN §21; internal/gateway/runs/runs.go, exec.go, writer.go, events.go, store.go,
 * http.go): a UI inference request that runs on the server independent of any browser connection.
 * A run dispatches its body to the real /v1 handler on a fiber of its own, so validation, scopes,
 * admission, the queue and memory pressure are the API's own. Pages follow it over SSE, resume with
 * Last-Event-ID, and only an explicit Stop cancels it. Nothing about /v1 itself changes.
 *
 * The /v1 handler is an Effect HTTP app (`Options.handler`). Its answer is read as Go's runWriter
 * reads what the handler writes: a chat event stream becomes run events and accumulated output, any
 * other body is kept (a media result, or the error). Stopping a run aborts the inner request's
 * signal and interrupts the handler and the reading of its body, as Go cancels its context.
 *
 * Everything here runs on one thread, so Go's locks have no counterpart: each state change is a
 * synchronous step that nothing interleaves with.
 */
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Scope, Stream, Tracer } from "effect"
import type { LogLevel } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { marshalGo, marshalSorted } from "../../obs/json.ts"
import { RunSpan } from "../../otlp/trace.ts"
import { readOwnedRegular, warnRefusedWrite } from "../../safefile/safefile.ts"
import { AUDIO_TRUNCATED_HEADER, NOTE_AUDIO_TRUNCATED } from "../httpx/audio.ts"
import * as ApiError from "../httpx/errors.ts"
import { utf8Text } from "../httpx/gojson.ts"
import { type RunHooks, withRunHooks } from "../httpx/hooks.ts"
import { MAX_REQUEST_BYTES, readBounded } from "../httpx/json.ts"
import { BrowserPrincipal, CurrentPrincipal } from "../httpx/principal.ts"
import { CurrentRecorder } from "../httpx/recorder.ts"
import { milliseconds, round2 } from "../httpx/timing.ts"
import { pathOf } from "../browser/paths.ts"
import { streamingChatBody } from "./chatbody.ts"
import { requestModel } from "./model.ts"
import { addChunk, emptyOutput, type RunOutput, snapshot } from "./output.ts"
import { decodeRecord, encodeRecord, type RunRecord } from "./record.ts"
import { CheckpointStore } from "./store.ts"
import {
  ACTIVE_PER_OWNER,
  CHAT_TARGET,
  isTerminal,
  labelOf,
  listError,
  MAX_BODY,
  MAX_RESULT,
  memoryFullError,
  noResultError,
  RUN_ACTIVE_TOTAL,
  RUN_CANCELLED,
  RUN_CHECKPOINT_EVERY,
  RUN_COMPLETED,
  RUN_EVENT_HELD_FOR,
  RUN_FAILED,
  RUN_IN_PROGRESS,
  RUN_INTERRUPTED,
  RUN_MAX_DURATION,
  RUN_MAX_HELD,
  RUN_MAX_OUTPUT,
  RUN_PING,
  RUN_QUEUED,
  RUN_RETAINED_PER_OWNER,
  RUN_RETENTION,
  RUN_STOP_WAIT,
  RUNS_MAX_HELD,
  type RunError,
  rfc3339Nano,
  stamp
} from "./runs.ts"

const encoder = new TextEncoder()
const byteLength = (s: string): number => Buffer.byteLength(s, "utf8")

/** The gateway's /v1 routes, as an Effect HTTP app: what serves a run's inner request. */
export type InnerHandler = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest
>

/** Options: what the run manager needs from the gateway around it. */
export interface Options {
  /** The gateway, which serves a run's inner request. */
  readonly handler: InnerHandler
  /** Whose runs a request may see (runOwner). */
  readonly owner: Effect.Effect<string, never, HttpServerRequest.HttpServerRequest>
  /** "" or absent keeps runs in memory only. */
  readonly dir?: string | undefined
  /** 0 or absent: RUN_MAX_HELD and RUNS_MAX_HELD. */
  readonly maxHeld?: number | undefined
  readonly maxHeldTotal?: number | undefined
  /** ms; 0 or absent: RUN_MAX_DURATION. */
  readonly maxDuration?: number | undefined
}

/** One event of a run's stream. */
export interface RunEvent {
  readonly id: number
  readonly name: string
  readonly data: string
}

/** newRunID: 128 random bits. */
export const newRunID = (): string => "run_" + randomBytes(16).toString("hex")

/** A run: its public state (the checkpoint's record) and what it holds while it is retained. */
export class Run implements RunRecord {
  id = ""
  object = "localbase.run"
  owner = ""
  target = ""
  label = ""
  model = ""
  status = ""
  reason = ""
  error: RunError | undefined = undefined
  requestId = ""
  createdAt = 0
  startedAt: number | undefined = undefined
  endedAt: number | undefined = undefined
  expiresAt: number | undefined = undefined
  /** The checkpoint's event count (Go's Events). */
  events = 0

  output: RunOutput = emptyOutput()
  /** A media run's response body, never checkpointed. */
  result: Uint8Array | undefined = undefined
  resultType = ""
  /** Facts about the result that a header carries on /v1. */
  notes: Array<string> = []
  eventList: Array<RunEvent> = []
  bytes = 0
  /** What it counts towards Manager.held. */
  held = 0
  /** Done and replaced on every event. */
  notify: Deferred.Deferred<void> = Deferred.makeUnsafe<void>()
  /** Done when the run ends. */
  readonly done: Deferred.Deferred<void> = Deferred.makeUnsafe<void>()
  cancel: (() => void) | undefined = undefined
  stopStatus = ""
  stopReason = ""
  /** The inference's terminal source. */
  source = ""
  queuedSeen = false
  /** Read back from a checkpoint after a restart. */
  restored = false
  /** The request body, counted in Manager.held while the inner request holds it. */
  body = 0
  /** Deleted before it ended: finish gives back what it held since. */
  dismissed = false
  saved = 0
  span: Tracer.Span | undefined = undefined

  constructor(fields: Partial<RunRecord> = {}) {
    Object.assign(this, fields)
  }

  terminal(): boolean {
    return isTerminal(this.status)
  }

  /**
   * emit: appends an event and wakes the readers. They wake once the step that emitted it is over (Go
   * holds the run's lock through it): finish emits its status and its end together, and a reader woken
   * in between would see a finished run without its end event.
   */
  emit(name: string, data: string): void {
    this.eventList.push({ id: this.eventList.length + 1, name, data })
    const woken = this.notify
    this.notify = Deferred.makeUnsafe<void>()
    queueMicrotask(() => Deferred.doneUnsafe(woken, Exit.void))
  }

  setStatus(status: string, reason: string): void {
    this.status = status
    this.reason = reason
    this.emit("status", marshalSorted(reason === "" ? { status } : { status, reason }))
  }

  lastEventID(): number {
    return this.restored ? this.events + 2 : this.eventList.length // snapshot, end
  }

  /** view: the public run object. */
  view(withOutput: boolean): Record<string, unknown> {
    const v: Record<string, unknown> = {
      id: this.id,
      object: "localbase.run",
      target: this.target,
      label: this.label,
      model: this.model,
      status: this.status,
      error: listError(this.error) ?? null,
      createdAt: rfc3339Nano(this.createdAt),
      startedAt: stamp(this.startedAt),
      endedAt: stamp(this.endedAt),
      expiresAt: stamp(this.expiresAt),
      lastEventId: this.lastEventID(),
      resumable: false
    }
    if (this.reason !== "") v["reason"] = this.reason
    if (this.requestId !== "") v["requestId"] = this.requestId
    if (this.status === RUN_INTERRUPTED) {
      v["continuation"] = {
        by: "client",
        message:
          "LocalBase does not keep the request, so it cannot resume this run. To continue, send the conversation " +
          "again with the partial reply."
      }
    }
    if (withOutput && this.target === CHAT_TARGET) v["output"] = snapshot(this.output)
    if (this.result !== undefined) {
      const res: Record<string, unknown> = {
        contentType: this.resultType,
        bytes: this.result.length,
        url: "/_localbase/runs/" + this.id + "/result"
      }
      if (this.notes.length > 0) res["notes"] = [...this.notes]
      v["result"] = res
    }
    return v
  }

  /** eventsAfter: what a stream has yet to send. */
  eventsAfter(after: number): {
    readonly pending: ReadonlyArray<RunEvent>
    readonly notify: Deferred.Deferred<void>
    readonly ended: boolean
    readonly total: number
  } {
    const pending = after >= 0 && after < this.eventList.length ? this.eventList.slice(after) : []
    return {
      pending,
      notify: this.notify,
      ended: this.terminal() && this.endedAt !== undefined,
      total: this.eventList.length
    }
  }
}

const EVENT_STREAM = "text/event-stream"

/** runWriter: receives the inner /v1 answer. An event stream becomes run events and accumulated output; anything else is kept for the result or the error. */
export class RunWriter {
  headers = new Headers()
  status = 0
  sse = false
  private buf: Buffer = Buffer.alloc(0)
  private chunks: Array<Uint8Array> = []
  bodyLength = 0

  constructor(
    readonly m: Manager,
    readonly r: Run
  ) {}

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
    const m = this.m
    const r = this.r
    if (!this.sse) {
      if (this.bodyLength + b.length > m.maxResult) {
        m.stop(r, RUN_FAILED, "output_limit")
        return
      }
      if (m.held + b.length > m.maxHeldTotal) {
        m.stop(r, RUN_FAILED, "memory_limit")
        return
      }
      m.held += b.length
      r.held += b.length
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

  /** event: takes one relayed SSE event: a chunk, [DONE], or an error. */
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
    // json.Unmarshal of null into a map leaves it nil, with no error.
    if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) return
    const obj = (parsed ?? {}) as Record<string, unknown> // an object or null, checked above
    const r = this.r
    const m = this.m
    const e = obj["error"]
    if (typeof e === "object" && e !== null && !Array.isArray(e)) {
      // The run keeps the error as its read gives it, and the event carries the same, in the envelope
      // the backend used: each field only as its own kind, each text bounded and redacted, the
      // backend's own fields left out. Nothing keeps the backend's bytes.
      r.error = listError(e as RunError) // an object, checked above
      const event = marshalGo({ error: r.error })
      const n = byteLength(event)
      r.held += n
      m.held += n
      r.emit("error", event)
      return
    }
    const stop = (reason: string) => {
      if (r.stopStatus === "") {
        r.stopStatus = RUN_FAILED
        r.stopReason = reason
        r.cancel?.()
      }
    }
    const size = byteLength(payload)
    r.bytes += size
    if (r.bytes > m.maxOutput) {
      stop("output_limit")
      return
    }
    // Twice: it is kept as an event and folded into the output, which can't grow by more than it.
    const reason = m.charge(r, 2 * size + RUN_EVENT_HELD_FOR)
    if (reason !== "") {
      stop(reason)
      return
    }
    addChunk(r.output, obj)
    r.emit("chunk", payload)
    if (m.now() - r.saved >= RUN_CHECKPOINT_EVERY) m.checkpoint(r)
  }
}

/** The answer's body, read as the handler would have written it: piece by piece into w. */
const readBody = (body: HttpServerResponse.HttpServerResponse["body"], w: RunWriter): Effect.Effect<void> => {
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
      const web = raw instanceof Response ? raw : new Response(raw as ConstructorParameters<typeof Response>[0]) // what a web Response takes
      return readStream(web.body, w)
    }
  }
}

/** Reads a web stream into w; the stream is cancelled if the reading is interrupted. */
const readStream = (stream: ReadableStream<Uint8Array> | null, w: RunWriter): Effect.Effect<void> =>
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

/** Waits for the signal to abort. */
const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void)
    const on = () => resume(Effect.void)
    signal.addEventListener("abort", on, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", on))
  })

/** The request's client went away: Bun aborts the web request's signal when its connection closes. */
const clientGone = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<void> =>
  request.source instanceof Request ? aborted(request.source.signal) : Effect.never

/** httpx.JSON: v as Go's json.Encoder writes it (maps' keys sorted), with status. */
const jsonAnswer = (status: number, v: unknown, headers: Readonly<Record<string, string>> = {}) =>
  HttpServerResponse.text(marshalGo(v) + "\n", { status, headers, contentType: "application/json" })

const answer = (e: ApiError.ApiError) => ApiError.toResponse(e)

/** tooManyRuns: the refusal over ACTIVE_PER_OWNER or RUN_ACTIVE_TOTAL. */
const tooManyRuns = () =>
  new ApiError.ApiError({
    status: 429,
    type: "rate_limit_error",
    code: "too_many_runs",
    message: `Too many generations are running (at most ${ACTIVE_PER_OWNER} per account). Wait for one to finish or stop one.`,
    headers: { "retry-after": "5" }
  })

const runNotFound = () =>
  new ApiError.ApiError({ status: 404, type: "invalid_request_error", code: "run_not_found", message: "No such run." })

const LOG_MESSAGES: Readonly<Record<string, string>> = {
  "run.started": "Run started.",
  "run.completed": "Run completed.",
  "run.failed": "Run failed.",
  "run.cancelled": "Run stopped.",
  "run.interrupted": "Run interrupted.",
  "run.expired": "Run expired.",
  "run.dismissed": "Run dismissed."
}

const END_EVENTS: Readonly<Record<string, string>> = {
  [RUN_COMPLETED]: "run.completed",
  [RUN_FAILED]: "run.failed",
  [RUN_CANCELLED]: "run.cancelled",
  [RUN_INTERRUPTED]: "run.interrupted"
}

/** closeRunsWait: how long closing the manager gives a run that is still going to end (ms). */
export const CLOSE_RUNS_WAIT = 1000

const nowNanos = (): bigint => BigInt(Date.now()) * 1_000_000n

/** The origin of a run's inner request (as call.go's): its URL is this and the target, whatever the caller's Host. */
const INNER_ORIGIN = "http://localbase.internal"

/**
 * innerRequestId: the request id the gateway's middleware gave the inner request. The middleware puts
 * it on the request's span (`localbase.request_id`) before the handler runs, as Go's sets the
 * X-Localbase-Request-Id header first; it is read from the spans of the fiber the queued hook runs
 * on, up to the run's own. "" when there is none.
 */
const innerRequestId = (run: Tracer.Span): string => {
  const fiber = Fiber.getCurrent()
  if (fiber === undefined) return ""
  let span = Option.getOrUndefined(Context.getOption(fiber.context, Tracer.ParentSpan))
  while (span !== undefined && span._tag === "Span" && span !== run) {
    const id = span.attributes.get("localbase.request_id")
    if (typeof id === "string" && id !== "") return id
    span = Option.getOrUndefined(span.parent)
  }
  return ""
}

/** Manager: the runs, and the routes under /_localbase/runs. */
export class Manager {
  readonly dir: string
  now: () => number = Date.now
  retention = RUN_RETENTION
  maxDuration: number
  ping = RUN_PING
  stopWait = RUN_STOP_WAIT
  maxOutput = RUN_MAX_OUTPUT
  maxResult = MAX_RESULT
  maxHeld: number
  maxHeldTotal: number
  /** What all retained runs hold. */
  held = 0
  readonly runs = new Map<string, Run>()
  closing = false
  readonly quit: Deferred.Deferred<void> = Deferred.makeUnsafe<void>()
  /** The runs whose inner request has not ended (Go's wait group). */
  private readonly going = new Set<Deferred.Deferred<void>>()
  /** Where checkpoints are written, off the gateway's thread. */
  readonly store: CheckpointStore = new CheckpointStore((e) => this.runSync(warnRefusedWrite(e)))
  /** If set, runs once a new run is visible to shutdown (tests). */
  afterPublish: (() => Effect.Effect<void>) | undefined = undefined

  constructor(
    readonly options: Options,
    private readonly context: Context.Context<never>
  ) {
    this.dir = options.dir ?? ""
    this.maxHeld = options.maxHeld !== undefined && options.maxHeld > 0 ? options.maxHeld : RUN_MAX_HELD
    this.maxHeldTotal =
      options.maxHeldTotal !== undefined && options.maxHeldTotal > 0 ? options.maxHeldTotal : RUNS_MAX_HELD
    this.maxDuration =
      options.maxDuration !== undefined && options.maxDuration > 0 ? options.maxDuration : RUN_MAX_DURATION
  }

  /** Runs a step's effect (a log line, a file write) now, with the manager's services. */
  private runSync<A>(effect: Effect.Effect<A>): A {
    return Effect.runSyncWith(this.context)(effect)
  }

  /** charge: counts n more bytes held for a chat run, unless that passes a limit: then it counts nothing and says which. */
  charge(r: Run, n: number): string {
    if (r.held + n > this.maxHeld) return "output_limit"
    if (this.held + n > this.maxHeldTotal) return "memory_limit"
    this.held += n
    r.held += n
    return ""
  }

  /** memoryFullError: what holds the memory and what to do, for a run stopped by the total limit. */
  memoryFullError(): RunError {
    const runs = [...this.runs.values()].map((r) => ({ terminal: r.terminal(), held: r.held, expiresAt: r.expiresAt }))
    return memoryFullError(runs, this.held, this.maxHeldTotal, this.now())
  }

  /** release: ends what a run holds, when it is dropped. */
  release(r: Run): void {
    this.held -= r.held + r.body
    r.held = 0
    r.body = 0
  }

  /**
   * dismiss: drops a run its owner deleted. A run that hadn't ended by then (a stop it took longer than
   * stopWait to obey) is given back once more when it ends, by finish.
   */
  dismiss(r: Run): void {
    this.runs.delete(r.id)
    r.dismissed = true
    this.release(r)
    this.remove(r.id)
    this.log(r, "run.dismissed")
  }

  /** overActive: whether owner may start no more runs. */
  overActive(owner: string): boolean {
    let active = 0
    let mine = 0
    for (const o of this.runs.values()) {
      if (o.terminal()) continue
      active++
      if (o.owner === owner) mine++
    }
    return mine >= ACTIVE_PER_OWNER || active >= RUN_ACTIVE_TOTAL
  }

  /** ActiveCount: how many runs have not finished, whoever owns them. */
  activeCount(): number {
    let n = 0
    for (const o of this.runs.values()) if (!o.terminal()) n++
    return n
  }

  /** stop: cancels an active run with a final status. The first stop wins. */
  stop(r: Run, status: string, reason: string): void {
    if (r.terminal() || r.stopStatus !== "" || r.cancel === undefined) return
    r.stopStatus = status
    r.stopReason = reason
    r.cancel()
  }

  /** trim: drops the owner's oldest finished runs over the retained limit. */
  trim(owner: string): void {
    const mine = [...this.runs.values()].filter((r) => r.owner === owner)
    if (mine.length <= RUN_RETAINED_PER_OWNER) return
    mine.sort((a, b) => a.createdAt - b.createdAt)
    let excess = mine.length - RUN_RETAINED_PER_OWNER
    for (const r of mine) {
      if (excess === 0) break
      if (!r.terminal()) continue
      this.runs.delete(r.id)
      this.release(r)
      this.remove(r.id)
      this.log(r, "run.dismissed")
      excess--
    }
  }

  // --- telemetry

  /** log: records a lifecycle event: ids and outcomes, never content. */
  log(r: Run, event: string): void {
    const attrs: Record<string, unknown> = {
      event,
      category: "run",
      run_id: r.id,
      target: r.target,
      model_id: r.model,
      owner: r.owner,
      status: r.status
    }
    if (r.requestId !== "") attrs["request_id"] = r.requestId
    if (r.reason !== "") attrs["reason"] = r.reason
    const code = r.error?.["code"]
    if (typeof code === "string" && code !== "") attrs["error_code"] = code
    if (r.endedAt !== undefined) {
      attrs["duration_ms"] = round2(milliseconds(r.endedAt - r.createdAt))
      attrs["output_bytes"] = r.bytes + (r.result?.length ?? 0)
      attrs["events"] = r.eventList.length
    }
    const level: LogLevel.Severity = event === "run.failed" || event === "run.interrupted" ? "Warn" : "Info"
    this.runSync(Effect.logWithLevel(level)(LOG_MESSAGES[event] ?? event).pipe(Effect.annotateLogs(attrs)))
  }

  // --- checkpoints

  path(id: string): string {
    return join(this.dir, id + ".json")
  }

  /**
   * checkpoint: writes the run's state, output included, for a restart to report (DESIGN §21.6). The
   * write itself is the store's thread's (store.ts): this step only hands it the bytes.
   */
  checkpoint(r: Run): void {
    if (this.dir === "") return
    const text = encodeRecord({ ...r, events: r.restored ? r.events : r.eventList.length }, r.output)
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    } catch {
      return
    }
    this.store.write(this.path(r.id), text)
    r.saved = this.now()
  }

  remove(id: string): void {
    if (this.dir !== "") this.store.remove(this.path(id))
  }

  /**
   * sweepStart: reads the checkpoints a previous gateway left: unfinished runs become interrupted
   * (gateway_restart), expired and unreadable files go.
   */
  sweepStart(): void {
    if (this.dir === "") return
    let names: Array<string>
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return
    }
    const now = this.now()
    for (const name of names) {
      const p = join(this.dir, name)
      const id = name.endsWith(".json") ? name.slice(0, -5) : undefined
      const bytes = this.runSync(
        readOwnedRegular(p).pipe(Effect.catch(() => Effect.succeed<Uint8Array | undefined>(undefined)))
      )
      const decoded = bytes === undefined ? undefined : decodeRecord(utf8Text(bytes))
      if (
        id === undefined ||
        !id.startsWith("run_") ||
        bytes === undefined ||
        decoded === undefined ||
        decoded.record.id !== id ||
        decoded.record.owner === ""
      ) {
        this.removePath(p)
        continue
      }
      const r = new Run(decoded.record)
      r.output = decoded.output
      r.restored = true
      Deferred.doneUnsafe(r.done, Exit.void)
      if (r.terminal() && (r.expiresAt === undefined || now >= r.expiresAt)) {
        this.removePath(p)
        continue
      }
      r.held = bytes.length // Its output is back in memory.
      this.held += r.held
      if (!r.terminal() || (r.target !== CHAT_TARGET && r.status === RUN_COMPLETED)) {
        // Unfinished, or a media result that lived in memory only and is gone: either way the run
        // was interrupted by the restart.
        r.status = RUN_INTERRUPTED
        r.reason = "gateway_restart"
        r.endedAt = now
        r.expiresAt = now + this.retention
        this.checkpoint(r)
        this.log(r, "run.interrupted")
      }
      this.runs.set(id, r)
    }
  }

  private removePath(p: string): void {
    try {
      fs.rmSync(p, { force: true, recursive: false })
    } catch {
      // as os.Remove
    }
  }

  /** sweepExpired: deletes finished runs past their retention. */
  sweepExpired(): void {
    const now = this.now()
    const gone: Array<Run> = []
    for (const [id, r] of this.runs) {
      if (r.terminal() && r.expiresAt !== undefined && now >= r.expiresAt) {
        this.runs.delete(id)
        gone.push(r)
      }
    }
    for (const r of gone) {
      this.release(r)
      this.remove(r.id)
      this.log(r, "run.expired")
    }
  }

  /** Janitor: sweeps expired runs every minute until the manager closes. */
  janitor(): Effect.Effect<void> {
    return Effect.sleep(60_000).pipe(
      Effect.andThen(Effect.sync(() => this.sweepExpired())),
      Effect.forever,
      Effect.raceFirst(Deferred.await(this.quit))
    )
  }

  // --- execution

  /**
   * create: starts a run of target with the request's body. A request the /v1 handler refuses before
   * queueing (validation, scope, unknown model) is answered here as /v1 would, and no run exists.
   */
  create(
    target: string
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> {
    const m = this
    return Effect.gen(function* () {
      const label = labelOf(target)
      if (label === undefined) return answer(ApiError.routeDisabled())
      const req = yield* HttpServerRequest.HttpServerRequest
      // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
      if (req.method !== "POST") return answer(ApiError.methodNotAllowed("POST"))
      const owner = yield* m.options.owner
      // Before the body is read (up to MAX_BODY), and again below, where it counts.
      if (m.overActive(owner)) return answer(tooManyRuns())
      const read = yield* readRunBody(target)
      if (read instanceof ApiError.ApiError) return answer(read)
      const body = read
      const now = m.now()
      const r = new Run({ id: newRunID(), owner, target, label, status: RUN_QUEUED, createdAt: now })
      r.model = requestModel(req.headers["content-type"] ?? "", body)
      // The body counts towards what runs hold while the inner request holds it. One that doesn't
      // fit gives a run that has already ended, as a run stopped by that limit ends.
      let size = body.length
      let fullError: RunError | undefined
      if (m.held + size > m.maxHeldTotal) {
        fullError = m.memoryFullError()
        size = 0
      }
      if (m.closing) return answer(ApiError.serviceUnavailable("Gateway"))
      if (m.overActive(owner)) return answer(tooManyRuns())
      const location = { location: "/_localbase/runs/" + r.id, "cache-control": "no-store" }
      if (fullError !== undefined) {
        r.error = fullError
        r.endedAt = now
        r.expiresAt = now + m.retention
        r.setStatus(RUN_FAILED, "memory_limit")
        r.emit("end", marshalGo(r.view(false)))
        Deferred.doneUnsafe(r.done, Exit.void)
        m.runs.set(r.id, r)
        m.trim(owner)
        m.checkpoint(r)
        const v = r.view(true)
        m.log(r, "run.failed")
        return jsonAnswer(202, v, location)
      }
      m.held += size
      r.body = size
      // Everything shutdown needs is in place before the run can be seen: it either refused this run
      // above or finds it here, stops it and waits for it.
      const abort = new AbortController()
      r.cancel = () => abort.abort()
      const going = Deferred.makeUnsafe<void>()
      m.going.add(going)
      m.runs.set(r.id, r)
      m.trim(owner)
      if (m.afterPublish !== undefined) yield* m.afterPublish()

      const span = yield* Effect.makeSpan("localbase.run", { kind: "internal" })
      r.span = span
      span.attribute("localbase.run.id", r.id)
      span.attribute("localbase.run.target", target)
      const ready = Deferred.makeUnsafe<void>()
      const signal = () => Deferred.doneUnsafe(ready, Exit.void)
      const rw = new RunWriter(m, r)
      const queued = Deferred.makeUnsafe<void>()
      const hooks: RunHooks = {
        queued: () => {
          r.queuedSeen = true
          r.requestId = innerRequestId(span)
          Deferred.doneUnsafe(queued, Exit.void)
          r.setStatus(RUN_QUEUED, "")
          m.checkpoint(r)
          m.log(r, "run.started")
          signal()
        },
        admitted: () => {
          r.startedAt = m.now()
          r.setStatus(RUN_IN_PROGRESS, "")
          m.checkpoint(r)
        },
        finished: (source) => {
          r.source = source
        }
      }
      // The inner request acts as the caller: the /v1 guard checks its scope.
      const principal = yield* CurrentPrincipal
      // The URL is the target on a fixed origin, as http.NewRequest(POST, target) gives Go: the caller's
      // Host is only a header (Go's inner.Host), never part of where the request goes.
      const headers: Record<string, string> = {}
      const host = req.headers["host"]
      if (host !== undefined) headers["host"] = host
      const contentType = req.headers["content-type"]
      if (contentType !== undefined) headers["content-type"] = contentType
      const inner = HttpServerRequest.fromWeb(
        new Request(INNER_ORIGIN + target, {
          method: "POST",
          body: body.slice(),
          headers,
          signal: abort.signal
        })
      ).modify({ remoteAddress: req.remoteAddress })
      const serve = Effect.gen(function* () {
        const response = yield* m.options.handler.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, inner),
          Effect.provideService(CurrentRecorder, undefined),
          Effect.provideService(BrowserPrincipal, principal),
          withRunHooks(hooks),
          Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 500 })))
        )
        for (const [k, v] of Object.entries(response.headers)) rw.headers.set(k, v)
        const ct = "contentType" in response.body ? response.body.contentType : undefined
        if (!rw.headers.has("content-type") && ct !== undefined && ct !== "") rw.headers.set("content-type", ct)
        rw.writeHeader(response.status)
        yield* readBody(response.body, rw).pipe(withRunHooks(hooks))
      })
      const timer = setTimeout(() => m.stop(r, RUN_INTERRUPTED, "max_duration"), m.maxDuration)
      // A stop interrupts the inner request once it has reached the queue. Before that the handler
      // still answers as it would (Go's runs on a cancelled context, which its checks before the
      // queue don't look at), and create answers with that.
      yield* Effect.raceFirst(serve, aborted(abort.signal).pipe(Effect.andThen(Deferred.await(queued)))).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            clearTimeout(timer)
            m.finish(r, rw)
            signal()
            m.going.delete(going)
            Deferred.doneUnsafe(going, Exit.void)
          })
        ),
        Effect.withParentSpan(span),
        Effect.forkDetach
      )
      yield* Deferred.await(ready)

      if (!r.queuedSeen) {
        // Refused before the queue: answer as /v1 and forget the run.
        m.runs.delete(r.id)
        m.release(r)
        m.remove(r.id)
        span.end(nowNanos(), Exit.void)
        const status = rw.status === 0 || rw.status < 400 ? 502 : rw.status
        const headers: Record<string, string> = {}
        rw.headers.forEach((v, k) => {
          if (k !== "x-localbase-request-id" && k !== "content-type" && k !== "content-length") headers[k] = v
        })
        return HttpServerResponse.uint8Array(rw.body(), {
          status,
          headers,
          contentType: "application/json; charset=utf-8"
        })
      }
      return jsonAnswer(202, r.view(true), location)
    })
  }

  /** finish: settles a run once its inner request has returned. */
  finish(r: Run, rw: RunWriter): void {
    const full = r.stopReason === "memory_limit"
    this.held -= r.body // the inner request is done with it
    r.body = 0
    const fullError = full ? this.memoryFullError() : undefined
    if (!r.queuedSeen) {
      Deferred.doneUnsafe(r.done, Exit.void) // create forgets it; a DELETE may be waiting for it
      return
    }
    let status = RUN_COMPLETED
    let reason = ""
    if (r.stopStatus !== "") {
      status = r.stopStatus
      reason = r.stopReason
      if (fullError !== undefined) r.error = fullError
    } else if (r.source === "memory_emergency") {
      status = RUN_INTERRUPTED
      reason = "memory_pressure"
    } else if (r.error !== undefined) {
      status = RUN_FAILED
    } else if (r.target !== CHAT_TARGET && rw.status >= 200 && rw.status < 300) {
      r.result = rw.body()
      r.resultType = rw.headers.get("content-type") ?? ""
      if (rw.headers.get(AUDIO_TRUNCATED_HEADER) === "true") r.notes.push(NOTE_AUDIO_TRUNCATED)
    } else if (rw.status >= 400 || !rw.sse) {
      status = RUN_FAILED
      r.error = envelopeError(rw.body()) ?? noResultError()
    }
    if (rw.bodyLength > 0 && r.result === undefined) {
      // The error was taken from it, if anything was.
      r.held -= rw.bodyLength
      this.held -= rw.bodyLength
    }
    const now = this.now()
    r.endedAt = now
    r.expiresAt = now + this.retention
    r.setStatus(status, reason)
    r.emit("end", marshalGo(r.view(false)))
    this.checkpoint(r)
    Deferred.doneUnsafe(r.done, Exit.void)
    if (r.dismissed) {
      this.release(r)
      this.remove(r.id)
    }
    const span = r.span
    if (span !== undefined) {
      span.attribute("localbase.run.status", status)
      if (status === RUN_FAILED && span instanceof RunSpan) span.setError("")
      span.end(nowNanos(), Exit.void)
    }
    this.log(r, END_EVENTS[status] ?? "run." + status)
  }

  /**
   * Shutdown: interrupts active runs (gateway_restart) and ends every event stream, before the HTTP
   * server drains and the runtimes stop. wait is in ms.
   */
  shutdown(wait: number): Effect.Effect<void> {
    const m = this
    return Effect.gen(function* () {
      if (m.closing) return
      m.closing = true
      for (const r of [...m.runs.values()]) m.stop(r, RUN_INTERRUPTED, "gateway_restart")
      const going = [...m.going]
      // The runs' last checkpoints are part of their ending, as Go writes them before Done.
      yield* Effect.raceFirst(
        Effect.forEach(going, (d) => Deferred.await(d), { discard: true }).pipe(Effect.andThen(m.store.flush)),
        Effect.sleep(wait)
      )
      Deferred.doneUnsafe(m.quit, Exit.void)
    })
  }

  // --- routes

  /** lookup: the caller's run, or undefined: someone else's run is as unknown as a missing one. */
  private lookup(id: string): Effect.Effect<Run | undefined, never, HttpServerRequest.HttpServerRequest> {
    const r = this.runs.get(id)
    if (r === undefined) return Effect.succeed(undefined)
    return Effect.map(this.options.owner, (owner) => (r.owner === owner ? r : undefined))
  }

  /** List: GET /_localbase/runs: the caller's runs for the "Generating…" indicator, newest first, without output or request text. */
  get list(): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> {
    const m = this
    return Effect.gen(function* () {
      m.sweepExpired()
      const owner = yield* m.options.owner
      const mine = [...m.runs.values()].filter((r) => r.owner === owner)
      mine.sort((a, b) => b.createdAt - a.createdAt)
      const data = mine.map((r) => {
        const item: Record<string, unknown> = {
          id: r.id,
          target: r.target,
          label: r.label,
          model: r.model,
          status: r.status,
          createdAt: rfc3339Nano(r.createdAt),
          startedAt: stamp(r.startedAt),
          endedAt: stamp(r.endedAt)
        }
        if (r.reason !== "") item["reason"] = r.reason
        // A run that stopped says why, as its own read does.
        if (r.error !== undefined) item["error"] = listError(r.error)
        return item
      })
      return jsonAnswer(200, { object: "list", data }, { "cache-control": "no-store" })
    })
  }

  /**
   * Route: serves /_localbase/runs/{rest...}: v1/<route> creates; {id}, {id}/events, {id}/cancel and
   * {id}/result act on one run.
   */
  get route(): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> {
    const m = this
    return Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const path = pathOf(req.url)
      const prefix = "/_localbase/runs/"
      const rest = path.startsWith(prefix) ? path.slice(prefix.length) : ""
      if (rest.startsWith("v1/")) return yield* m.create("/v1/" + rest.slice(3))
      m.sweepExpired()
      const slash = rest.indexOf("/")
      const id = slash < 0 ? rest : rest.slice(0, slash)
      const action = slash < 0 ? "" : rest.slice(slash + 1)
      const r = yield* m.lookup(id)
      if (r === undefined) return answer(runNotFound())
      switch (action) {
        case "":
          if (req.method === "GET") return jsonAnswer(200, r.view(true), { "cache-control": "no-store" })
          if (req.method === "DELETE") {
            m.stop(r, RUN_CANCELLED, "stopped")
            const outcome = yield* Effect.raceAll([
              Effect.as(Deferred.await(r.done), "done"),
              Effect.as(Effect.sleep(m.stopWait), "waited"),
              Effect.as(clientGone(req), "gone")
            ])
            // The caller left: the run is stopped, and stays until it expires.
            if (outcome === "gone") return HttpServerResponse.empty({ status: 200 })
            m.dismiss(r)
            return jsonAnswer(200, { id: r.id, object: "localbase.run.deleted", deleted: true })
          }
          // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
          return answer(ApiError.methodNotAllowed("GET, DELETE"))
        case "cancel":
          if (req.method !== "POST") return answer(ApiError.methodNotAllowed("POST"))
          m.stop(r, RUN_CANCELLED, "stopped")
          yield* Effect.raceFirst(Deferred.await(r.done), Effect.sleep(m.stopWait))
          return jsonAnswer(200, r.view(true))
        case "result": {
          if (req.method !== "GET") return answer(ApiError.methodNotAllowed("GET"))
          const body = r.result
          if (body === undefined) {
            return answer(
              new ApiError.ApiError({
                status: 409,
                type: "invalid_request_error",
                code: "run_result_unavailable",
                message: "This run has no result to fetch: it has not completed, or it is not a media run."
              })
            )
          }
          return HttpServerResponse.uint8Array(body, {
            status: 200,
            headers: { "cache-control": "no-store", "content-length": String(body.length) },
            contentType: r.resultType
          })
        }
        case "events":
          if (req.method !== "GET") return answer(ApiError.methodNotAllowed("GET"))
          return m.events(req, r)
        default:
          return answer(runNotFound())
      }
    })
  }

  /**
   * events: streams a run: everything after Last-Event-ID (or ?after=), then live, with a comment
   * keep-alive, until the end event (DESIGN §21.3).
   */
  events(req: HttpServerRequest.HttpServerRequest, r: Run): HttpServerResponse.HttpServerResponse {
    const after = eventCursor(req)
    if (after === undefined) {
      return answer(
        new ApiError.ApiError({
          status: 400,
          type: "invalid_request_error",
          code: "invalid_event_cursor",
          message: "The event cursor must be a whole number, 0 or more."
        })
      )
    }
    const m = this
    const format = (e: RunEvent) => `id: ${e.id}\nevent: ${e.name}\ndata: ${e.data}\n\n`
    const stream = Stream.callback<Uint8Array>((queue) =>
      Effect.gen(function* () {
        const send = (s: string) => Queue.offer(queue, encoder.encode(s))
        if (r.restored) {
          // The event buffer did not survive the restart, and a resuming page's last id may be past
          // the last checkpoint: whatever it sends, it gets the snapshot and end, numbered after the
          // checkpointed events.
          const base = r.events
          yield* send(
            format({ id: base + 1, name: "snapshot", data: marshalGo(r.view(true)) }) +
              format({ id: base + 2, name: "end", data: marshalGo(r.view(false)) })
          )
          yield* Queue.end(queue)
          return
        }
        yield* send(": connected\n\n")
        let cursor = after
        let nextPing = Date.now() + m.ping
        for (;;) {
          const { pending, notify, ended, total } = r.eventsAfter(cursor)
          const last = pending[pending.length - 1]
          if (last !== undefined) {
            yield* send(pending.map(format).join(""))
            cursor = last.id
          }
          if (ended && cursor >= total) {
            yield* Queue.end(queue)
            return
          }
          const woke = yield* Effect.raceAll([
            Effect.as(Deferred.await(notify), "event"),
            Effect.as(Effect.sleep(Math.max(0, nextPing - Date.now())), "ping"),
            Effect.as(Deferred.await(m.quit), "quit")
          ])
          if (woke === "quit") {
            yield* Queue.end(queue)
            return
          }
          if (woke === "ping") {
            nextPing = Date.now() + m.ping
            yield* send(": ping\n\n")
          }
        }
      })
    )
    return HttpServerResponse.stream(stream, {
      status: 200,
      headers: { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
      contentType: "text/event-stream; charset=utf-8"
    })
  }
}

/** The envelope's error, as json.Unmarshal into struct{ Error map[string]any } reads it. */
const envelopeError = (body: Uint8Array): RunError | undefined => {
  let v: unknown
  try {
    v = JSON.parse(utf8Text(body))
  } catch {
    return undefined
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  let found: unknown
  for (const [k, x] of Object.entries(v)) if (k.toLowerCase() === "error") found = x
  if (typeof found !== "object" || found === null || Array.isArray(found)) return undefined
  return found as RunError // an object, checked above
}

/** eventCursor: where a stream resumes: Last-Event-ID, or else ?after=. No cursor is the start. undefined: not a cursor. */
export const eventCursor = (req: HttpServerRequest.HttpServerRequest): number | undefined => {
  let raw = req.headers["last-event-id"] ?? ""
  if (raw === "") {
    const q = req.url.indexOf("?")
    raw = q < 0 ? "" : (new URLSearchParams(req.url.slice(q + 1)).get("after") ?? "")
  }
  if (raw === "") return 0
  // strconv.Atoi: an optional sign, then decimal digits, within 64 bits.
  if (!/^[+-]?\d+$/.test(raw)) return undefined
  const n = BigInt(raw)
  return n >= 0n && n <= 0x7fffffffffffffffn ? Number(n) : undefined
}

/**
 * readRunBody: reads the /v1 body. Chat runs always stream upstream so that partial output exists at
 * every moment (DESIGN §21.1); media bodies (JSON or multipart) pass through as they are, for the /v1
 * route to check.
 */
const readRunBody = (
  target: string
): Effect.Effect<Uint8Array | ApiError.ApiError, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    if (target !== CHAT_TARGET) {
      const req = yield* HttpServerRequest.HttpServerRequest
      if (Number(req.headers["content-length"] ?? "NaN") > MAX_BODY) return ApiError.payloadTooLarge()
      const b = yield* readBounded(MAX_BODY).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (b === undefined) return ApiError.badRequest("The request body could not be read.")
      if (b.length > MAX_BODY) return ApiError.payloadTooLarge()
      return b
    }
    // httpx.ReadJSON's reading: 413 past its limit (declared or read), 499 for a client that went away.
    const req = yield* HttpServerRequest.HttpServerRequest
    if (Number(req.headers["content-length"] ?? "NaN") > MAX_REQUEST_BYTES) return ApiError.payloadTooLarge()
    const b = yield* readBounded(MAX_REQUEST_BYTES).pipe(
      Effect.catch((e) => Effect.succeed(e.aborted ? ApiError.clientClosed() : ApiError.invalidJson()))
    )
    if (b instanceof ApiError.ApiError) return b
    if (b.length > MAX_REQUEST_BYTES) return ApiError.payloadTooLarge()
    const text = streamingChatBody(utf8Text(b))
    return typeof text === "string" ? encoder.encode(text) : text
  })

/** make: a Manager with the checkpoints of a previous gateway read back; closing the scope shuts it down. */
export const make = (options: Options): Effect.Effect<Manager, never, Scope.Scope> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    const m = new Manager(options, context)
    // Closed last, after shutdown: what is still waiting is written then.
    yield* Effect.addFinalizer(() => m.store.close)
    m.sweepStart()
    yield* Effect.forkScoped(m.janitor())
    yield* Effect.addFinalizer(() => m.shutdown(CLOSE_RUNS_WAIT))
    return m
  })

/** The gateway's run manager. */
export class Runs extends Context.Service<Runs, Manager>()("localbase/gateway/runs/Runs") {
  static readonly layer = (options: Options): Layer.Layer<Runs> => Layer.effect(Runs, make(options))
}
