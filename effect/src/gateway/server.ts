// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LocalBase's HTTP surface (internal/gateway: server.go, routes.go, authn.go, call.go, imported.go,
 * readreports.go, runs_owner.go, usage_count.go, openapi.go): the OpenAI-compatible API, the admin
 * routes, the browser access layer and the mount point for the UI.
 *
 * Every request goes through the same stages, in Go's order: begin (its id, its Recorder, its body
 * guard), trace (the server span), then refuseEarly and dispatch, and finish (usage, the span's
 * attributes and the request log), whether it was answered, failed or abandoned. A route's handler
 * answers an `HttpServerResponse`; the stage that writes it does so through the request's
 * {@link Recorder}, onto the {@link Conn} the request arrived on: a client's connection, an
 * in-process call's buffer, or a detached run's stream.
 */
import { Cause, Context, Effect, Exit, Fiber, Metric, Option, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import * as Scope from "effect/Scope"
import OPENAPI_SOURCE from "../../../internal/gateway/openapi.json" with { type: "text" }
import {
  ANONYMOUS,
  authenticated,
  can,
  isBrowser,
  ownerId,
  PERMISSIONS,
  type Principal,
  type Resolver
} from "../auth/auth.ts"
import type { Browser } from "../auth/browser.ts"
import { LOCAL_OWNER_ID, localRequest } from "../auth/local.ts"
import { lookupFailed, markLookupFailed, withLookupState } from "../auth/lookup.ts"
import { type AuthRequest, header } from "../auth/web.ts"
import type { Catalog } from "../catalog/catalog.ts"
import type { Library } from "../library/library.ts"
import type { Controller } from "../memory/controller.ts"
import { sizeText } from "../memory/gib.ts"
import { importTask } from "../models/model.ts"
import { marshalSorted } from "../obs/json.ts"
import * as Metrics from "../obs/Metrics.ts"
import { Sampler } from "../obs/sampler.ts"
import type { LogOutage } from "../obs/sink.ts"
import { extract, RunSpan } from "../otlp/trace.ts"
import { Root } from "../root/root.ts"
import type { LLM } from "../runtime/llm.ts"
import type { Service } from "../runtime/service.ts"
import { type Config as StoreConfig, defaultLlmList, KINDS } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import type { Checker } from "../upgrade/check.ts"
import type { Recorder as UsageRecorder } from "../usage/usage.ts"
import { Version } from "../version/version.ts"
import type { Manager as VideoManager } from "../video/jobs.ts"
import type { VoiceStore } from "../voices/voices.ts"
import * as Keys from "./admin/keys/keys.ts"
import * as Models from "./admin/models/models.ts"
import * as Records from "./admin/records/records.ts"
import {
  type AuditHost,
  audited,
  auditedModelRoute,
  auditedRoute,
  ChangeLimiter,
  changeSummary,
  escapedPathOf,
  logAt,
  type Route
} from "./audit.ts"
import { Access, isUIAccessPath, pathOf } from "./browser/browser.ts"
import { localSessionsAPI, type LoginPages } from "./browser/local.ts"
import type { SocketAddress } from "./browser/request.ts"
import { bufferConn, pipeConn } from "./conn.ts"
import * as ApiError from "./httpx/errors.ts"
import { instanceTokenMatches } from "./httpx/instance.ts"
import { type BodyGuard, drainRefused, type Limits, withDefaults } from "./httpx/limits.ts"
import { BrowserPrincipal, CurrentPrincipal } from "./httpx/principal.ts"
import { type Conn, CurrentRecorder, Recorder, setAuth } from "./httpx/recorder.ts"
import { CurrentRequestId, Handler as InferHandler, type LLMRuntime } from "./infer/handler.ts"
import { transcription } from "./infer/audio.ts"
import { chat, embeddings, systemone } from "./infer/chat.ts"
import { imageEdit, imageGeneration } from "./infer/images.ts"
import { listModels, retrieveModel } from "./infer/models.ts"
import { reportReads } from "./infer/service.ts"
import { speech } from "./infer/speech.ts"
import { VIDEO_JOB_ID, videoCreate, videoJob } from "./infer/videos.ts"
import { type Match, Mux, pathUnescape, redirectAnswer } from "./mux.ts"
import { METRICS_PATTERN, metrics } from "./routes.ts"
import * as Runs from "./runs/manager.ts"
import { MAX_RESULT } from "./runs/runs.ts"
import {
  allowedUIRoute,
  type HandlerKey,
  modelRoutePermission,
  quietRoute,
  noAuthRefusal,
  type RouteSpec,
  routeLabel,
  routeSpecs,
  UI_POLL_PATH,
  usageRoutes
} from "./table.ts"

/** The origin of a request made inside the gateway (an in-process call, a run's inner request). */
export const INNER_ORIGIN = "http://localbase.internal"

/** What requests with no credential, and refused changes, may write to the log. */
export const ANONYMOUS_LOG_EVERY_MS = 60_000
export const ANONYMOUS_LOG_BURST = 20
export const REFUSED_AUDIT_EVERY_MS = 60_000
export const REFUSED_AUDIT_BURST = 20

/** How long close gives a run that is still going to end. */
export const CLOSE_RUNS_WAIT_MS = 1000

/** Everything a gateway is built from (Go's Config). */
export interface Config {
  readonly store: Store
  readonly catalog: Catalog
  /** API credentials (keys and LOCALBASE_API_KEY). */
  readonly resolver: Resolver
  readonly llm: LLM
  /** The media runtimes (undefined: the route is disabled). */
  readonly stt?: Service | undefined
  readonly tts?: Service | undefined
  readonly image?: Service | undefined
  readonly video?: Service | undefined
  readonly videoJobs?: VideoManager | undefined
  readonly noAuth: boolean
  readonly memoryGB: number
  readonly root?: Root | undefined
  readonly memory: Controller
  readonly browser?: Browser | undefined
  /** Joins the catalog, imports and backend selections (undefined in tests that need neither). */
  readonly library?: Library | undefined
  /** Stores custom voice profiles (undefined: the routes are disabled). */
  readonly voices?: VoiceStore | undefined
  /** Runs whenever readiness reports ready. */
  readonly onReady?: Effect.Effect<void> | undefined
  /** Whether traces are exported. */
  readonly otel?: boolean | undefined
  /** Bounds what a request can cost (unset values take the defaults). */
  readonly limits?: Partial<Limits> | undefined
  /** Hourly totals (undefined: not recorded, and the route is disabled). */
  readonly usage?: UsageRecorder | undefined
  /** The daily check for a newer version (undefined: the route is disabled). */
  readonly updates?: Checker | undefined
  /** Serves /app and / when set (the web UI's handle). */
  readonly ui?: ((r: AuthRequest, tls: boolean) => Effect.Effect<Response>) | undefined
  /** Renders local sign-in's pages; undefined in tests without a UI. */
  readonly loginPages?: LoginPages | undefined
  /** What a detached chat run, and all of them, may hold in memory (bytes); 0 is the default. */
  readonly runMemoryLimit?: number | undefined
  readonly runsMemoryLimit?: number | undefined
  /** How long a detached run may take (ms); 0 is the default. */
  readonly runMaxDurationMs?: number | undefined
  /** Applies what only this process has to a saved configuration before it is published. */
  readonly overrides?: ((c: StoreConfig) => void) | undefined
  /** Logs that can't rotate or be written, for doctor and status. */
  readonly logOutages?: (() => ReadonlyArray<LogOutage>) | undefined
  /** CPU/GPU placement of models (undefined: no API). */
  readonly placement?: Models.Placement | undefined
  /** Where runs keep their checkpoints ("" or undefined: in memory only; default <root>/runs). */
  readonly runsDir?: string | undefined
  // Test seams; each undefined or 0 is the default.
  readonly speechBusyForMs?: number | undefined
  readonly unloadWaitMs?: number | undefined
  readonly relayBodyLimit?: number | undefined
  readonly streamIdleLimitMs?: number | undefined
  readonly callBodyLimit?: number | undefined
  /** The machine's name (records tests). */
  readonly hostname?: (() => string) | undefined
}

/** What one request carries besides the HttpServerRequest. */
export interface Exchange {
  /** The peer, "ip:port" (Go's RemoteAddr). */
  readonly peer: string | undefined
  /** The listener it arrived on. */
  readonly local: SocketAddress | undefined
  readonly tls: boolean
  /** The route the request reached (Go's r.Pattern): forwarded requests copy theirs back. */
  pattern: string
  /** Sees each piece of the body a handler reads (the audit's copy). */
  readonly taps: Set<(chunk: Uint8Array) => void>
  /** Aborted when the client goes away. */
  readonly signal: AbortSignal | undefined
}

export const CurrentExchange: Context.Reference<Exchange | undefined> = Context.Reference<Exchange | undefined>(
  "localbase/gateway/Exchange",
  { defaultValue: () => undefined }
)

export const newExchange = (o: Partial<Omit<Exchange, "pattern" | "taps">> = {}): Exchange => ({
  peer: o.peer,
  local: o.local,
  tls: o.tls ?? false,
  pattern: "",
  taps: new Set(),
  signal: o.signal
})

/** An in-process API response. */
export interface CallResult {
  readonly status: number
  readonly headers: Headers
  readonly body: Uint8Array
}

/** A request id, as Go's newRequestID makes it: lbreq_ and a version 4 UUID. */
export const newRequestId = (): string => "lbreq_" + crypto.randomUUID()

/** The AuthRequest of a gateway request, with what the exchange knows of its connection. */
export const authRequestOf = (req: HttpServerRequest.HttpServerRequest, ex: Exchange | undefined): AuthRequest => {
  const source = req.source instanceof Request ? req.source : undefined
  return {
    method: req.method,
    url: req.url,
    host: req.headers["host"] ?? "",
    headers: source?.headers ?? new Headers(req.headers as Record<string, string>),
    remoteAddr: ex?.peer,
    localAddr: ex?.local,
    body: source?.body ?? undefined
  }
}

/** The address part of "ip:port". */
const hostOf = (hostport: string | undefined): string | undefined => {
  if (hostport === undefined) return undefined
  if (hostport.startsWith("[")) return hostport.slice(1, hostport.indexOf("]"))
  const i = hostport.lastIndexOf(":")
  return i < 0 ? hostport : hostport.slice(0, i)
}

/** A gateway request made from an AuthRequest (a forwarded request, an in-process call). */
export const requestOf = (r: AuthRequest, signal: AbortSignal | undefined): HttpServerRequest.HttpServerRequest => {
  const headers = new Headers()
  const h = r.headers
  if (h instanceof Headers) h.forEach((v, k) => headers.append(k, v))
  else for (const [k, v] of Object.entries(h)) if (v !== undefined) headers.append(k, v)
  if (!headers.has("host") && r.host !== "") headers.set("host", r.host)
  const bodied = r.method !== "GET" && r.method !== "HEAD" && r.body !== undefined
  const init: RequestInit & { duplex?: "half" } = { method: r.method, headers }
  if (bodied) {
    init.body = r.body
    init.duplex = "half"
  }
  if (signal !== undefined) init.signal = signal
  const peer = hostOf(r.remoteAddr)
  return HttpServerRequest.fromWeb(new Request(INNER_ORIGIN + r.url, init)).modify({
    url: r.url,
    remoteAddress: peer === undefined ? Option.none() : Option.some(peer)
  })
}

const answerOf = <R>(e: Effect.Effect<HttpServerResponse.HttpServerResponse, ApiError.ApiError, R>) =>
  Effect.catchTag(e, "ApiError", (err) => Effect.succeed(ApiError.toResponse(err)))

/** httpx.JSON of a Go map: keys sorted at every level, a trailing newline. */
export const goJSON = (status: number, v: unknown, headers: Readonly<Record<string, string>> = {}) =>
  HttpServerResponse.text(marshalSorted(v) + "\n", { status, headers, contentType: "application/json; charset=utf-8" })

/** A bodyless answer with only a status (w.WriteHeader). */
const bare = (status: number) => HttpServerResponse.empty({ status })

const openAPIServed = (() => {
  let cached: { readonly body: string; readonly etag: string } | undefined
  return () => {
    if (cached !== undefined) return cached
    const raw: unknown = OPENAPI_SOURCE
    const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2)
    const doc = JSON.parse(text)
    doc.info.version = Version
    doc.paths["/v1/decisions"] = {
      post: {
        tags: ["Inference"],
        operationId: "createDecision",
        summary: "Answer predicate, choice and score questions",
        description:
          "Requires inference:decision. Supply a string or a single user message with text, JSON or inline images. Use string choice values. The Jev format remains available at /v1/systemone.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["model", "input", "questions"],
                properties: {
                  model: { type: "string" },
                  input: { oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }] },
                  questions: {
                    type: "array",
                    minItems: 1,
                    items: {
                      type: "object",
                      required: ["type"],
                      properties: {
                        type: { enum: ["predicate", "choice", "score"] },
                        name: { type: "string" },
                        instructions: { type: "string" },
                        choices: { type: "array" },
                        levels: { type: "array" }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        responses: {
          "200": { description: "Ordered answers and token usage" },
          "400": { description: "Unsupported question or input" }
        }
      }
    }
    doc.paths["/v1/responses"] = {
      post: {
        tags: ["Inference"],
        operationId: "createResponse",
        summary: "Generate a stateless text response or function call",
        description:
          "Requires inference:chat. Supports text input, function calls and results, and streaming. Supply the complete history. Storage, hosted tools and previous_response_id are unsupported.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["model", "input"],
                additionalProperties: false,
                properties: {
                  model: { type: "string" },
                  input: { oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }] },
                  instructions: { type: "string" },
                  stream: { type: "boolean" },
                  store: { const: false },
                  max_output_tokens: { type: "integer", minimum: 1 },
                  temperature: { type: "number" },
                  top_p: { type: "number" },
                  tools: {
                    type: "array",
                    items: { type: "object", properties: { type: { enum: ["function", "namespace"] } } }
                  },
                  reasoning: {
                    type: "object",
                    additionalProperties: false,
                    properties: { effort: { const: "none" }, summary: { enum: ["none", "auto"] } }
                  },
                  include: {
                    type: "array",
                    items: { const: "reasoning.encrypted_content" },
                    description: "Accepted for compatibility. No encrypted reasoning is returned."
                  },
                  prompt_cache_key: { type: "string", description: "Accepted and ignored." },
                  client_metadata: { type: "object", description: "Discarded before inference." },
                  tool_choice: {},
                  parallel_tool_calls: { type: "boolean" },
                  text: { type: "object" }
                }
              }
            }
          }
        },
        responses: {
          "200": {
            description: "Response object or named server-sent events",
            content: {
              "application/json": { schema: { type: "object" } },
              "text/event-stream": { schema: { type: "string" } }
            }
          },
          "400": { description: "Invalid or unsupported input" },
          "401": { description: "Authentication required" },
          "403": { description: "Chat permission required" }
        }
      }
    }
    const body = JSON.stringify(doc)
    const sum = createHash("sha256").update(body).digest("hex").slice(0, 32)
    cached = { body, etag: `"${sum}"` }
    return cached
  }
})()

