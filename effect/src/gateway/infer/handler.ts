// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the /v1 inference routes need from the gateway (internal/gateway/infer/relay.go Handler and
 * Options), the runtimes as the routes see them, and the request-scoped request id.
 */
import { Context, Effect, Exit, Scope, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { Catalog } from "../../catalog/catalog.ts"
import type { Spec } from "../../catalog/spec.ts"
import type { Library } from "../../library/library.ts"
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
import type * as ApiError from "../httpx/errors.ts"

/** The request's `X-Localbase-Request-Id` (Go reads it back from the response headers). */
export const CurrentRequestId: Context.Reference<string> = Context.Reference<string>(
  "localbase/gateway/infer/RequestId",
  { defaultValue: () => "" }
)

/** An admitted LLM request (runtime.Lease). */
export interface LLMLease {
  readonly modelId: string
  readonly spec: Spec | undefined
  readonly plan: { readonly ctxSize: number; readonly parallel: { readonly slots: number } }
  readonly baseUrl: string
  readonly waitedMs: number
  readonly active: number
  readonly slots: number
  readonly waiting: number
  release(): void
  interrupted(): boolean
}

/** The LLM runtime as the routes use it (runtime.LLM). */
export interface LLMRuntime {
  config(): Config
  running(): { readonly modelId: string; readonly plan: LLMPlan | undefined }
  plan(modelId: string): Effect.Effect<LLMPlan, RuntimeFailure>
  resolve(model: string): Effect.Effect<unknown, RuntimeFailure>
  acquire(modelId: string): Effect.Effect<LLMLease, RuntimeFailure>
}

/** A media request's exclusive use of its backend (runtime.ServiceLease). */
export interface ServiceLease {
  readonly modelId: string
  readonly baseUrl: string
  readonly target: Target
  readonly waitedMs: number
  release(): void
  interrupted(): boolean
  /** Stops the backend under a video job; the lease stays held. */
  kill(): Effect.Effect<void>
}

/** A media runtime as the routes use it (runtime.Service). */
export interface ServiceRuntime {
  config(): Config
  resolve(model: string): Effect.Effect<string, RuntimeFailure>
  acquire(modelId: string): Effect.Effect<ServiceLease, RuntimeFailure>
  installConsent(modelId: string): Effect.Effect<void, NotInstalledError>
}

/** runtime.Set: the LLM always, the media runtimes when configured. */
export interface Runtimes {
  readonly llm: LLMRuntime
  readonly stt?: ServiceRuntime | undefined
  readonly tts?: ServiceRuntime | undefined
  readonly image?: ServiceRuntime | undefined
  readonly video?: ServiceRuntime | undefined
}

/** Options: what Handler needs from the gateway. The limits are test seams: undefined is the default. */
export interface Options {
  readonly store?: Store | undefined
  /** Root.ModelsDir(kind). */
  readonly modelsDir: (kind: string) => string
  readonly catalog: Catalog
  readonly memoryGB: number
  readonly runtimes: Runtimes
  /** Whether traces are exported (Go's Otel.Enabled()). */
  readonly otel: boolean
  readonly noAuth: boolean
  readonly library?: Library | undefined
  readonly voices?: VoiceStore | undefined
  /** How long a busy tts-server is waited out; undefined is 120 s. */
  readonly speechBusyForMs?: number | undefined
  /** The relay's limits; undefined is 64 MiB and 5 minutes. */
  readonly relayBodyLimit?: number | undefined
  readonly streamIdleLimitMs?: number | undefined
  readonly videoJobs?: VideoManager | undefined
  /** Counts a video job when it ends (DESIGN §32.2). */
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

  /** relayBodyLimit, unless Options.relayBodyLimit says otherwise. */
  bodyLimit(): number {
    const n = this.opts.relayBodyLimit
    return n !== undefined && n > 0 ? n : RELAY_BODY_LIMIT
  }

  /** streamIdleLimit, unless Options.streamIdleLimitMs says otherwise. */
  idleLimitMs(): number {
    const d = this.opts.streamIdleLimitMs
    return d !== undefined && d > 0 ? d : 5 * 60_000
  }

  /** A model's effective capabilities (declared, detected from its files, reported by its runtime). */
  capabilities(spec: Spec): Effect.Effect<Resolved> {
    return capabilitiesFor(this.opts.store, this.opts.catalog, spec, this.opts.modelsDir(spec.kind))
  }

  hasCapability(spec: Spec, id: string): Effect.Effect<boolean> {
    return Effect.map(this.capabilities(spec), (r) => has(r, id))
  }

  /** A model's memory figure on this machine. */
  fit(spec: Spec): Effect.Effect<Fit, ReadError> {
    return modelFit(this.opts.store, this.opts.catalog, spec, this.opts.modelsDir(spec.kind), this.opts.memoryGB)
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

/** A handler's answer, its errors answered. */
export type Handled<R> = Effect.Effect<HttpServerResponse.HttpServerResponse, ApiError.ApiError, R>
