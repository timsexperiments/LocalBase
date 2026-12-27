// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A run's life: created, queued, admitted, ended, and interrupted when the gateway stops. */
import { Deferred, Effect, Exit, Tracer } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { RunSpan } from "../../otlp/trace.ts"
import { AUDIO_TRUNCATED_HEADER, NOTE_AUDIO_TRUNCATED } from "../httpx/audio.ts"
import * as ApiError from "../httpx/errors.ts"
import type { RunHooks } from "../httpx/hooks.ts"
import { RunAnswer } from "./answer.ts"
import type { Checkpoints } from "./checkpoints.ts"
import { type InnerHandler, innerRequest, innerRequestId, serveInner } from "./innerRequest.ts"
import { requestModel } from "./model.ts"
import type { RunPolicy } from "./policy.ts"
import { bodyReservation, readRunBody } from "./requestBody.ts"
import type { RetainedRuns } from "./retention.ts"
import { newRunID, Run } from "./run.ts"
import {
  ACTIVE_PER_OWNER,
  CHAT_TARGET,
  labelOf,
  noResultError,
  RUN_CANCELLED,
  RUN_COMPLETED,
  RUN_FAILED,
  RUN_IN_PROGRESS,
  RUN_INTERRUPTED,
  RUN_QUEUED
} from "./runs.ts"
import { logRun, type RunLogEvent } from "./telemetry.ts"

/** What a run's life is made of. */
export interface LifecycleOptions {
  /** The gateway, which serves a run's inner request. */
  readonly handler: InnerHandler
  readonly owner: Effect.Effect<string, never, HttpServerRequest.HttpServerRequest>
  /** Whether the caller holds the permission of the /v1 route a run wraps. */
  readonly permitted: (target: string) => Effect.Effect<boolean>
  readonly policy: RunPolicy
  readonly retained: RetainedRuns
  readonly checkpoints: Checkpoints
}

const refusal = ApiError.toResponse

/** The refusal over ACTIVE_PER_OWNER or RUN_ACTIVE_TOTAL. */
const tooManyRuns = () =>
  new ApiError.ApiError({
    status: 429,
    type: "rate_limit_error",
    code: "too_many_runs",
    message: `Too many generations are running (at most ${ACTIVE_PER_OWNER} per account). Wait for one to finish or stop one.`,
    headers: { "retry-after": "5" }
  })

const stoppedBeforeQueued = (reason: string): ApiError.ApiError =>
  reason === "gateway_restart"
    ? ApiError.serviceUnavailable("Gateway")
    : new ApiError.ApiError({
        status: 409,
        type: "invalid_request_error",
        code: "run_stopped",
        message: "This run was stopped before it started."
      })

const END_EVENTS: Readonly<Record<string, RunLogEvent>> = {
  [RUN_COMPLETED]: "run.completed",
  [RUN_FAILED]: "run.failed",
  [RUN_CANCELLED]: "run.cancelled",
  [RUN_INTERRUPTED]: "run.interrupted"
}

const nowNanos = (): bigint => BigInt(Date.now()) * 1_000_000n

const makeRunSpan = (r: Run): Effect.Effect<Tracer.Span> =>
  Effect.makeSpan("localbase.run", {
    kind: "internal",
    attributes: { "localbase.run.id": r.id, "localbase.run.target": r.target }
  })

const endRunSpan = (span: Tracer.Span, r: Run): void => {
  if (r.terminal()) span.attribute("localbase.run.status", r.status)
  if (r.status === RUN_FAILED && span instanceof RunSpan) span.setError(r.source || RUN_FAILED)
  span.end(nowNanos(), Exit.void)
}

export const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void)
    const on = () => resume(Effect.void)
    signal.addEventListener("abort", on, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", on))
  })

const accepted = (r: Run, view: Record<string, unknown>): HttpServerResponse.HttpServerResponse =>
  ApiError.json(202, view, { location: "/_localbase/runs/" + r.id, "cache-control": "no-store" })

/** How a run just made visible is stopped and waited for. */
interface Published {
  /** Aborts when the run is stopped. */
  readonly signal: AbortSignal
  /** Done when its inner request has ended. */
  readonly ended: Deferred.Deferred<void>
}

export class RunLifecycle {
  private closing = false
  /** Done once the gateway has stopped its runs. */
  readonly quit: Deferred.Deferred<void> = Deferred.makeUnsafe<void>()
  /** The runs whose inner request has not ended. */
  private readonly going = new Set<Deferred.Deferred<void>>()
  /** If set, runs once a new run is visible to shutdown (tests). */
  afterPublish: (() => Effect.Effect<void>) | undefined = undefined

  constructor(private readonly o: LifecycleOptions) {}

