// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The gateway: the OpenAI-compatible API, the admin routes, the browser access layer and the mount
 * point for the UI. This file assembles it; table.ts says what it serves, handlers.ts binds the
 * routes, pipeline.ts runs a request and listener.ts puts it on a socket.
 */
import { type Context, Effect, type Scope } from "effect"
import { HttpServerRequest } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import type { Principal } from "../auth/auth.ts"
import type { AuthRequest } from "../auth/web.ts"
import { pickedBackend } from "../library/deviceBackends.ts"
import { type Machine, machineFor } from "../memory/machine.ts"
import type { Sampler } from "../obs/sampler.ts"
import { Root } from "../root/root.ts"
import * as Keys from "./admin/keys/keys.ts"
import * as Models from "./admin/models/models.ts"
import * as Records from "./admin/records/records.ts"
import { ChangeLog } from "../shared/changeLog.ts"
import type { AuditHost, Route } from "./audit.ts"
import { Access } from "./browser/browser.ts"
import type { Config } from "./config.ts"
import type { Conn, Recorder } from "./httpx/recorder.ts"
import { CurrentExchange, type Exchange, requestOf } from "./exchange.ts"
import { bindRoutes } from "./handlers.ts"
import { type BodyGuard, type Limits, withDefaults } from "./httpx/limits.ts"
import { Identity } from "./identity.ts"
import { Handler as InferHandler, type LLMRuntime } from "./infer/handler.ts"
import { reportReads } from "./infer/service.ts"
import { callInProcess, type CallResult, runHandler } from "./inprocess.ts"
import { Mux } from "./mux.ts"
import { forwardRequest, handleRequest, type Pipeline } from "./pipeline.ts"
import { RequestLog } from "./requestLog.ts"
import * as Runs from "./runs/manager.ts"
import { inferencePermission } from "./table.ts"
import { MAX_RESULT } from "./runs/runs.ts"
import { Status } from "./status.ts"
import { allowedUIRoute, routeSpecs } from "./table.ts"
import { UsageCounter } from "./usage.ts"
import { Tools } from "./tools.ts"
import { Research } from "./research.ts"
import { WebSearch } from "./websearch.ts"

export type { Config } from "./config.ts"
export { CurrentExchange, type Exchange, INNER_ORIGIN, newExchange } from "./exchange.ts"

/** How long close gives a run that is still going to end. */
export const CLOSE_RUNS_WAIT_MS = 1000
/** One short answer of a model. */
const MAX_RESEARCH_ANSWER = 1 << 20

/** Tokens a request to a chat model has room for, or 0. */
const contextOf = (llm: Config["llm"], id: string) => {
  const running = llm.running()
  if (running.modelId === id && running.plan !== undefined)
    return Effect.succeed(running.plan.budget.effective_context ?? 0)
  return llm.plan(id).pipe(
    Effect.map((plan) => plan.budget.effective_context ?? 0),
    Effect.catch(() => Effect.succeed(0))
  )
}

/** The gateway. Build it with {@link Server.make}. */
export class Server implements AuditHost {
  readonly limits: Limits
  readonly changes: ChangeLog
  readonly mux = new Mux<Route>()
  readonly identity: Identity
  readonly status: Status
  readonly access: Access
  private readonly usage: UsageCounter
  private readonly log: RequestLog
  private readonly pipeline: Pipeline
  // Set by make, once the handlers that need the gateway exist.
  runs!: Runs.Manager
  private research!: Research
  private models!: Models.Handler
  private machine!: Effect.Effect<Machine>

  private constructor(private readonly cfg: Config) {
    this.limits = withDefaults(cfg.limits ?? {})
    // The pages change some things without a route, so the library carries the log they share.
    this.changes = cfg.library?.changes ?? new ChangeLog()
    this.identity = new Identity(cfg)
    this.status = new Status(cfg)
    this.usage = new UsageCounter(cfg)
    this.log = new RequestLog(cfg, this.usage)
    this.pipeline = { noAuth: cfg.noAuth, limits: this.limits, mux: this.mux, log: this.log }
    this.access = new Access({
      handler: (r) => this.forward(r),
      store: cfg.store,
      browser: cfg.browser,
      noAuth: cfg.noAuth,
      pages: cfg.loginPages,
      rootDir: cfg.root?.dir ?? "",
      allowed: allowedUIRoute,
      caller: (r) =>
        Effect.provideService(this.principal, HttpServerRequest.HttpServerRequest, requestOf(r, undefined)),
      lookupFailed: (_r, err) => this.identity.lookupFailed(err)
    })
  }