/** The body of an answer, ready to write: its bytes, a web stream, an Effect stream, or none. */
type BodySource =
  | { readonly _tag: "none" }
  | { readonly _tag: "bytes"; readonly bytes: Uint8Array }
  | { readonly _tag: "web"; readonly stream: ReadableStream<Uint8Array> }
  | {
      readonly _tag: "effect"
      readonly stream: Stream.Stream<Uint8Array, unknown>
    }

/** LookupState-aware refusals, as answers. */
const unauthorizedAnswer = Effect.map(ApiError.unauthorizedHere, ApiError.toResponse)
const forbiddenAnswer = Effect.map(ApiError.forbiddenHere, ApiError.toResponse)

/** The gateway. Build it with {@link make}. */
export class Server implements AuditHost {
  readonly limits: Limits
  readonly started = Date.now()
  stoppingFlag = false
  /** What requests with no credential may write to the log (replaced in tests). */
  anonLog = new Sampler(ANONYMOUS_LOG_EVERY_MS, ANONYMOUS_LOG_BURST)
  anonRefused = 0
  anonAdminRefused = 0
  readonly refusedAudit = new Sampler(REFUSED_AUDIT_EVERY_MS, REFUSED_AUDIT_BURST)
  readonly changeAudit = new ChangeLimiter()
  readonly mux = new Mux<Route>()
  readonly infer: InferHandler
  readonly records: Records.Handler
  readonly access: Access
  readonly keys: Keys.Handler
  // Set by make, once the handlers that need the gateway exist.
  models!: Models.Handler
  runs!: Runs.Manager