  /**
   * Starts a run of target for owner with the request's body. A request the /v1 handler refuses before
   * queueing (validation, scope, unknown model) is answered here as /v1 would, and no run exists.
   */
  readonly create = Effect.fnUntraced({ self: this }, function* (this: RunLifecycle, target: string) {
    const { policy, retained } = this.o
    const label = labelOf(target)
    if (label === undefined) return refusal(ApiError.routeDisabled())
    const req = yield* HttpServerRequest.HttpServerRequest
    // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
    if (req.method !== "POST") return refusal(ApiError.methodNotAllowed("POST"))
    if (!(yield* this.o.permitted(target))) return refusal(yield* ApiError.forbiddenHere)
    const owner = yield* this.o.owner
    const size = bodyReservation(target, req.headers)
    if (size instanceof ApiError.ApiError) return refusal(size)
    const newRun = () => new Run({ id: newRunID(), owner, target, label, status: RUN_QUEUED, createdAt: policy.now() })
    if (retained.overActive(owner)) return refusal(tooManyRuns())
    if (!retained.fits(size)) return yield* this.rejectForMemory(newRun())
    const body = yield* retained.reserving(owner, size, readRunBody(target))
    if (body instanceof ApiError.ApiError) return refusal(body)
    const r = newRun()
    r.model = requestModel(req.headers["content-type"] ?? "", body)
    if (this.closing) return refusal(ApiError.serviceUnavailable("Gateway"))
    // Others may have started since the reservation ended.
    if (retained.overActive(owner)) return refusal(tooManyRuns())
    if (!retained.fits(body.length)) return yield* this.rejectForMemory(r)
    return yield* this.start(r, this.publish(r, body.length), req, body)
  })

  /** A body that doesn't fit gives a run that has already ended, as a run stopped by that limit ends. */
  private rejectForMemory(r: Run): Effect.Effect<HttpServerResponse.HttpServerResponse> {
    const { checkpoints, policy, retained } = this.o
    return Effect.suspend(() => {
      r.error = retained.memoryFullError()
      r.end(RUN_FAILED, "memory_limit", r.createdAt, policy.retention)
      Deferred.doneUnsafe(r.done, Exit.void)
      retained.runs.set(r.id, r)
      checkpoints.save(r)
      const response = accepted(r, r.view(true))
      return retained.trim(r.owner).pipe(Effect.andThen(logRun(r, "run.failed")), Effect.as(response))
    })
  }

  private hooks(r: Run, span: Tracer.Span, onQueued: Effect.Effect<void>): RunHooks {
    const { checkpoints, policy } = this.o
    return {
      queued: innerRequestId(span).pipe(
        Effect.flatMap((requestId) => {
          r.queuedSeen = true
          r.requestId = requestId
          r.setStatus(RUN_QUEUED, "")
          checkpoints.save(r)
          return logRun(r, "run.started")
        }),
        Effect.andThen(onQueued)
      ),
      admitted: Effect.sync(() => {
        r.startedAt = policy.now()
        r.setStatus(RUN_IN_PROGRESS, "")
        checkpoints.save(r)
      }),
      finished: (source) =>
        Effect.sync(() => {
          r.source = source
        })
    }
  }

  /**
   * Makes the run visible, with everything shutdown needs. Call it in the same step as the check of
   * closing: shutdown either refused this run or finds it here, stops it and waits for it.
   */
  private publish(r: Run, bodyLength: number): Published {
    const abort = new AbortController()
    const ended = Deferred.makeUnsafe<void>()
    r.cancel = () => abort.abort()
    this.o.retained.holdBody(r, bodyLength)
    this.o.retained.runs.set(r.id, r)
    this.going.add(ended)
    return { signal: abort.signal, ended }
  }

  /** Runs the inner request on a fiber of its own and answers once the run is queued, or has been refused. */
  private start(r: Run, published: Published, req: HttpServerRequest.HttpServerRequest, body: Uint8Array) {
    const self = this
    return Effect.gen(function* () {
      const answer = new RunAnswer(self.o, r)
      const answerable = Deferred.makeUnsafe<void>()
      yield* self.launch(r, published, answer, answerable, req, body).pipe(Effect.uninterruptible)
      yield* Deferred.await(answerable)
      return r.queuedSeen ? accepted(r, r.view(true)) : self.refused(r, answer)
    })
  }

