// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the /v1 inference routes need from the gateway, and the request-scoped request id. */
import { Context, Effect, Exit, Scope, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { Catalog } from "../../catalog/catalog.ts"
import type { Spec } from "../../catalog/spec.ts"
import type { Library } from "../../library/library.ts"
import type { Machine } from "../../memory/machine.ts"
import type { Endpoint } from "../../runtime/access.ts"
import { capabilitiesFor, has, type Resolved } from "../../runtime/capabilities.ts"
import type { NotInstalledError, RuntimeFailure } from "../../runtime/errors.ts"
import { type Fit, modelFit } from "../../runtime/fit.ts"
import type { LLMPlan } from "../../runtime/plan.ts"
import type { Target } from "../../runtime/target.ts"
import type { Config } from "../../store/config.ts"
import type { ReadError } from "../../store/errors.ts"
import type { Store } from "../../store/handle.ts"
import type { Manager as VideoManager } from "../../video/jobs.ts"
import type { VoiceStore } from "../../voices/voices.ts"
import type { Principal } from "../../auth/auth.ts"

/** The request's `X-Localbase-Request-Id`. */
export const CurrentRequestId: Context.Reference<string> = Context.Reference<string>(
  "localbase/gateway/infer/RequestId",
  { defaultValue: () => "" }
)

/** What every admitted request holds of its backend. */
export interface BackendLease extends Endpoint {
  readonly modelId: string
  /** Reports that a call to the backend broke off, so that the next request doesn't get one that is ending. */
  broken(): void
}

/** An admitted LLM request. */
export interface LLMLease extends BackendLease {
  readonly spec: Spec | undefined
  readonly plan: { readonly ctxSize: number; readonly parallel: { readonly slots: number } }
  readonly waitedMs: number
  readonly active: number
  readonly slots: number
  readonly waiting: number
  release(): void
  interrupted(): boolean
}

/** The LLM runtime as the routes use it. */
export interface LLMRuntime {
  config(): Config
  running(): { readonly modelId: string; readonly plan: LLMPlan | undefined }
  plan(modelId: string): Effect.Effect<LLMPlan, RuntimeFailure>
  resolve(model: string): Effect.Effect<unknown, RuntimeFailure>
  acquire(modelId: string): Effect.Effect<LLMLease, RuntimeFailure>
  /** Notes that a running model called a tool it was offered. */
  usedTools(modelId: string): Effect.Effect<void>
}

/** A media request's exclusive use of its backend. */
export interface ServiceLease extends BackendLease {
  readonly target: Target
  /** A transcription backend that passes over audio without speech. */
  readonly detectsVoice: boolean
  readonly waitedMs: number
  release(): void
  interrupted(): boolean
  /** Stops the backend under a video job; the lease stays held. */
  kill(): Effect.Effect<void>
}

/** A media runtime as the routes use it. */
export interface ServiceRuntime {
  config(): Config
  resolve(model: string): Effect.Effect<string, RuntimeFailure>
  acquire(modelId: string): Effect.Effect<ServiceLease, RuntimeFailure>
  pictureFamily(modelId: string): Effect.Effect<Pick<Spec, "family"> | undefined>
  installConsent(modelId: string): Effect.Effect<void, NotInstalledError>
}

/** The LLM always, the media runtimes when configured. */
export interface Runtimes {
  readonly llm: LLMRuntime
  readonly stt?: ServiceRuntime | undefined
  readonly tts?: ServiceRuntime | undefined
  readonly image?: ServiceRuntime | undefined
  readonly video?: ServiceRuntime | undefined
}

/** What Handler needs from the gateway. The limits are test seams: undefined is the default. */
export interface Options {
  readonly store?: Store | undefined
  readonly modelsDir: (kind: string) => string
  readonly catalog: Catalog
  readonly machine: Effect.Effect<Machine>
  readonly runtimes: Runtimes
  /** Whether traces are exported. */
  readonly otel: boolean
  readonly noAuth: boolean
  readonly library?: Library | undefined
  readonly voices?: VoiceStore | undefined
  /** How long a busy speech backend is waited out before it is stopped; undefined is 10 s. */
  readonly speechBusyForMs?: number | undefined
  /** The relay's limits; undefined is 64 MiB and 5 minutes. */
  readonly relayBodyLimit?: number | undefined
  readonly streamIdleLimitMs?: number | undefined
  readonly videoJobs?: VideoManager | undefined
  /** Counts a video job when it ends. */
  readonly recordVideoJob?:
    ((p: Principal | undefined, model: string, status: number, durationMs: number) => Effect.Effect<void>) | undefined
  /** An imported model's LLM task ("" when id isn't an imported LLM). A failure means the library couldn't be read. */
  readonly importedTask: (id: string) => Effect.Effect<string, unknown>
  /** Answers what a listing couldn't read: the headers to set (and logs). */
  readonly reportReads: (problems: ReadonlyArray<ReadError>) => Effect.Effect<Record<string, string>>
}

export const RELAY_BODY_LIMIT = 64 << 20

/** The /v1 inference routes for one gateway. */
export class Handler {
  constructor(readonly opts: Options) {}

  bodyLimit(): number {
    const n = this.opts.relayBodyLimit
    return n !== undefined && n > 0 ? n : RELAY_BODY_LIMIT
  }

  idleLimitMs(): number {
    const d = this.opts.streamIdleLimitMs
    return d !== undefined && d > 0 ? d : 5 * 60_000
  }

  /** A model's effective capabilities (declared, detected from its files, reported by its runtime). */
  capabilities(spec: Spec): Effect.Effect<Resolved> {
    return capabilitiesFor(this.opts.store, this.opts.catalog, spec, this.opts.modelsDir(spec.kind))
  }

  /** An imported model's, by id. A failure means the library couldn't be read. */
  importedCapabilities(id: string): Effect.Effect<Resolved | undefined, unknown> {
    const { library } = this.opts
    if (library === undefined) return Effect.succeed(undefined)
    return Effect.flatMap(library.importedById(id), (e) =>
      e === undefined ? Effect.succeed(undefined) : library.capabilities(e)
    )
  }

  hasCapability(spec: Spec, id: string): Effect.Effect<boolean> {
    return Effect.map(this.capabilities(spec), (r) => has(r, id))
  }

  /** A model's memory figure on this machine. */
  fit(spec: Spec): Effect.Effect<Fit, ReadError> {
    return Effect.flatMap(this.opts.machine, (machine) =>
      modelFit(this.opts.store, this.opts.catalog, spec, this.opts.modelsDir(spec.kind), machine)
    )
  }
}

/** A response whose body is still to be streamed; the request's scope closes when it ends. */
export class Streamed {
  constructor(
    readonly stream: Stream.Stream<Uint8Array>,
    readonly status: number,
    readonly headers: Readonly<Record<string, string>>
  ) {}
}

export type Reply = HttpServerResponse.HttpServerResponse | Streamed

/**
 * Runs body with a scope that holds the request's resources (a lease, the backend call, the
 * inference's end): closed once the answer is built, or, for a streamed answer, when its stream
 * ends. A request the client leaves is interrupted, and the scope closes with it. The request's own
 * scope closes it too, for a stream that was never read.
 */
export const leased = <E, R>(
  body: (scope: Scope.Closeable) => Effect.Effect<Reply, E, R>
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const exit = yield* Effect.exit(restore(body(scope)))
      if (Exit.isSuccess(exit) && exit.value instanceof Streamed) {
        const s = exit.value
        return HttpServerResponse.stream(s.stream.pipe(Stream.onExit((e) => Scope.close(scope, e))), {
          status: s.status,
          headers: s.headers
        })
      }
      yield* Scope.close(scope, exit)
      if (Exit.isSuccess(exit)) return exit.value as HttpServerResponse.HttpServerResponse // not Streamed, checked above
      return yield* Effect.failCause(exit.cause)
    })
  )

/** The client went away: Bun aborts the web request's signal when the connection closes. */
export const clientGone: Effect.Effect<boolean, never, HttpServerRequest.HttpServerRequest> = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (r) => r.source instanceof Request && r.source.signal.aborted
)