  private constructor(
    readonly cfg: Config,
    /** What the handlers run with (the process spawner). */
    readonly context: Context.Context<ChildProcessSpawner.ChildProcessSpawner>
  ) {
    this.limits = withDefaults(cfg.limits ?? {})
    const self = this
    this.infer = new InferHandler({
      store: cfg.store,
      modelsDir: (kind) => (cfg.root === undefined ? "" : cfg.root.modelsDir(kind)),
      catalog: cfg.catalog,
      memoryGB: cfg.memoryGB,
      runtimes: {
        llm: this.llmRuntime(),
        stt: cfg.stt,
        tts: cfg.tts,
        image: cfg.image,
        video: cfg.video
      },
      otel: cfg.otel ?? false,
      noAuth: cfg.noAuth,
      library: cfg.library,
      voices: cfg.voices,
      speechBusyForMs: cfg.speechBusyForMs,
      relayBodyLimit: cfg.relayBodyLimit,
      streamIdleLimitMs: cfg.streamIdleLimitMs,
      videoJobs: cfg.videoJobs,
      recordVideoJob: (p, model, status, durationMs) => self.recordVideoJob(p, model, status, durationMs),
      importedTask: (id) => self.importedTask(id),
      reportReads
    })
    this.records = new Records.Handler({
      store: cfg.store,
      catalog: cfg.catalog,
      memory: cfg.memory,
      usage: cfg.usage,
      updates: cfg.updates,
      videoJobs: cfg.videoJobs,
      runtimes: { llm: cfg.llm, stt: cfg.stt, tts: cfg.tts, image: cfg.image, video: cfg.video },
      voices: cfg.voices,
      caller: this.principal,
      localCLI: this.localCLI,
      usagePrincipal: (p) => self.usagePrincipal(p),
      activeRuns: () => self.runs?.activeCount() ?? 0,
      unmatched: this.unmatched,
      ...(cfg.hostname === undefined ? {} : { hostname: cfg.hostname })
    })
    this.access = new Access({
      handler: (r) => self.forward(r),
      store: cfg.store,
      browser: cfg.browser,
      noAuth: cfg.noAuth,
      pages: cfg.loginPages,
      rootDir: cfg.root?.dir ?? "",
      allowed: (method, path) => allowedUIRoute(method, path),
      caller: (r) =>
        Effect.provideService(self.principal, HttpServerRequest.HttpServerRequest, requestOf(r, undefined)),
      lookupFailed: (_r, err) => self.lookupFailedLog(err)
    })
    this.keys = new Keys.Handler({
      store: cfg.store,
      rootDir: cfg.root?.dir ?? "",
      llm: cfg.llm,
      browser: cfg.browser,
      caller: this.principal
    })
  }

  /**
   * Builds a gateway from cfg: its handlers, its route table, the runs (read back from the previous
   * gateway's checkpoints, with their janitor) and the management state. The runs and installs stop
   * when the scope closes.
   */
  static make(cfg: Config): Effect.Effect<Server, never, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> {
    return Effect.gen(function* () {
      const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
      const s = new Server(cfg, context)
      s.models = yield* Models.Handler.make({
        store: cfg.store,
        root: cfg.root ?? emptyRoot(),
        catalog: cfg.catalog,
        placement: cfg.placement,
        memory: cfg.memory,
        memoryGb: cfg.memoryGB,
        runtimes: { llm: cfg.llm, stt: cfg.stt, tts: cfg.tts, image: cfg.image, video: cfg.video },
        library: cfg.library,
        overrides: cfg.overrides,
        caller: s.principal,
        localCli: s.localCLI,
        auditActor: s.auditActor,
        importedTask: (id) => s.importedTask(id),
        reportReads,
        admissionApi: (id) => Effect.provideContext(s.records.admissionAPI(id), context),
        unloadWaitMs: cfg.unloadWaitMs
      })
      const runsDir = cfg.runsDir ?? (cfg.root === undefined ? "" : `${cfg.root.dir}/runs`)
      s.runs = yield* Runs.make({
        handler: s.runHandler(),
        owner: s.runOwner,
        dir: runsDir,
        maxHeld: cfg.runMemoryLimit,
        maxHeldTotal: cfg.runsMemoryLimit,
        maxDuration: cfg.runMaxDurationMs
      })
      for (const rt of routeSpecs(cfg.ui !== undefined)) s.mux.handle(rt.pattern, s.compose(rt))
      s.mux.handle(METRICS_PATTERN, methodGate(["GET", "HEAD"], s.guard("system:read", metrics)))
      yield* Effect.addFinalizer(() => s.close())
      return s
    })
  }

  /** Every registered pattern, in order. */
  get routes(): ReadonlyArray<string> {
    return this.mux.patterns
  }

  // --- the runtimes, as the handlers see them --------------------------------------------------

  private llmRuntime(): LLMRuntime {
    const llm = this.cfg.llm
    const self = this
    return {
      config: () => llm.config(),
      running: () => llm.running(),
      plan: (id) => llm.plan(id),
      resolve: (model) => Effect.provideContext(llm.resolve(model), self.context),
      acquire: (id) => llm.acquire(id)
    }
  }

  // --- who a request is ------------------------------------------------------------------------

  /** Logs a failed look at a key or session, and marks the request. */
  lookupFailedLog(err: unknown): Effect.Effect<void> {
    const message = err instanceof Error ? err.message : String(err)
    return logAt("error", "Credential lookup failed.", { event: "auth.lookup-failed", error: message }).pipe(
      Effect.andThen(markLookupFailed)
    )
  }