  /** Forks the inner request. Its span, localbase.run, is a child of the creating request's. */
  private launch(
    r: Run,
    { signal, ended }: Published,
    answer: RunAnswer,
    answerable: Deferred.Deferred<void>,
    req: HttpServerRequest.HttpServerRequest,
    body: Uint8Array
  ): Effect.Effect<void> {
    const self = this
    const { handler, policy, retained } = this.o
    return Effect.gen(function* () {
      yield* retained.trim(r.owner)
      if (self.afterPublish !== undefined) yield* self.afterPublish()
      const span = yield* makeRunSpan(r)
      const queued = Deferred.makeUnsafe<void>()
      const hooks = self.hooks(
        r,
        span,
        Effect.sync(() => {
          Deferred.doneUnsafe(queued, Exit.void)
          Deferred.doneUnsafe(answerable, Exit.void)
        })
      )
      const inner = yield* innerRequest(req, r.target, body, signal)
      const timer = setTimeout(() => r.stop(RUN_INTERRUPTED, "max_duration"), policy.maxDuration)
      const finish = self.settle(r, answer).pipe(
        Effect.andThen(
          Effect.sync(() => {
            endRunSpan(span, r)
            self.going.delete(ended)
            Deferred.doneUnsafe(answerable, Exit.void)
            Deferred.doneUnsafe(ended, Exit.void)
          })
        )
      )
      // A stop interrupts the inner request once it has reached the queue; before that the handler
      // answers as it would, and that answer is the run's.
      const stopped = aborted(signal).pipe(Effect.andThen(Deferred.await(queued)))
      yield* Effect.raceFirst(serveInner(handler, inner, answer, hooks), stopped).pipe(
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => clearTimeout(timer)),
            finish
          )
        ),
        Effect.withParentSpan(span),
        Effect.forkDetach
      )
    })
  }

  /** Refused before the queue: answer as /v1 answered and forget the run. */
  private refused(r: Run, answer: RunAnswer): HttpServerResponse.HttpServerResponse {
    this.o.retained.forget(r)
    if (r.stopStatus !== "") return refusal(stoppedBeforeQueued(r.stopReason))
    if (answer.status < 400) return refusal(ApiError.upstreamFailure("The run ended before it was queued."))
    const headers: Record<string, string> = {}
    answer.headers.forEach((v, k) => {
      if (k !== "x-localbase-request-id" && k !== "content-type" && k !== "content-length") headers[k] = v
    })
    return HttpServerResponse.uint8Array(answer.body(), {
      status: answer.status,
      headers,
      contentType: "application/json; charset=utf-8"
    })
  }

  /** Settles a run once its inner request has returned. */
  settle(r: Run, answer: RunAnswer): Effect.Effect<void> {
    const { checkpoints, policy, retained } = this.o
    return Effect.suspend(() => {
      retained.giveBackBody(r)
      if (!r.queuedSeen) {
        Deferred.doneUnsafe(r.done, Exit.void) // create forgets it; a DELETE may be waiting for it
        return Effect.void
      }
      const { reason, status } = this.outcome(r, answer)
      // The error was taken from an unkept body, if anything was.
      if (r.result === undefined) retained.giveBack(r, answer.bodyLength)
      r.end(status, reason, policy.now(), policy.retention)
      checkpoints.save(r)
      Deferred.doneUnsafe(r.done, Exit.void)
      const log = logRun(r, END_EVENTS[status] ?? "run.failed")
      if (r.dismissed) retained.forget(r)
      return log
    })
  }

  /** How the run ended, with its error or its result kept on it. */
  private outcome(r: Run, answer: RunAnswer): { readonly status: string; readonly reason: string } {
    if (r.stopStatus !== "") {
      if (r.stopReason === "memory_limit") r.error = this.o.retained.memoryFullError()
      return { status: r.stopStatus, reason: r.stopReason }
    }
    if (r.source === "memory_emergency") return { status: RUN_INTERRUPTED, reason: "memory_pressure" }
    if (r.error !== undefined) return { status: RUN_FAILED, reason: "" }
    if (r.target !== CHAT_TARGET && answer.status >= 200 && answer.status < 300) {
      r.result = answer.body()
      r.resultType = answer.headers.get("content-type") ?? ""
      if (answer.headers.get(AUDIO_TRUNCATED_HEADER) === "true") r.notes.push(NOTE_AUDIO_TRUNCATED)
      return { status: RUN_COMPLETED, reason: "" }
    }
    if (answer.status >= 400 || !answer.sse) {
      r.error = answer.envelopeError() ?? noResultError()
      return { status: RUN_FAILED, reason: "" }
    }
    return { status: RUN_COMPLETED, reason: "" }
  }

  /**
   * Interrupts active runs (gateway_restart) and ends every event stream, before the HTTP
   * server drains and the runtimes stop. wait is in ms.
   */
  shutdown(wait: number): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.closing) return Effect.void
      this.closing = true
      for (const r of [...this.o.retained.runs.values()]) r.stop(RUN_INTERRUPTED, "gateway_restart")
      // The runs' last checkpoints are part of their ending.
      const ended = Effect.forEach([...this.going], (d) => Deferred.await(d), { discard: true }).pipe(
        Effect.andThen(this.o.checkpoints.flush)
      )
      return Effect.raceFirst(ended, Effect.sleep(wait)).pipe(
        Effect.andThen(Deferred.succeed(this.quit, undefined)),
        Effect.asVoid
      )
    })
  }
}