  /**
   * Builds a gateway: its handlers, its routes, the runs (read back from the previous gateway's
   * checkpoints) and the model management state. Runs and installs stop when the scope closes.
   */
  static make(cfg: Config): Effect.Effect<Server, never, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> {
    return Effect.gen(function* () {
      const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
      const server = new Server(cfg)
      yield* server.assemble(context)
      yield* Effect.addFinalizer(() => server.close())
      return server
    })
  }

  private assemble(context: Context.Context<ChildProcessSpawner.ChildProcessSpawner>) {
    const self = this
    const cfg = this.cfg
    return Effect.gen(function* () {
      // A listing asks once for every model, and reading the GPU starts a program.
      const gpu = yield* Effect.cachedWithTTL(cfg.gpu ?? Effect.succeed(undefined), "1 minute")
      self.machine = Effect.map(gpu, (g) => {
        const { library, llm, memory } = cfg
        const backendOf = library && pickedBackend(library.registry, library.host())
        return machineFor(memory.host, memory.system, llm.chatSettings(), g?.totalBytes, backendOf)
      })
      const infer = self.inferHandler(context)
      const records = self.recordsHandler()
      const keys = new Keys.Handler({
        store: cfg.store,
        rootDir: cfg.root?.dir ?? "",
        llm: cfg.llm,
        browser: cfg.browser,
        caller: self.principal
      })
      self.models = yield* Models.Handler.make({
        store: cfg.store,
        root: cfg.root ?? new Root(""),
        catalog: cfg.catalog,
        placement: cfg.placement,
        memory: cfg.memory,
        machine: self.machine,
        runtimes: { llm: cfg.llm, stt: cfg.stt, tts: cfg.tts, image: cfg.image, video: cfg.video },
        library: cfg.library,
        overrides: cfg.overrides,
        caller: self.principal,
        localCli: self.localCLI,
        auditActor: self.auditActor,
        importedTask: (id) => self.usage.importedTask(id),
        changes: self.changes,
        reportReads,
        admissionApi: (id) => Effect.provideContext(records.admissionAPI(id), context),
        unloadWaitMs: cfg.unloadWaitMs
      })
      self.runs = yield* Runs.make({
        handler: runHandler(self.pipeline),
        owner: self.identity.runOwner,
        permitted: (target) => self.identity.holds(inferencePermission(target)),
        dir: cfg.runsDir ?? (cfg.root === undefined ? "" : `${cfg.root.dir}/runs`),
        maxHeld: cfg.runMemoryLimit,
        maxHeldTotal: cfg.runsMemoryLimit,
        maxDuration: cfg.runMaxDurationMs
      })
      self.research = yield* Research.make({
        store: cfg.store,
        owner: self.identity.runOwner,
        holds: (permission) => self.identity.holds(permission),
        still: (as, permissions) => self.identity.still(as, permissions),
        chat: (as, body) =>
          callInProcess(
            self.pipeline,
            MAX_RESEARCH_ANSWER,
            as,
            "POST",
            "/v1/chat/completions",
            "application/json",
            body
          ),
        context: (id) => contextOf(cfg.llm, id),
        dir: cfg.root === undefined ? "" : `${cfg.root.dir}/research`,
        ...cfg.research
      })
      const bind = bindRoutes({
        cfg,
        identity: self.identity,
        status: self.status,
        infer,
        access: self.access,
        keys,
        records,
        models: self.models,
        tools: new Tools({ store: cfg.store, caller: self.principal }),
        webSearch: new WebSearch({
          store: cfg.store,
          rootDir: cfg.root?.dir ?? "",
          caller: self.principal,
          audit: self
        }),
        research: self.research,
        runs: self.runs,
        audit: self,
        withSpawner: (route) => Effect.provideContext(route, context) as Route
      })
      for (const rt of routeSpecs(cfg.ui !== undefined)) self.mux.handle(rt.pattern, bind(rt))
    })
  }

