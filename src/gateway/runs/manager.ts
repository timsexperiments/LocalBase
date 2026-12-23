// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Detached runs: a UI inference request that runs on the server whatever the browser's connection
 * does. A run dispatches its body to the real /v1 handler on a fiber of its own, so validation,
 * scopes, admission and the queue are the API's own. Pages follow it over SSE, resume with
 * Last-Event-ID, and only an explicit Stop cancels it.
 *
 * This module serves the routes under /_localbase/runs. lifecycle.ts starts and ends a run, answer.ts
 * reads what it is answered, eventStream.ts sends it to pages, retention.ts keeps and drops runs, and
 * checkpoints.ts stores them for a restart.
 */
import { Deferred, Effect, Scope } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { pathOf } from "../browser/paths.ts"
import * as ApiError from "../httpx/errors.ts"
import { Checkpoints } from "./checkpoints.ts"
import { eventCursor, eventStream } from "./eventStream.ts"
import type { InnerHandler } from "./innerRequest.ts"
import { aborted, RunLifecycle } from "./lifecycle.ts"
import { type PolicyOptions, type RunPolicy, runPolicy } from "./policy.ts"
import { RetainedRuns } from "./retention.ts"
import type { Run } from "./run.ts"
import { RUN_CANCELLED } from "./runs.ts"

/** What the run manager needs from the gateway around it. */
export interface Options extends PolicyOptions {
  /** The gateway, which serves a run's inner request. */
  readonly handler: InnerHandler
  /** Whose runs a request may see. */
  readonly owner: Effect.Effect<string, never, HttpServerRequest.HttpServerRequest>
  /** Whether the caller holds the permission of the /v1 route a run wraps. */
  readonly permitted: (target: string) => Effect.Effect<boolean>
  /** "" or absent keeps runs in memory only. */
  readonly dir?: string | undefined
}

/** How long closing the manager gives a run that is still going to end (ms). */
export const CLOSE_RUNS_WAIT = 1000

const EXPIRY_SWEEP_EVERY = 60_000

type Answer = Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest>

/** The request's client went away: Bun aborts the web request's signal when its connection closes. */
const clientGone = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<void> =>
  request.source instanceof Request ? aborted(request.source.signal) : Effect.never

const refusal = ApiError.toResponse

const runNotFound = () =>
  new ApiError.ApiError({ status: 404, type: "invalid_request_error", code: "run_not_found", message: "No such run." })

export class Manager {
  readonly policy: RunPolicy
  readonly checkpoints: Checkpoints
  readonly retained: RetainedRuns
  readonly lifecycle: RunLifecycle

  constructor(private readonly options: Options) {
    const policy = runPolicy(options)
    this.policy = policy
    this.checkpoints = new Checkpoints(options.dir ?? "", () => policy.now())
    this.retained = new RetainedRuns(policy, this.checkpoints)
    this.lifecycle = new RunLifecycle({
      handler: options.handler,
      owner: options.owner,
      permitted: options.permitted,
      policy,
      retained: this.retained,
      checkpoints: this.checkpoints
    })
  }

  /** How many runs have not finished, whoever owns them. */
  activeCount(): number {
    return this.retained.activeCount()
  }

  /** See {@link RunLifecycle.shutdown}. */
  shutdown(wait: number): Effect.Effect<void> {
    return this.lifecycle.shutdown(wait)
  }

  /** The caller's run, or undefined: someone else's run is as unknown as a missing one. */
  private lookup(id: string): Effect.Effect<Run | undefined, never, HttpServerRequest.HttpServerRequest> {
    const r = this.retained.runs.get(id)
    if (r === undefined) return Effect.succeed(undefined)
    return Effect.map(this.options.owner, (owner) => (r.owner === owner ? r : undefined))
  }

  /** GET /_localbase/runs: the caller's runs for the "Generating…" indicator, newest first. */
  get list(): Answer {
    const self = this
    return Effect.gen(function* () {
      yield* self.retained.sweepExpired
      const mine = self.retained.ownedBy(yield* self.options.owner).sort((a, b) => b.createdAt - a.createdAt)
      const data = mine.map((r) => r.listItem())
      return ApiError.json(200, { object: "list", data }, { "cache-control": "no-store" })
    })
  }