  /**
   * Every path from an API credential to a principal. A lookup that failed says nothing about the
   * key, so the request is marked, and the refusals answer 503 for it.
   */
  readonly resolveCredential: Effect.Effect<Principal, never, HttpServerRequest.HttpServerRequest> = Effect.gen(
    {
      self: this
    },
    function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const r = yield* Effect.result(this.cfg.resolver.resolveAPI(headersOf(req)))
      let p: Principal = ANONYMOUS
      if (r._tag === "Failure") yield* this.lookupFailedLog(r.failure)
      else p = r.success
      yield* setAuth(p)
      return p
    }
  )

  /** The caller of a route that does its own permission checks: a forwarded browser identity, --no-auth, or an API credential. */
  readonly principal: Effect.Effect<Principal, never, HttpServerRequest.HttpServerRequest> = Effect.gen(
    {
      self: this
    },
    function* () {
      const bp = yield* BrowserPrincipal
      if (bp !== undefined) return bp
      if (this.cfg.noAuth) return { kind: "environment", id: "", name: "", permissions: [...PERMISSIONS] }
      return yield* this.resolveCredential
    }
  )

  /** This machine's CLI, holding the token from the root's lock file, on a request that passes the loopback rule. */
  readonly localCLI: Effect.Effect<boolean, never, HttpServerRequest.HttpServerRequest> = Effect.gen(
    {
      self: this
    },
    function* () {
      const root = this.cfg.root
      if (root === undefined) return false
      const req = yield* HttpServerRequest.HttpServerRequest
      const ex = yield* CurrentExchange
      const headers = headersOf(req)
      if (isBrowser(headers) || !localRequest(authRequestOf(req, ex))) return false
      return instanceTokenMatches(root.instance, headers)
    }
  )

  /** Who made a request: the principal the handler resolved (never resolved twice), or the local CLI. */
  readonly auditActor: Effect.Effect<
    { readonly kind: string; readonly id: string },
    never,
    HttpServerRequest.HttpServerRequest
  > = Effect.gen({ self: this }, function* () {
    let p = yield* BrowserPrincipal
    if (p === undefined) p = (yield* CurrentRecorder)?.auth
    if (p === undefined && this.cfg.noAuth) p = { kind: "environment", id: "", name: "", permissions: [] }
    if (p !== undefined && p.kind !== "anonymous") return { kind: p.kind, id: p.id }
    if (yield* this.localCLI) return { kind: "cli", id: "" }
    if (p !== undefined) return { kind: p.kind, id: p.id }
    return { kind: "", id: "" }
  })

  /** Whose runs a request may see. */
  readonly runOwner: Effect.Effect<string, never, HttpServerRequest.HttpServerRequest> = Effect.gen(
    {
      self: this
    },
    function* () {
      if (this.cfg.noAuth) return "local"
      const p = (yield* CurrentPrincipal) ?? ANONYMOUS
      return ownerId(p)
    }
  )

  // --- AuditHost --------------------------------------------------------------------------------

  knownModel(id: string): boolean {
    return this.cfg.catalog.byId(id) !== undefined
  }

  countAnonymousAdminRefusal(): void {
    this.anonAdminRefused++
  }

  tapBody(tap: (chunk: Uint8Array) => void): Effect.Effect<() => void> {
    return Effect.map(CurrentExchange, (ex) => {
      if (ex === undefined) return () => {}
      ex.taps.add(tap)
      return () => ex.taps.delete(tap)
    })
  }

  // --- the route table ------------------------------------------------------------------------

  /**
   * enforces a route permission: "" admits any authenticated principal. A browser identity forwarded
   * through /app/api arrives already resolved.
   */
  guard(permission: string, next: Route): Route {
    const self = this
    return Effect.gen(function* () {
      if (self.cfg.noAuth) return yield* next
      const bp = yield* BrowserPrincipal
      if (bp !== undefined) {
        yield* setAuth(bp)
        if (permission !== "" && !can(bp, permission)) return yield* forbiddenAnswer
        return yield* Effect.provideService(next, CurrentPrincipal, bp)
      }
      const p = yield* self.resolveCredential
      if (!authenticated(p)) return yield* unauthorizedAnswer
      if (permission !== "" && !can(p, permission)) return yield* forbiddenAnswer
      return yield* Effect.provideService(next, CurrentPrincipal, p)
    })
  }

  /** Wraps a route's handler in what the table says: the method gate, the permission check, the audit. */
  compose(rt: RouteSpec): Route {
    let h = this.handlerFor(rt.handler)
    if (rt.methods !== undefined && rt.methods.length > 0) h = methodGate(rt.methods, h)
    if (rt.guarded === true) h = this.guard(rt.permission ?? "", h)
    if (rt.audit !== undefined && rt.describe !== undefined) h = auditedRoute(this, rt.audit, rt.describe)(h)
    else if (rt.audit !== undefined) h = audited(this, rt.audit)(h)
    return h
  }

  /** A web handler (the browser layer's, the UI's) as a route. */
  private web(f: (r: AuthRequest, ex: Exchange | undefined) => Effect.Effect<Response>): Route {
    return Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const ex = yield* CurrentExchange
      const res = yield* f(authRequestOf(req, ex), ex)
      return HttpServerResponse.fromWeb(res, { raw: true })
    })
  }

  private withSpawner(
    route: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest | ChildProcessSpawner.ChildProcessSpawner
    >
  ): Route {
    return Effect.provideContext(route, this.context) as Route
  }

  /** The handler a table row names. */
  handlerFor(key: HandlerKey): Route {
    const s = this
    const infer = this.infer
    switch (key) {
      case "health":
        return this.health
      case "openAPI":
        return this.openAPI
      case "uiAccess":
        return this.web((r) => s.access.uiAccess(r))
      case "ready":
        return this.ready
      case "instance":
        return this.instance
      case "host":
        return this.records.hostAPI
      case "computerName":
        return this.records.computerNameAPI
      case "defaultModel":
        return this.defaultModel
      case "placementState":
        return Effect.suspend(() => Models.placementRuntimeState(s.models))
      case "modelContext":
        return this.withSpawner(this.modelContext)
      case "listModels":
        return answerOf(listModels(infer))
      case "retrieveModel":
        return answerOf(retrieveModel(infer))
      case "responses":
        return answerOf(chat(infer, true))
      case "chat":
        return answerOf(chat(infer))
      case "embeddings":
        return answerOf(embeddings(infer))
      case "decisions":
        return answerOf(systemone(infer, true))
      case "systemone":
        return answerOf(systemone(infer))
      case "transcription":
        return answerOf(transcription(infer))
      case "speech":
        return answerOf(speech(infer))
      case "imageGeneration":
        return answerOf(imageGeneration(infer))
      case "imageEdit":
        return answerOf(imageEdit(infer))
      case "videoCreate":
        return answerOf(videoCreate(infer))
      case "videoStatus":
        return this.videoJobRoute("status")
      case "videoContent":
        return this.videoJobRoute("content")
      case "videoCancel":
        return this.videoJobRoute("cancel")
      case "runsList":
        return Effect.suspend(() => s.runs.list)
      case "runsRoute":
        return Effect.suspend(() => s.runs.route)
      case "modelMetadata":
        return this.withSpawner(Effect.suspend(() => Models.modelMetadata(s.models)))
      case "modelRoute": {
        const metadata = this.withSpawner(Effect.suspend(() => Models.modelMetadata(s.models)))
        return auditedModelRoute(this)(
          Effect.flatMap(HttpServerRequest.HttpServerRequest, (req) =>
            s.guard(modelRoutePermission(req.method, escapedPathOf(req.url)), metadata)
          )
        )
      }
      case "accessManagement":
        return this.keys.accessManagement
      case "apiKeys":
        return this.keys.apiKeys
      case "hfToken":
        return this.keys.hfToken
      case "backends":
        return Effect.suspend(() => Models.backendsAPI(s.models))
      case "modelBackend":
        return Effect.suspend(() => Models.modelBackendAPI(s.models))
      case "modelManagement":
        return Effect.suspend(() => Models.modelManagementAPI(s.models))
      case "defaultChatModels":
        return Effect.suspend(() => Models.defaultChatModelsAPI(s.models))
      case "modelDiscovery":
        return Effect.suspend(() => Models.modelDiscoveryAPI(s.models))
      case "modelImports":
        return Effect.suspend(() => Models.modelImportsAPI(s.models))
      case "authProfiles":
        return Effect.suspend(() => Models.authProfilesAPI(s.models))
      case "localSessions":
        return this.web((r) => localSessionsAPI(s.access, r))
      case "usage":
        return this.records.usageAPI
      case "update":
        return this.records.updateAPI
      case "voices":
        return this.records.voicesAPI
      case "ui": {
        const ui = this.cfg.ui
        if (ui === undefined) return this.unmatched
        return this.web((r, ex) => ui(r, ex?.tls ?? false))
      }
      case "unmatched":
        return this.unmatched
    }
  }

  /** /v1/videos/{job_id}[/content|/cancel]: an id of another shape is an unmatched route. */
  private videoJobRoute(action: "status" | "content" | "cancel"): Route {
    const s = this
    return Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const seg = escapedPathOf(req.url).split("/")[3] ?? ""
      const id = pathUnescape(seg) ?? seg
      if (!VIDEO_JOB_ID.test(id)) return yield* s.unmatched
      return yield* s.guard("inference:video", answerOf(videoJob(s.infer, action, id)))
    })
  }

  /** A path no route has: 401 to a caller without a credential, else route_disabled. */
  readonly unmatched: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =
    Effect.gen({ self: this }, function* () {
      if (!this.cfg.noAuth) {
        const p = yield* this.resolveCredential
        if (!authenticated(p)) return yield* unauthorizedAnswer
      }
      return ApiError.toResponse(ApiError.routeDisabled())
    })

  // --- dispatch ---------------------------------------------------------------------------------

  /** What the mux does with a request, and the pattern it reached, which is copied to the exchange. */
  dispatchMux(
    req: HttpServerRequest.HttpServerRequest,
    m: Match<Route> = this.match(req)
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope> {
    return Effect.gen(function* () {
      const ex = yield* CurrentExchange
      if (m._tag === "none") return ApiError.toResponse(ApiError.notFound())
      if (ex !== undefined) ex.pattern = m.pattern
      if (m._tag === "redirect") {
        const a = redirectAnswer(req.method, m.location)
        return HttpServerResponse.text(a.body, { status: a.status, headers: a.headers })
      }
      return yield* Effect.provideService(m.handler, HttpServerRequest.HttpServerRequest, req)
    })
  }

  match(req: HttpServerRequest.HttpServerRequest): Match<Route> {
    const url = req.url
    const q = url.indexOf("?")
    return this.mux.match(q < 0 ? url : url.slice(0, q), q < 0 ? "" : url.slice(q + 1), req.method)
  }

  /**
   * Runs a browser's request on the routes as its identity (the browser layer's forwardAsBrowser): the
   * mux only, inside the outer request, whose Recorder and body guard it shares.
   */
  forward(r: AuthRequest): Effect.Effect<Response> {
    const self = this
    return Effect.gen(function* () {
      const ex = yield* CurrentExchange
      const dispatched = self.dispatchMux(requestOf(r, ex?.signal))
      // Inside a request, the answer streams within its scope; elsewhere it gets its own.
      const outer = yield* Effect.serviceOption(Scope.Scope)
      const response = yield* Option.isSome(outer)
        ? Effect.provideService(dispatched, Scope.Scope, outer.value)
        : Effect.scoped(dispatched)
      const context = yield* Effect.context<never>()
      return HttpServerResponse.toWeb(response, { context })
    })
  }

  /**
   * One request through every stage (Go's ServeHTTP), answered on conn. guard is the body's guard
   * on a client's connection (undefined in process).
   */
  serve(
    conn: Conn,
    req: HttpServerRequest.HttpServerRequest,
    ex: Exchange,
    guard?: BodyGuard | undefined
  ): Effect.Effect<{ readonly abort: boolean }> {
    const self = this
    return Effect.gen(function* () {
      // begin: the request's id, its Recorder, and its body's guard.
      const start = Date.now()
      const id = newRequestId()
      conn.headers.set("X-Localbase-Request-Id", id)
      const rec = new Recorder(conn)
      rec.sendsWithin(self.limits.writeStall)
      if (guard !== undefined) {
        rec.body = guard
        guard.onRead = (chunk) => {
          for (const t of ex.taps) t(chunk)
        }
        if (self.cfg.noAuth) guard.authenticated()
      }
      // trace: the server span, named by the route the mux would choose.
      const probe = self.match(req)
      const probePattern = probe._tag === "none" ? "" : probe.pattern
      const path = pathOf(req.url)
      const start0 = routeLabel(probePattern, path)
      const work = self.stages(rec, req, ex, probe, start, id, start0)
      const traced =
        path === UI_POLL_PATH
          ? work
          : Effect.withSpan(work, `${req.method} ${start0.label}`, {
              kind: "server",
              ...spanParent(req),
              attributes: { "http.request.method": req.method, "http.route": start0.label }
            })
      return yield* traced.pipe(
        Effect.provideService(CurrentRecorder, rec),
        Effect.provideService(CurrentExchange, ex),
        Effect.provideService(CurrentRequestId, id),
        Effect.provideService(HttpServerRequest.HttpServerRequest, req),
        withLookupState,
        Effect.scoped
      )
    })
  }

  private stages(
    rec: Recorder,
    req: HttpServerRequest.HttpServerRequest,
    ex: Exchange,
    probe: Match<Route>,
    start: number,
    id: string,
    startLabel: { readonly label: string; readonly family: string; readonly segments: number }
  ): Effect.Effect<{ readonly abort: boolean }, never, HttpServerRequest.HttpServerRequest | Scope.Scope> {
    const self = this
    return Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ "localbase.request_id": id })
      if (startLabel.family !== "") {
        yield* Effect.annotateCurrentSpan({
          "localbase.route.family": startLabel.family,
          "localbase.route.segments": startLabel.segments
        })
      }
      let answered = false
      const answer = Effect.gen(function* () {
        const early = yield* self.refuseEarly(req, ex, probe._tag === "none" ? "" : probe.pattern)
        const response = early ?? (yield* self.dispatchMux(req, probe))
        yield* self.write(rec, req, response, ex)
        if (rec.discarding()) {
          rec.timeoutAnswer = true
          yield* self.write(rec, req, ApiError.toResponse(ApiError.requestTimedOut()), ex)
        }
        answered = true
      })
      const signal = ex.signal
      const exit = yield* Effect.exit(signal === undefined ? answer : Effect.raceFirst(answer, aborted(signal)))
      let abort = false
      let aborted_ = false
      // The client went away before the answer was done (the race's other side won): as Go's handler
      // whose read or write failed, a 499 unless the answer had started.
      const cut = Exit.isSuccess(exit) && !answered
      if (cut || (Exit.isFailure(exit) && (Cause.hasInterruptsOnly(exit.cause) || signal?.aborted === true))) {
        aborted_ = true
        // A client that went away: what was sent is not what it asked for.
        if (rec.status === 0) rec.status = 499
        else rec.sendFailed = true
      } else if (Exit.isFailure(exit)) {
        yield* logAt("error", "Handler panicked.", {
          event: "http.panic",
          request_id: id,
          // What was panicked with, as slog.AnyValue(v).String() gives it: an error's message.
          error: panicText(Cause.squash(exit.cause))
        })
        if (rec.status === 0) {
          yield* self.write(rec, req, ApiError.toResponse(ApiError.serviceUnavailable("Gateway")), ex)
        } else {
          abort = true
        }
      } else if (signal?.aborted === true) {
        aborted_ = true
      }
      yield* self.finish(rec, req, ex, start, id, startLabel.label, aborted_)
      return { abort }
    })
  }

  /** What is refused before any route runs; undefined when nothing is. */
  private refuseEarly(
    req: HttpServerRequest.HttpServerRequest,
    ex: Exchange,
    probePattern: string
  ): Effect.Effect<HttpServerResponse.HttpServerResponse | undefined> {
    const self = this
    return Effect.gen(function* () {
      const path = pathOf(req.url)
      if (self.cfg.noAuth) {
        const why = noAuthRefusal(authRequestOf(req, ex), path)
        if (why !== "") return ApiError.toResponse(ApiError.noAuthRefused(why))
      }
      // No method is exempt from authentication. This gateway sends no CORS headers, so OPTIONS has
      // no use outside the browser layer's own paths: it is refused before any handler.
      if (req.method === "OPTIONS" && !isUIAccessPath(path)) {
        ex.pattern = probePattern
        return yield* forbiddenAnswer
      }
      return undefined
    })
  }

  /** Writes an answer through the request's Recorder, draining a refused body first. */
  write(
    rec: Recorder,
    req: HttpServerRequest.HttpServerRequest,
    response: HttpServerResponse.HttpServerResponse,
    ex: Exchange | undefined
  ): Effect.Effect<void> {
    return Effect.gen(function* () {
      const h = rec.headers()
      let status = response.status
      let source: BodySource = { _tag: "none" }
      const body = response.body
      let contentType: string | undefined
      let contentLength: number | undefined
      switch (body._tag) {
        case "Uint8Array":
          source = { _tag: "bytes", bytes: body.body }
          contentType = body.contentType
          contentLength = body.body.length
          break
        case "Raw": {
          const raw = body.body
          if (raw instanceof Response) {
            status = raw.status
            raw.headers.forEach((v, k) => {
              if (k === "set-cookie") return
              h.set(k, v)
            })
            for (const c of raw.headers.getSetCookie()) h.append("set-cookie", c)
            if (raw.body !== null) source = { _tag: "web", stream: raw.body }
          } else if (raw instanceof ReadableStream) {
            source = { _tag: "web", stream: raw as ReadableStream<Uint8Array> }
          } else if (raw instanceof Uint8Array) {
            source = { _tag: "bytes", bytes: raw }
          } else if (typeof raw === "string") {
            source = { _tag: "bytes", bytes: new TextEncoder().encode(raw) }
          }
          contentType = body.contentType
          break
        }
        case "Stream":
          source = { _tag: "effect", stream: body.stream }
          contentType = body.contentType
          break
        case "FormData": {
          const web = new Response(body.formData)
          contentType = web.headers.get("content-type") ?? undefined
          if (web.body !== null) source = { _tag: "web", stream: web.body }
          break
        }
        case "Empty":
          break
      }
      for (const [k, v] of Object.entries(response.headers)) h.set(k, v)
      if (response.cookies !== undefined) {
        for (const c of cookieHeaders(response)) h.append("set-cookie", c)
      }
      if (!h.has("content-type") && contentType !== undefined && contentType !== "") h.set("content-type", contentType)
      if (source._tag === "bytes" && !h.has("content-length") && contentLength !== undefined) {
        h.set("content-length", String(contentLength))
      }
      // A refusal reads what is left of a small body first, so the client reads the answer at a request boundary.
      if (status >= 400 && rec.body !== undefined && !rec.body.done && !rec.body.expired && !rec.timeoutAnswer) {
        const d = yield* drainRefused(headersOf(req), rec.body)
        if (d.close) h.set("Connection", "close")
      }
      rec.writeHeader(status)
      if (req.method === "HEAD" || status === 204 || status === 304) {
        if (source._tag === "web") yield* Effect.promise(() => source.stream.cancel().catch(() => {}))
        return
      }
      switch (source._tag) {
        case "none":
          return
        case "bytes":
          if (source.bytes.length > 0) yield* rec.write(source.bytes)
          return
        case "web": {
          const stream = source.stream
          return yield* Effect.acquireUseRelease(
            Effect.sync(() => stream.getReader()),
            (reader) =>
              Effect.gen(function* () {
                for (;;) {
                  const next = yield* Effect.promise(() =>
                    reader.read().then(
                      (r) => r,
                      () => ({ done: true as const, value: undefined })
                    )
                  )
                  if (next.done) return
                  if ((yield* rec.write(next.value)).error !== undefined) return
                  if ((yield* rec.flush()).error !== undefined) return
                }
              }),
            (reader) =>
              Effect.sync(() => {
                // Disconnect can interrupt a pending read without another write. Cancellation
                // closes the reader immediately, even if the producer cleans up asynchronously.
                void reader.cancel().catch(() => {})
                reader.releaseLock()
              })
          )
        }
        case "effect": {
          yield* Stream.runForEachWhile(source.stream, (chunk) =>
            Effect.gen(function* () {
              const w = yield* rec.write(chunk)
              if (w.error !== undefined) return false
              const f = yield* rec.flush()
              return f.error === undefined
            })
          ).pipe(Effect.ignore)
          return
        }
      }
    }).pipe(Effect.provideService(CurrentExchange, ex))
  }

  /** Usage, the span and the request log, for every request, answered, failed or abandoned. */
  private finish(
    rec: Recorder,
    req: HttpServerRequest.HttpServerRequest,
    ex: Exchange,
    start: number,
    id: string,
    startLabel: string,
    clientGone: boolean
  ): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      rec.armWrite()
      const path = pathOf(req.url)
      const { label, family, segments } = routeLabel(ex.pattern, path)
      const span = yield* Effect.currentSpan.pipe(Effect.option)
      if (ex.pattern !== "" && label !== startLabel && Option.isSome(span)) {
        // Forwarded inside the gateway (/app/api): name the route it reached.
        if (span.value instanceof RunSpan) span.value.setName(`${req.method} ${label}`)
        span.value.attribute("http.route", label)
      }
      const status = rec.finalStatus()
      const durationMs = Date.now() - start
      yield* Metric.update(
        Metric.withAttributes(Metrics.httpServerDuration, {
          "http.request.method": req.method,
          "http.route": label,
          "http.response.status_code": String(status)
        }),
        durationMs / 1000
      )
      yield* self.recordUsage(rec, label, status, durationMs)
      const auth = yield* self.authTelemetry(req, rec)
      if (Option.isSome(span)) {
        const sp = span.value
        sp.attribute("http.response.status_code", status)
        sp.attribute("localbase.http.response.duration_ms", durationMs)
        if ((status >= 500 || clientGone) && sp instanceof RunSpan) sp.setError("")
      }
      const kind = rec.errorKind()
      if (Option.isSome(span)) {
        const sp = span.value
        if (kind.type !== "") sp.attribute("localbase.error.type", kind.type)
        if (kind.code !== "") {
          sp.attribute("localbase.error.code", kind.code)
          sp.attribute("error.type", kind.code)
        }
        for (const [k, v] of auth) sp.attribute("localbase.auth." + k.replace(/^auth_/, ""), v)
      }
      const now = Date.now()
      const held = self.anonLog.flush(now)
      if (held > 0) yield* self.anonymousSummary(held)
      if (quietRoute(label, path) && status < 400) return // successful probes and polls are not logged
      const anonymous = !self.cfg.noAuth && status < 500 && (rec.auth === undefined || rec.auth.kind === "anonymous")
      if (anonymous && (status === 401 || status === 403)) self.anonRefused++
      if (anonymous && !self.anonLog.allow(now)) return // anyone can send these, so a flood can't fill the log
      let msg = `${req.method} ${label} -> ${status}`
      const attrs: Record<string, unknown> = {
        event: "http.request",
        category: "http",
        request_id: id,
        "http.method": req.method,
        "http.path": label,
        "http.status": status,
        "http.durationMs": Math.round(durationMs * 1000) / 1000
      }
      if (family !== "") {
        msg += ` (near ${family}, ${segments} segments)`
        attrs["route_family"] = family
        attrs["route_segments"] = segments
      }
      if (kind.type !== "") attrs["error_type"] = kind.type
      if (kind.code !== "") attrs["error_code"] = kind.code
      for (const [k, v] of auth) attrs[k] = v
      const level =
        status >= 500 ? "error" : status === 401 && label === "/app/session" ? "info" : status >= 400 ? "warn" : "info"
      yield* logAt(level, msg, attrs)
    })
  }

  /** Who a request acted as, without credentials. */
  private authTelemetry(
    req: HttpServerRequest.HttpServerRequest,
    rec: Recorder
  ): Effect.Effect<ReadonlyArray<readonly [string, unknown]>> {
    const self = this
    return Effect.gen(function* () {
      const p = rec.auth
      if (yield* lookupFailed) return [["auth_outcome", "unavailable"]]
      if (self.cfg.noAuth || p === undefined) return [["auth_outcome", "disabled"]]
      switch (p.kind) {
        case "api-key":
          return [
            ["auth_outcome", "authenticated"],
            ["auth_principal_id", p.id],
            ["auth_principal_name", p.name],
            ["auth_source", "stored_key"]
          ]
        case "environment":
          return [
            ["auth_outcome", "authenticated"],
            ["auth_principal_id", "environment"],
            ["auth_source", "environment"]
          ]
        case "browser-session":
          return [
            ["auth_outcome", "authenticated"],
            ["auth_principal_id", ownerId(p)],
            ["auth_source", "browser_session"]
          ]
      }
      const h = headersOf(req)
      const presented =
        self.cfg.resolver.token(h) !== "" || header(h, "Cookie") !== "" || header(h, "Cf-Access-Jwt-Assertion") !== ""
      return [["auth_outcome", presented ? "invalid" : "missing"]]
    })
  }

  /** How many requests with no credential were held back since the last summary, with the totals. */
  private anonymousSummary(held: number): Effect.Effect<void> {
    return logAt(held === 0 ? "info" : "warn", "Requests with no credential were counted rather than logged.", {
      event: "http.anonymous-summary",
      category: "http",
      count: held,
      interval_seconds: Math.floor(ANONYMOUS_LOG_EVERY_MS / 1000),
      refused_total: this.anonRefused,
      admin_refused_total: this.anonAdminRefused
    })
  }

  // --- usage ------------------------------------------------------------------------------------

  /** Who to count a request under. A browser identity is its opaque owner hash, never an email or a name. */
  usagePrincipal(p: Principal | undefined): Records.UsageOwner {
    if (this.cfg.noAuth) return { kind: "no-auth", id: "no-auth", ok: true }
    if (p === undefined || !authenticated(p)) return { kind: "", id: "", ok: false }
    switch (p.kind) {
      case "api-key":
        return { kind: "api-key", id: p.id, ok: true }
      case "environment":
        return { kind: "environment", id: "environment", ok: true }
      case "browser-session":
        if (p.id === LOCAL_OWNER_ID) return { kind: "local", id: "local", ok: true }
        if (p.id.startsWith("browser:")) return { kind: "browser", id: p.id, ok: true }
        return { kind: "browser", id: "browser:" + createHash("sha256").update(p.id).digest("hex"), ok: true }
    }
    return { kind: "", id: "", ok: false }
  }

  /** Only an id the gateway knows is stored, so a string a client typed never lands in the table. */
  private knownUsageModel(id: string): Effect.Effect<boolean> {
    if (id === "") return Effect.succeed(false)
    if (this.cfg.catalog.byId(id) !== undefined) return Effect.succeed(true)
    return Effect.matchEffect(this.importedTask(id), {
      onFailure: (err) =>
        logAt("error", "Could not read the imported models.", {
          event: "models.read-failed",
          step: "reading the imported models",
          error: err instanceof Error ? err.message : String(err)
        }).pipe(Effect.as(false)),
      onSuccess: (t) => Effect.succeed(t !== "")
    })
  }

  /** Counts a finished request. It never fails one. */
  recordUsage(rec: Recorder, label: string, status: number, durationMs: number): Effect.Effect<void> {
    const usage = this.cfg.usage
    if (usage === undefined) return Effect.void
    const route = usageRoutes().get(label)
    if (route === undefined) return Effect.void
    const who = this.usagePrincipal(rec.auth)
    if (!who.ok) return Effect.void
    if (route === "video" && rec.status === 202) return Effect.void // the job counts once, when it ends
    const self = this
    return Effect.gen(function* () {
      const n = rec.usage
      let st = status
      if (n.outcome === "error") {
        // A stream that fails after it started has already sent 200.
        st = n.status < 400 ? 502 : n.status
      } else if (n.outcome === "cancelled") {
        st = 499
      }
      let model = n.model
      if (!n.trusted && !(yield* self.knownUsageModel(model))) model = ""
      yield* usage.add({
        kind: who.kind,
        principal: who.id,
        route,
        model,
        status: st,
        durationMs,
        queueWaitMs: n.queue,
        inputTokens: n.in,
        outputTokens: n.out,
        hasTokens: n.hasTokens
      })
    })
  }

  /** Counts a video job when it ends: the only place a job is counted. */
  recordVideoJob(p: Principal | undefined, model: string, status: number, durationMs: number): Effect.Effect<void> {
    const usage = this.cfg.usage
    if (usage === undefined) return Effect.void
    const who = this.usagePrincipal(p)
    if (!who.ok) return Effect.void
    return usage.add({ kind: who.kind, principal: who.id, route: "video", model, status, durationMs })
  }

  /** An imported model's LLM task, or "" when id isn't an imported LLM. A failure is the library's. */
  importedTask(id: string): Effect.Effect<string, unknown> {
    const lib = this.cfg.library
    if (lib === undefined) return Effect.succeed("")
    return Effect.map(lib.importedById(id), (e) => (e === undefined ? "" : importTask(e.model)))
  }

  // --- health and the local CLI's routes --------------------------------------------------------

  /** One runtime's configuration, lifecycle state and whether a request could enter its queue now. */
  modality(kind: string): { readonly configured: boolean; readonly state: string; readonly admits: boolean } {
    if (kind === "llm") {
      const snap = this.cfg.llm.snapshot()
      const configured = snap.state !== "disabled"
      return { configured, state: snap.state, admits: configured && snap.accepting && snap.waiting < snap.capacity }
    }
    const cfg = this.cfg.llm.config()
    if ((cfg.selected[kind] ?? []).length === 0 || (cfg.active[kind] ?? "") === "") {
      return { configured: false, state: "disabled", admits: false }
    }
    const svc = ({ stt: this.cfg.stt, tts: this.cfg.tts, image: this.cfg.image, video: this.cfg.video } as const)[
      kind as "stt" | "tts" | "image" | "video"
    ]
    if (svc === undefined) return { configured: true, state: "idle", admits: false } // --no-x admits nothing
    const snap = svc.snapshot()
    return { configured: true, state: snap.state, admits: snap.accepting && snap.waiting < snap.capacity }
  }

  readonly health: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const modalities: Record<string, unknown> = {}
    for (const kind of KINDS) {
      const m = this.modality(kind)
      modalities[kind] = { configured: m.configured, state: m.state }
    }
    const body: Record<string, unknown> = {
      status: "ok",
      version: Version,
      uptimeSeconds: Math.floor((Date.now() - this.started) / 1000),
      modalities
    }
    let status = 200
    if (this.stoppingFlag) {
      body["status"] = "error"
      body["error"] = "gateway_stopping"
      status = 503
    }
    if (req.method === "HEAD") {
      return HttpServerResponse.empty({ status, headers: { "content-type": "application/json; charset=utf-8" } })
    }
    return goJSON(status, body)
  })

  readonly ready: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const admitting = KINDS.filter((k) => this.modality(k).admits)
    let body: Record<string, unknown> = {
      status: "ready",
      reason: "request_admission_available",
      modalities: admitting
    }
    let status = 200
    if (this.stoppingFlag) {
      body = { status: "unready", reason: "gateway_stopping", modalities: [] }
      status = 503
    } else if (admitting.length === 0) {
      body = { status: "unready", reason: "no_request_admission", modalities: [] }
      status = 503
    }
    if (status === 200 && this.cfg.onReady !== undefined) yield* this.cfg.onReady
    if (req.method === "HEAD") return bare(status)
    return goJSON(status, body)
  })

  /** Whether some modality admits requests and the gateway is not stopping. */
  isReady(): boolean {
    if (this.stoppingFlag) return false
    return KINDS.some((k) => this.modality(k).admits)
  }

  readonly openAPI: Route = Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const { body, etag } = openAPIServed()
    const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache", etag }
    if (req.headers["if-none-match"] === etag) return HttpServerResponse.empty({ status: 304, headers })
    if (req.method === "HEAD") return HttpServerResponse.empty({ status: 200, headers })
    return HttpServerResponse.text(body, { status: 200, headers })
  })

  /** Proves this gateway's identity to a CLI that knows the instance token from the lock record. */
  readonly instance: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const o = this.cfg.root?.instance
    if (o === undefined || !instanceTokenMatches(o, headersOf(req))) return bare(404)
    const out: Record<string, unknown> = { instanceId: o.instanceId, rootHash: o.rootHash }
    const outages = this.cfg.logOutages?.() ?? []
    if (outages.length > 0) out["logOutages"] = outages // only then, so the usual answer doesn't change
    return goJSON(200, out)
  })

  /** The effective default chat model, for the local CLI's status, behind the instance token. */
  readonly defaultModel: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    if (!instanceTokenMatches(this.cfg.root?.instance, headersOf(req))) return bare(404)
    const c = yield* this.cfg.llm.defaultModel(false)
    return goJSON(200, {
      modelId: c.modelId,
      preferredModelId: c.preferred,
      reason: c.reason,
      defaults: defaultLlmList(this.cfg.llm.config())
    })
  })

  /** A chat model's context here, for the local CLI's connect, behind the instance token. */
  readonly modelContext: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | ChildProcessSpawner.ChildProcessSpawner
  > = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    if (!instanceTokenMatches(this.cfg.root?.instance, headersOf(req))) return bare(404)
    const id =
      new URLSearchParams(req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "").get("model") ?? ""
    // Only a model /v1/models lists: a catalog LLM or an import. A plan is made for any id.
    let known = this.cfg.catalog.byId(id)?.kind === "llm"
    if (!known && this.cfg.library !== undefined) {
      const e = yield* Effect.option(this.cfg.library.importedById(id))
      known = Option.isSome(e) && e.value !== undefined
    }
    if (!known) return bare(404)
    const running = this.cfg.llm.running()
    let plan = running.plan
    if (id !== running.modelId) plan = Option.getOrUndefined(yield* Effect.option(this.cfg.llm.plan(id)))
    if (id === "" || plan === undefined) return bare(404)
    return goJSON(200, { contextLength: plan.budget.effective_context })
  })

  // --- in-process requests ----------------------------------------------------------------------

  /** The most of a response an in-process call holds. */
  callLimit(): number {
    const n = this.cfg.callBodyLimit
    return n !== undefined && n > 0 ? n : MAX_RESULT
  }

  /**
   * Runs an API route in-process as the signed-in browser principal, the way /app/api forwards a
   * browser request: the same validation, permissions, admission and errors as an API client gets.
   */
  call(
    p: Principal | undefined,
    method: string,
    path: string,
    contentType: string,
    body: Uint8Array | undefined
  ): Effect.Effect<CallResult> {
    const self = this
    return Effect.gen(function* () {
      const headers: Record<string, string> = { host: "localhost", "content-length": String(body?.length ?? 0) }
      if (contentType !== "") headers["content-type"] = contentType
      const bodied = method !== "GET" && method !== "HEAD"
      const ex = newExchange({ peer: "127.0.0.1:0" })
      // The body is read as a client's is, through the exchange's taps (the audit's copy of it).
      const bytes = body ?? new Uint8Array(0)
      const stream = new ReadableStream<Uint8Array>({
        pull: (c) => {
          if (bytes.length > 0) {
            for (const t of ex.taps) t(bytes)
            c.enqueue(bytes)
          }
          c.close()
        }
      })
      const req = HttpServerRequest.fromWeb(
        new Request(INNER_ORIGIN + path, { method, headers, ...(bodied ? { body: stream, duplex: "half" } : {}) })
      ).modify({ url: path, remoteAddress: Option.some("127.0.0.1") })
      const limit = self.callLimit()
      const b = bufferConn(limit)
      yield* self.serve(b.conn, req, ex).pipe(Effect.provideService(BrowserPrincipal, p))
      if (b.over()) {
        const over = bufferConn(0)
        const rec = new Recorder(over.conn)
        const e = ApiError.upstreamFailure(
          `The response is larger than ${sizeText(limit)}, more than an in-app call can hold.`
        )
        yield* self.write(rec, req, ApiError.toResponse(e), undefined)
        return { status: over.status(), headers: over.conn.headers, body: over.body() }
      }
      return { status: b.status() === 0 ? 200 : b.status(), headers: b.conn.headers, body: b.body() }
    })
  }

  /**
   * The gateway as a detached run's inner handler: the whole of ServeHTTP for the run's request, its
   * answer read as a stream.
   */
  private runHandler(): Runs.InnerHandler {
    const self = this
    return Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const outer = yield* CurrentExchange
      const signal = req.source instanceof Request ? req.source.signal : undefined
      const ex = newExchange({ peer: outer?.peer, local: outer?.local, tls: outer?.tls ?? false, signal })
      const pc = pipeConn()
      const context = yield* Effect.context<never>()
      const fiber = Effect.runForkWith(context)(
        self.serve(pc.conn, req, ex).pipe(Effect.ensuring(Effect.sync(() => pc.end())))
      )
      yield* pc.started.pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))
      const headers: Record<string, string> = {}
      pc.conn.headers.forEach((v, k) => {
        headers[k] = v
      })
      const status = pc.status() === 0 ? 200 : pc.status()
      const cancelling = new ReadableStream<Uint8Array>({
        start: () => {},
        pull: async (c) => {
          const r = await reader.read()
          if (r.done) c.close()
          else c.enqueue(r.value)
        },
        cancel: async (reason) => {
          await reader.cancel(reason)
          Effect.runFork(Fiber.interrupt(fiber))
        }
      })
      const reader = pc.body.getReader()
      return HttpServerResponse.raw(cancelling, { status, headers })
    })
  }

  // --- lifecycle --------------------------------------------------------------------------------

  /** Makes health and readiness report the gateway is shutting down. */
  stopping(): void {
    this.stoppingFlag = true
  }

  /** Interrupts active runs (gateway_restart) and ends their event streams; ms. */
  stopRuns(waitMs: number): Effect.Effect<void> {
    return this.runs.shutdown(waitMs)
  }

  /** Lets an accepted install finish within grace, then interrupts it; ms. */
  stopManagement(graceMs: number): Effect.Effect<void> {
    return this.models.stopManagement(graceMs)
  }

  /** Writes what has been counted and not yet said: for once requests have stopped. */
  logHeldBack(): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      if (self.cfg.browser !== undefined) yield* self.cfg.browser.logHeldBack()
      const now = Date.now()
      const held = self.anonLog.drain(now)
      if (held > 0 || self.anonRefused > 0 || self.anonAdminRefused > 0) yield* self.anonymousSummary(held)
      yield* changeSummary(self.changeAudit.drain(now))
      const refused = self.refusedAudit.drain(now)
      if (refused > 0) {
        yield* logAt("warn", "Refused changes were counted rather than logged.", {
          event: "audit.refused-summary",
          held_back: refused
        })
      }
    })
  }

  /** Stops what make started: any run still going gets CLOSE_RUNS_WAIT_MS to end. Safe to call more than once. */
  close(): Effect.Effect<void> {
    return this.runs === undefined ? Effect.void : this.runs.shutdown(CLOSE_RUNS_WAIT_MS)
  }
}