  private inferHandler(context: Context.Context<ChildProcessSpawner.ChildProcessSpawner>): InferHandler {
    const cfg = this.cfg
    const llm = cfg.llm
    const runtime: LLMRuntime = {
      config: () => llm.config(),
      running: () => llm.running(),
      plan: (id) => llm.plan(id),
      resolve: (model) => Effect.provideContext(llm.resolve(model), context),
      acquire: (id) => llm.acquire(id),
      usedTools: (id) => llm.usedTools(id)
    }
    return new InferHandler({
      store: cfg.store,
      modelsDir: (kind) => (cfg.root === undefined ? "" : cfg.root.modelsDir(kind)),
      catalog: cfg.catalog,
      machine: this.machine,
      runtimes: { llm: runtime, stt: cfg.stt, tts: cfg.tts, image: cfg.image, video: cfg.video },
      otel: cfg.otel ?? false,
      noAuth: cfg.noAuth,
      library: cfg.library,
      voices: cfg.voices,
      speechBusyForMs: cfg.speechBusyForMs,
      relayBodyLimit: cfg.relayBodyLimit,
      streamIdleLimitMs: cfg.streamIdleLimitMs,
      videoJobs: cfg.videoJobs,
      recordVideoJob: (p, model, status, durationMs) => this.usage.videoJob(p, model, status, durationMs),
      importedTask: (id) => this.usage.importedTask(id),
      reportReads
    })
  }

  private recordsHandler(): Records.Handler {
    const cfg = this.cfg
    return new Records.Handler({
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
      usagePrincipal: (p) => this.usage.principal(p),
      activeRuns: () => (this.runs?.activeCount() ?? 0) + (this.research?.activeCount() ?? 0),
      unmatched: this.identity.unmatched,
      ...(cfg.hostname === undefined ? {} : { hostname: cfg.hostname })
    })
  }

  /** Every registered pattern, in order. */
  get routes(): ReadonlyArray<string> {
    return this.mux.patterns
  }

  get principal() {
    return this.identity.principal
  }

  get localCLI() {
    return this.identity.localCLI
  }

  get auditActor() {
    return this.identity.auditActor
  }

  get anonLog(): Sampler {
    return this.log.anonLog
  }

  set anonLog(sampler: Sampler) {
    this.log.anonLog = sampler
  }

  guard(permission: string, next: Route): Route {
    return this.identity.guard(permission, next)
  }

  knownModel(id: string): boolean {
    return this.cfg.catalog.byId(id) !== undefined
  }

  countAnonymousAdminRefusal(): void {
    this.log.anonAdminRefused++
  }

  tapBody(tap: (chunk: Uint8Array) => void): Effect.Effect<() => void> {
    return Effect.map(CurrentExchange, (ex) => {
      if (ex === undefined) return () => {}
      ex.taps.add(tap)
      return () => ex.taps.delete(tap)
    })
  }

  /** See {@link handleRequest}. */
  serve(conn: Conn, req: HttpServerRequest.HttpServerRequest, ex: Exchange, guard?: BodyGuard | undefined) {
    return handleRequest(this.pipeline, conn, req, ex, guard)
  }

  forward(r: AuthRequest): Effect.Effect<Response> {
    return Effect.flatMap(CurrentExchange, (ex) => forwardRequest(this.mux, requestOf(r, ex?.signal)))
  }

  /** See {@link callInProcess}. */
  call(
    p: Principal | undefined,
    method: string,
    path: string,
    contentType: string,
    body: Uint8Array | undefined
  ): Effect.Effect<CallResult> {
    const asked = this.cfg.callBodyLimit
    const limit = asked !== undefined && asked > 0 ? asked : MAX_RESULT
    return callInProcess(this.pipeline, limit, p, method, path, contentType, body)
  }

  usagePrincipal(p: Principal | undefined) {
    return this.usage.principal(p)
  }

  recordUsage(rec: Recorder, label: string, status: number, durationMs: number): Effect.Effect<void> {
    return this.usage.request(rec, label, status, durationMs)
  }

  isReady(): boolean {
    return this.status.isReady()
  }

  /** Makes health and readiness report the gateway is shutting down. */
  stopping(): void {
    this.status.stopping = true
  }

  /** Interrupts active runs and research, and ends the runs' event streams. */
  stopRuns(waitMs: number): Effect.Effect<void> {
    return Effect.andThen(this.research.shutdown(waitMs), this.runs.shutdown(waitMs))
  }

  /** Lets an accepted install finish within grace, then interrupts it. */
  stopManagement(graceMs: number): Effect.Effect<void> {
    return this.models.stopManagement(graceMs)
  }

  /** Writes what has been counted and not yet said: for once requests have stopped. */
  logHeldBack(): Effect.Effect<void> {
    const self = this
    return Effect.gen(function* () {
      if (self.cfg.browser !== undefined) yield* self.cfg.browser.logHeldBack()
      yield* self.access.localRefusals.logHeldBack()
      yield* self.log.logHeldBack()
      yield* self.changes.drain()
    })
  }

  /** Ends any run still going. Safe to call more than once. */
  close(): Effect.Effect<void> {
    return this.runs === undefined ? Effect.void : this.stopRuns(CLOSE_RUNS_WAIT_MS)
  }
}