  /**
   * Serves /_localbase/runs/{rest...}: v1/<route> creates; {id}, {id}/events, {id}/cancel and
   * {id}/result act on one run. The methods are checked here, not by the route table's gate, because
   * they depend on the path below the route.
   */
  get route(): Answer {
    const self = this
    return Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const path = pathOf(req.url)
      const prefix = "/_localbase/runs/"
      const rest = path.startsWith(prefix) ? path.slice(prefix.length) : ""
      if (rest.startsWith("v1/")) return yield* self.lifecycle.create("/v1/" + rest.slice(3))
      yield* self.retained.sweepExpired
      const slash = rest.indexOf("/")
      const id = slash < 0 ? rest : rest.slice(0, slash)
      const action = slash < 0 ? "" : rest.slice(slash + 1)
      const r = yield* self.lookup(id)
      if (r === undefined) return refusal(runNotFound())
      switch (action) {
        case "":
          if (req.method === "GET") return ApiError.json(200, r.view(true), { "cache-control": "no-store" })
          if (req.method === "DELETE") return yield* self.remove(req, r)
          return refusal(ApiError.methodNotAllowed("GET, DELETE"))
        case "cancel":
          return req.method === "POST" ? yield* self.cancel(r) : refusal(ApiError.methodNotAllowed("POST"))
        case "result":
          return req.method === "GET" ? result(r) : refusal(ApiError.methodNotAllowed("GET"))
        case "events":
          return req.method === "GET" ? self.events(req, r) : refusal(ApiError.methodNotAllowed("GET"))
        default:
          return refusal(runNotFound())
      }
    })
  }

  private cancel(r: Run): Effect.Effect<HttpServerResponse.HttpServerResponse> {
    return Effect.suspend(() => {
      r.stop(RUN_CANCELLED, "stopped")
      return Effect.raceFirst(Deferred.await(r.done), Effect.sleep(this.policy.stopWait))
    }).pipe(Effect.map(() => ApiError.json(200, r.view(true))))
  }

  private remove(
    req: HttpServerRequest.HttpServerRequest,
    r: Run
  ): Effect.Effect<HttpServerResponse.HttpServerResponse> {
    const self = this
    return Effect.gen(function* () {
      r.stop(RUN_CANCELLED, "stopped")
      const outcome = yield* Effect.raceAll([
        Effect.as(Deferred.await(r.done), "done"),
        Effect.as(Effect.sleep(self.policy.stopWait), "waited"),
        Effect.as(clientGone(req), "gone")
      ])
      // The caller left: the run is stopped, and stays until it expires.
      if (outcome === "gone") return HttpServerResponse.empty({ status: 200 })
      yield* self.retained.dismiss(r)
      return ApiError.json(200, { id: r.id, object: "localbase.run.deleted", deleted: true })
    })
  }

  /** Everything after Last-Event-ID (or ?after=), then live, until the end event. */
  private events(req: HttpServerRequest.HttpServerRequest, r: Run): HttpServerResponse.HttpServerResponse {
    const after = eventCursor(req)
    if (after === undefined) {
      return refusal(
        new ApiError.ApiError({
          status: 400,
          type: "invalid_request_error",
          code: "invalid_event_cursor",
          message: "The event cursor must be a whole number, 0 or more."
        })
      )
    }
    return eventStream(r, { after, ping: this.policy.ping, quit: this.lifecycle.quit })
  }
}

/** A finished media run's body. */
const result = (r: Run): HttpServerResponse.HttpServerResponse =>
  r.result === undefined
    ? refusal(
        new ApiError.ApiError({
          status: 409,
          type: "invalid_request_error",
          code: "run_result_unavailable",
          message: "This run has no result to fetch: it has not completed, or it is not a media run."
        })
      )
    : HttpServerResponse.uint8Array(r.result, {
        status: 200,
        headers: { "cache-control": "no-store", "content-length": String(r.result.length) },
        contentType: r.resultType
      })

/** A Manager with the checkpoints of a previous gateway read back; closing the scope shuts it down. */
export const make = (options: Options): Effect.Effect<Manager, never, Scope.Scope> =>
  Effect.gen(function* () {
    const m = new Manager(options)
    // Closed last, after shutdown: what is still waiting is written then.
    yield* Effect.addFinalizer(() => m.checkpoints.close)
    yield* m.retained.restore
    yield* m.retained.sweepExpired.pipe(Effect.delay(EXPIRY_SWEEP_EVERY), Effect.forever, Effect.forkScoped)
    yield* Effect.addFinalizer(() => m.shutdown(CLOSE_RUNS_WAIT))
    return m
  })