/** The request's headers as the auth helpers read them. */
const headersOf = (req: HttpServerRequest.HttpServerRequest): Headers | Readonly<Record<string, string | undefined>> =>
  req.source instanceof Request ? req.source.headers : (req.headers as Readonly<Record<string, string | undefined>>)

/** methodGate answers 405, with Allow, to a method the route doesn't take. */
export const methodGate = (methods: ReadonlyArray<string>, h: Route): Route => {
  const allow = methods.join(", ")
  return Effect.flatMap(HttpServerRequest.HttpServerRequest, (req) =>
    methods.includes(req.method) ? h : Effect.succeed(ApiError.toResponse(ApiError.methodNotAllowed(allow)))
  )
}

/** The server span's parent: an incoming traceparent read with Go's rules, else a new trace. */
const spanParent = (req: HttpServerRequest.HttpServerRequest) => {
  const parent = extract(req.headers as Readonly<Record<string, string | undefined>>)
  return parent === undefined ? { root: true as const } : { parent }
}

/** A defect as Go's slog.AnyValue(v).String() writes a panic's value: an error's message, else its text. */
const panicText = (v: unknown): string => (v instanceof Error ? v.message : String(v))

/** Completes when the signal aborts. */
const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void)
    const on = () => resume(Effect.void)
    signal.addEventListener("abort", on, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", on))
  })

/** The Set-Cookie lines of a response's cookies. */
const cookieHeaders = (response: HttpServerResponse.HttpServerResponse): Array<string> => {
  const web = HttpServerResponse.toWeb(HttpServerResponse.setBody(response, HttpServerResponse.empty().body))
  return web.headers.getSetCookie()
}

/** A Root for a gateway built without one (tests): no directory. */
const emptyRoot = (): Root => new Root("")
