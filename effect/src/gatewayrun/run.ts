// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `serve` (internal/gatewayrun's Run): takes the root's lock, sweeps what an earlier gateway left
 * running, opens the event log and OTLP, builds the memory controller, the model library, the LLM
 * manager and the media services, browser access, usage, the update check and the web UI, and serves
 * the gateway (src/gateway/server.ts) behind the connection caps until it is told to stop.
 *
 * Stopping goes in Go's order, one thing at a time, inside the 15 s a service manager allows: health
 * turns 503, loads in flight end, runs end as interrupted, the feed and pressure monitors stop, the
 * listener drains for what is left of 9 s, video jobs stop, an accepted install gets 3 s, imports
 * 3 s, then every runtime closes and the held-back log lines are written. At 12 s every backend is
 * killed; at 13.5 s the process exits.
 */
import { BunServices } from "@effect/platform-bun"
import { Config, Context, Data, Deferred, Duration, Effect, Fiber, Layer, Option, Redacted, Schedule } from "effect"
import { join } from "node:path"
import { Resolver } from "../auth/auth.ts"
import { loadAccess } from "../auth/access.ts"
import { Browser } from "../auth/browser.ts"
import { firstRunLink, nameBindingIssuers } from "../auth/start.ts"
import { clearMagicLinks } from "../auth/users.ts"
import { probeAccelerators } from "../backends/host.ts"
import { make as makeAudit } from "../audit/audit.ts"
import { FEED_CHECK_INTERVAL, loadRoot } from "../catalog/feed.ts"
import { makeFeedCheck } from "../catalog/scheduler.ts"
import { recordActive } from "../conf/active.ts"
import { DocumentError, ineligible } from "../conf/conf.ts"
import { applyEnv } from "../conf/env.ts"
import * as GatewayConfig from "../conf/GatewayConfig.ts"
import { openFileLimit } from "../gateway/filelimit.ts"
import { listen } from "../gateway/listener.ts"
import { storedPlacement } from "../gateway/admin/models/models.ts"
import { Server } from "../gateway/server.ts"
import { byId } from "../install/byid.ts"
import { serveInitialization } from "../lease/lease.ts"
import { open as openLibrary } from "../library/library.ts"
import { Controller } from "../memory/controller.ts"
import { GIB } from "../memory/estimate.ts"
import { GPUPool } from "../memory/gpupool.ts"
import { type HostProvider, LAB_HOST_ENV, makeHostProvider, probeGpuWorkingSet } from "../memory/host.ts"
import { capForFileLimit, type ConnLimits, DefaultConnLimits } from "../netlimit/netlimit.ts"
import { NoAuthRefusal, noAuthHost, noAuthListener } from "../netguard/noauth.ts"
import { checkRootFiles, clearStartRefusal, logStartRefusal, recordStartRefusal } from "../obs/rootfiles.ts"
import { boundServiceStderr } from "../obs/stderr.ts"
import * as Telemetry from "../obs/Telemetry.ts"
import { RESERVE_BYTES } from "../placement/placement.ts"
import { canonicalOrSelf } from "../root/canonical.ts"
import { lockScoped } from "../root/lock.ts"
import { tightenPermissions } from "../root/permissions.ts"
import { Root } from "../root/root.ts"
import { resolveBinary } from "../runtime/binaries.ts"
import { hostPlacement } from "../runtime/hostPlacement.ts"
import { LLM, llmDeps } from "../runtime/llm.ts"
import { failure, type RuntimeFailure } from "../runtime/errors.ts"
import { MEDIA_DEFAULT_PORTS, portInBlock } from "../runtime/ports.ts"
import { PressureMonitor } from "../runtime/pressure.ts"
import { IdleRecovery } from "../runtime/recovery.ts"
import { Service, serviceDeps } from "../runtime/service.ts"
import { speechMarking } from "../runtime/speech.ts"
import { killAllBackends } from "../runtime/process.ts"
import { sweepBackends } from "../runtime/survivors.ts"
import { UnsafeFileError } from "../safefile/safefile.ts"
import { acknowledgeStatic, type Config as StoreConfig, KINDS, loadConfig } from "../store/config.ts"
import { MAX_CONNECTIONS_KEY, MAX_CONNECTIONS_PER_IP_KEY } from "../store/goschema.ts"
import * as Store from "../store/store.ts"
import { Checker } from "../upgrade/check.ts"
import { defaultSource } from "../upgrade/upgrade.ts"
import { Recorder as UsageRecorder } from "../usage/usage.ts"
import { get as buildInfo, releaseBuild, Version } from "../version/version.ts"
import { make as makeVoices, stamp as voiceStamp } from "../voices/voices.ts"
import { stylesheetURL } from "../web/core.ts"
import { makeUI } from "../web/ui.ts"
import { newVideoJobs } from "./video.ts"

export interface ServeOptions extends GatewayConfig.ServeFlags {
  /** The least severe event logged, as an slog level (`--log-level`). */
  readonly logLevel?: number | undefined
  /**
   * Prepares the root before the run opens it (Go's Opener, cmd/localbase's openEnv): the command line
   * creates the root and writes a first configuration on a fresh one. Its failure is the run's.
   */
  readonly open?: Effect.Effect<void, OpenFailed> | undefined
  /** Print the events on stderr as well (false: `--json`). */
  readonly eventsToStderr?: boolean | undefined
  /** Connection caps; undefined takes the saved setting, else the default. */
  readonly maxConnections?: number | undefined
  readonly maxConnectionsPerIp?: number | undefined
  /** What was asked of each media runtime (stt, tts, image, video); one left out is on, where configured. */
  readonly media?: Readonly<Record<string, MediaOptions>> | undefined
  /** Serve even as root (`--allow-root`). */
  readonly allowRoot?: boolean | undefined
  /** Download selected models that are missing (`--install-missing`, or the configuration says to). */
  readonly installMissing?: boolean | undefined
  /** Start models despite memory warnings (`--bypass-memory-check`). */
  readonly bypassMemoryCheck?: boolean | undefined
  /** Bounds on detached chat runs, in bytes; undefined for the defaults. */
  readonly runMemoryLimit?: number | undefined
  readonly runsMemoryLimit?: number | undefined
  /** Told how the run goes, for the command line's output. */
  readonly reporter?: Reporter | undefined
  /** The user the run is as (tests); undefined is process.geteuid. */
  readonly effectiveUid?: (() => number) | undefined
  /** Runs once the run listens for stop signals (tests), so a test can stop it then. */
  readonly afterSignals?: (() => void) | undefined
  /** Runs when the stop begins (tests); undefined is labStopStuck. */
  readonly stopStuck?: Effect.Effect<void> | undefined
}

/** What was asked of one media runtime: off, or a host and port (0 or undefined: the port block's, else the usual one). */
export interface MediaOptions {
  readonly off?: boolean | undefined
  readonly host?: string | undefined
  readonly port?: number | undefined
}

/** Go's gatewayrun.Reporter: the command line's output as the run goes. */
export interface Reporter {
  /** Once, before anything starts: the run's output comes as it happens. */
  readonly streaming?: (() => void) | undefined
  /** Once the gateway listens: its address, which kinds are enabled, and the first-run sign-in link ("" for none). */
  readonly started: (baseURL: string, enabled: Readonly<Record<string, boolean>>, loginLink: string) => void
  /** After a stop that went as asked. */
  readonly stopped: () => void
}

/** A refusal of what the run was asked for, in its own words: the command line answers it as bad input (exit 2). */
export class BadInput extends Data.TaggedError("BadInput")<{ readonly message: string }> {}

/** What the run's opener (ServeOptions.open) failed with, as it said it. */
export class OpenFailed extends Data.TaggedError("OpenFailed")<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

/**
 * The listener failed after it started serving (Go: Serve returned an error other than
 * ErrServerClosed): the run stops in order and fails with "listener failed: …" (exit 1).
 */
export class ListenerFailed extends Data.TaggedError("ListenerFailed")<{ readonly cause: unknown }> {
  override get message(): string {
    return "listener failed: " + (this.cause instanceof Error ? this.cause.message : String(this.cause))
  }
}

/** What a served gateway gives its run: the wait for a failed listener. */
export class Serving extends Context.Service<
  Serving,
  {
    /** Fails once the listener has failed and the failure was logged; never succeeds. */
    readonly failed: Effect.Effect<never, ListenerFailed>
  }
>()("localbase/gatewayrun/Serving") {}

/** What the run tells the gateway, and the gateway the run, about a stop. */
export interface StopHooks {
  /** The signal that stopped the run, as Go names it, for the stopping line ("" when it was stopped otherwise). */
  readonly signal?: (() => string) | undefined
  /** Called when the stop on a signal begins: a second signal then ends the process at once. */
  readonly begins?: (() => void) | undefined
}

/** Why the run won't go ahead as root. */
export const ROOT_REFUSAL =
  "Refusing to serve as root: a gateway runs the backends it downloads and reads model files from anywhere, and all of that would run as root. Run it as an ordinary user, or pass --allow-root in a container that holds nothing else."

/** badNoAuth: a --no-auth refusal is bad input, in its own words. */
const badNoAuth = <A, E, R>(e: Effect.Effect<A, E, R>) =>
  e.pipe(
    Effect.catchIf(
      (err): err is E & NoAuthRefusal => err instanceof NoAuthRefusal,
      (r) => Effect.fail(new BadInput({ message: r.message }))
    )
  )

/** When stopping must be done by (ms from the stop): drain, kill every backend, exit. */
export const STOP_DRAIN_FOR_MS = 9_000
export const STOP_KILL_AT_MS = 12_000
export const STOP_EXIT_AT_MS = 13_500

/** An error's text as Go's err.Error() gives it: a tagged error's message, without the tag String() adds. */
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const env = (name: string) => Config.String(name).pipe(Config.withDefault(""))

/** The connection caps: the one asked for, else the saved value, else the default, fitted under the file limit. */
export const connectionLimits = (
  asked: { readonly global?: number | undefined; readonly perIp?: number | undefined },
  saved: (key: string) => Effect.Effect<string | undefined, unknown>,
  fileLimit: number | undefined
): Effect.Effect<ConnLimits> =>
  Effect.gen(function* () {
    const resolve = (n: number | undefined, key: string, fallback: number) =>
      n !== undefined
        ? Effect.succeed(n)
        : saved(key).pipe(
            Effect.map((v) => (v !== undefined && /^[+-]?\d+$/.test(v) && Number(v) >= 0 ? Number(v) : fallback)),
            Effect.orElseSucceed(() => fallback)
          )
    let global = yield* resolve(asked.global, MAX_CONNECTIONS_KEY, DefaultConnLimits.global)
    const perIp = yield* resolve(asked.perIp, MAX_CONNECTIONS_PER_IP_KEY, DefaultConnLimits.perIp)
    if (fileLimit !== undefined) global = capForFileLimit(global, fileLimit)
    return { global, perIp }
  })

/** firstRunLinkAllowed: a service-managed gateway never prints one, since its captured stderr must never hold a link. */
export const firstRunLinkAllowed = (noAuth: boolean, browserEnabled: boolean, serviceToken: string): boolean =>
  !noAuth && !browserEnabled && serviceToken === ""

/**
 * runningOverrides puts back what only this process has when a saved configuration is published:
 * the environment and --llm-host, as serve applied them when it started. The environment was checked
 * then, so a failure here means it changed: it is logged, and leaves that value saved.
 */
export const runningOverrides =
  (llmHost: string) =>
  (c: StoreConfig): Effect.Effect<void> =>
    applyEnv(c).pipe(
      Effect.catch((err) =>
        Effect.logWarning("Could not apply the environment to the running configuration.").pipe(
          Effect.annotateLogs({ event: "config.override-failed", error: err.message })
        )
      ),
      Effect.andThen(
        Effect.sync(() => {
          if (llmHost !== "") c.host = llmHost
        })
      )
    )

/** Go's probeGPU: the GPU limit from Metal once the managed llama-server exists, logged the first time. */
const gpuProbe = (host: HostProvider, runtimesDir: string) => {
  let logged = false
  return Effect.suspend(() => {
    const bin = resolveBinary(runtimesDir, "llama-server")
    if (typeof bin !== "string") return Effect.void
    return probeGpuWorkingSet(host, bin).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.flatMap((v) => {
        if (v._tag === "None" || v.value === undefined || logged) return Effect.void
        logged = true
        return Effect.logInfo("Read the GPU memory limit from Metal.").pipe(
          Effect.annotateLogs({ event: "memory.gpu-limit", gpu_limit_bytes: v.value, source: "metal" })
        )
      }),
      Effect.ignore
    )
  })
}

/** The refusal to serve as root without --allow-root, before the root is opened. */
export const rootRefusal = (options: ServeOptions): BadInput | undefined => {
  const uid = options.effectiveUid?.() ?? process.geteuid?.() ?? -1
  return uid === 0 && options.allowRoot !== true ? new BadInput({ message: ROOT_REFUSAL }) : undefined
}

/**
 * What comes before the event log opens: the root's own files (a planted link must not redirect a
 * log), and the bound on a service's captured stderr.
 */
export const preflight = Effect.fn("gateway.preflight")(function* (rootDir: string) {
  const problems = yield* checkRootFiles(rootDir)
  const first = problems[0]
  if (first !== undefined) {
    // A service manager retries this: the event is once per cause, and stderr (the error) says it every time.
    if (yield* recordStartRefusal(rootDir, first, new Date()))
      yield* logStartRefusal(rootDir, join(rootDir, "logs"), first)
    return yield* first
  }
  yield* clearStartRefusal(rootDir)
  if ((yield* env("LOCALBASE_SERVICE_TOKEN")) !== "") {
    // launchd never rotates the capture; only an unsafe file stops the start.
    yield* boundServiceStderr(rootDir).pipe(
      Effect.catch((err) => (err instanceof UnsafeFileError ? Effect.fail(err) : Effect.void))
    )
  }
})

/** Go's installer: the --install-missing hook, undefined without consent (the runtime answers 409 then). */
export const installer = (
  allowed: boolean,
  deps: Parameters<typeof byId>[0]
): ((id: string) => Effect.Effect<void, RuntimeFailure>) | undefined => {
  if (!allowed) return undefined
  return (id) =>
    Effect.gen(function* () {
      yield* Effect.logInfo(`Installing selected model ${id}.`).pipe(
        Effect.annotateLogs({ event: "models.install-started", model_id: id })
      )
      let completed = false
      yield* byId(deps, id, (ev) => {
        if (ev.kind === "completed") completed = true
      }).pipe(
        Effect.tapError((err) =>
          Effect.logError(`Selected model ${id} installation failed.`).pipe(
            Effect.annotateLogs({ event: "models.install-failed", model_id: id, error: err.message })
          )
        ),
        Effect.mapError((err) => failure(err.message))
      )
      if (completed) {
        yield* Effect.logInfo(`Selected model ${id} installation completed.`).pipe(
          Effect.annotateLogs({ event: "models.install-completed", model_id: id })
        )
      }
    })
}

/** The gateway, served until the scope closes (SIGINT/SIGTERM through BunRuntime.runMain). */
const serve = (options: ServeOptions, hooks: StopHooks) =>
  Effect.gen(function* () {
    const settings = yield* GatewayConfig.GatewayConfig
    const st = yield* Store.Service
    const eventLog = yield* Telemetry.EventLog
    const rootDir = yield* canonicalOrSelf(settings.paths.root)
    const r = new Root(rootDir)
    const serviceId = yield* env("LOCALBASE_SERVICE_ID")
    const serviceToken = yield* env("LOCALBASE_SERVICE_TOKEN")
    // What the timers and callbacks below run with: this run's logger and services.
    const services = yield* Effect.context<never>()
    const failedPrivate: Array<readonly [string, unknown]> = []
    const tightened = tightenPermissions(r.dir, (path, err) => failedPrivate.push([path, err]))
    for (const [path, err] of failedPrivate) {
      yield* Effect.logWarning("Could not make a file private.").pipe(
        Effect.annotateLogs({
          event: "root.permissions-failed",
          path,
          error: errorText(err)
        })
      )
    }
    if (tightened > 0) {
      yield* Effect.logInfo("Made existing files private.").pipe(
        Effect.annotateLogs({ event: "root.permissions-tightened", count: tightened })
      )
    }
    const noAuth = !settings.auth.enabled
    if (noAuth) yield* badNoAuth(noAuthHost(settings.host))
    // Hold the operation lease (or claim the one a service start handed off) until this process owns
    // the gateway lock.
    const initLease = yield* serveInitialization(r.dir, serviceToken)
    yield* lockScoped(r, settings.host, settings.port, serviceId, serviceToken).pipe(Effect.ensuring(initLease.release))
    // With the root's lock held, whatever an earlier gateway left running is not serving anyone:
    // it goes before this one starts backends on the same ports.
    yield* sweepBackends(r.dir)
    const cat = yield* loadRoot(r.dir)
    for (const d of cat.diagnostics) {
      yield* Effect.logWarning("Skipped a catalog file: " + d.message).pipe(
        Effect.annotateLogs({ event: "catalog.entry-skipped", path: d.path })
      )
    }
    // The saved configuration with the LOCALBASE_* overrides (Go's conf.ApplyEnv on the opened config)
    // and --llm-host: what the LLM manager and the media services run with.
    const stored = yield* loadConfig(st.sql)
    yield* applyEnv(stored).pipe(Effect.mapError((e) => new BadInput({ message: e.message })))
    const llmHostFlag = options.llmHost ?? ""
    if (llmHostFlag !== "") stored.host = llmHostFlag
    const lab = releaseBuild() ? undefined : process.env[LAB_HOST_ENV]
    const host = yield* makeHostProvider(lab)
    const memory = yield* Controller.make(
      host,
      { percent: stored.systemReserve.percent, minimumGB: stored.systemReserve.minimumGb },
      options.bypassMemoryCheck === true
    )
    const memoryGB = Math.floor(host.topology().systemCapacity / GIB + 0.5)
    const probeGPU = gpuProbe(host, r.runtimesDir)
    yield* Effect.forkScoped(probeGPU)
    const lib = yield* openLibrary(r, st, cat, yield* probeAccelerators({}))
    for (const d of lib.registry.skipped()) {
      yield* Effect.logWarning("Skipped a custom backend definition: " + d).pipe(
        Effect.annotateLogs({ event: "backend.definition-skipped" })
      )
    }
    const installMissing = options.installMissing === true || stored.installMissingModels
    const install = installer(installMissing, {
      catalog: cat,
      root: r,
      store: st,
      started: stored,
      ineligible: (s) => ineligible(s, stored.allowExperimental)
    })
    const selectionKey = (modelId: string) => lib.selectionKey(modelId)
    const recovery = new IdleRecovery(memory)
    const placement = yield* hostPlacement({ store: st, deviceId: lib.deviceId, memory })
    const gpuPool = yield* GPUPool.make(RESERVE_BYTES)
    const cfg: StoreConfig = structuredClone(stored)
    let llm: LLM | undefined
    // A switch to another configured model makes it the active one, as in TS.
    const activate = (kind: string, modelId: string): Effect.Effect<void> =>
      llm === undefined
        ? Effect.void
        : recordActive(r.dir, st.sql, llm, kind, modelId).pipe(
            Effect.catch((err) =>
              Effect.logWarning(`Could not record the active ${kind} model.`).pipe(
                Effect.annotateLogs({ event: "config.save-failed", error: errorText(err) })
              )
            )
          )
    const theLLM = yield* LLM.make(
      llmDeps({
        root: r.dir,
        modelsDir: r.modelsDir("llm"),
        runtimesDir: r.runtimesDir,
        store: st,
        catalog: cat,
        memory,
        memoryGB,
        ctxOverride: options.ctxSize ?? 0,
        // --llm-port, else the port block's (Go's serveOptions); 0 is the configured port.
        portOverride: options.llmPort ?? portInBlock(options.runtimePortBase ?? 0, "llm", 0),
        modelFileOverride: settings.llmModelFile ?? "",
        queueCapacity: settings.queue.capacity,
        queueTimeoutMs: settings.queue.timeoutMs,
        binary: settings.llamaServer ?? "",
        beforeSwitch: probeGPU,
        gate: lib.gate(),
        selectionKey,
        ...(install !== undefined ? { install } : {}),
        activate,
        recovery,
        placement,
        gpuPool
      }),
      cfg
    )
    llm = theLLM
    recovery.add(theLLM)
    lib.installMissing = installMissing
    lib.hfToken = () => theLLM.config().hfToken
    // The media modalities: one supervised backend each, through the selection.
    const binaries: Record<string, string> = {
      "whisper-server": process.env["LOCALBASE_WHISPER_SERVER"] ?? "",
      "tts-server": process.env["LOCALBASE_TTS_SERVER"] ?? "",
      crispasr: process.env["LOCALBASE_CRISPASR"] ?? "",
      "sd-server": process.env["LOCALBASE_SD_SERVER"] ?? ""
    }
    const portBase = options.runtimePortBase ?? 0
    const hostPort = (name: string, host: string, port: number): readonly [string, number] => {
      const m = options.media?.[name]
      const h = m?.host !== undefined && m.host !== "" ? m.host : host
      if (m?.port !== undefined && m.port !== 0) return [h, m.port]
      return [h, portInBlock(portBase, name, port)]
    }
    const service = (modality: string, task: string, configuredHost: string, configuredPort: number) => {
      if (options.media?.[modality]?.off === true) return Effect.succeed(undefined)
      const [host, port] = hostPort(modality, configuredHost, configuredPort)
      return Service.make(
        serviceDeps({
          modality,
          catalog: cat,
          store: st,
          memory,
          config: () => theLLM.config(),
          gate: lib.gateFor(task),
          selectionKey,
          ...(install !== undefined ? { install } : {}),
          runtimesDir: r.runtimesDir,
          modelsDir: r.modelsDir(modality),
          rootDir: r.dir,
          cacheDir: join(r.dir, "cache"),
          host,
          port,
          binaries,
          queueCapacity: settings.queue.capacity,
          queueTimeoutMs: settings.queue.timeoutMs,
          activate,
          recovery,
          ...(modality === "tts"
            ? {
                // A changed voice set or marking setting restarts the speech server.
                extraKey: () => Effect.zipWith(voiceStamp(st), speechMarking(st), (s, m) => `${s}|marking=${m}`)
              }
            : {})
        })
      )
    }
    const stt = yield* service("stt", "transcription", stored.sttHost, stored.sttPort)
    const tts = yield* service("tts", "speech", "127.0.0.1", MEDIA_DEFAULT_PORTS["tts"] ?? 8092)
    const image = yield* service("image", "image", "127.0.0.1", MEDIA_DEFAULT_PORTS["image"] ?? 8090)
    const video = yield* service("video", "video", "127.0.0.1", MEDIA_DEFAULT_PORTS["video"] ?? 8091)
    const media = [stt, tts, image, video].filter((s): s is Service => s !== undefined)
    for (const s of media) recovery.add(s)
    const videoJobs = video === undefined ? undefined : yield* newVideoJobs(video, r)

    const access = yield* loadAccess(r.dir)
    if (!noAuth) yield* nameBindingIssuers(st, access)
    const browser = new Browser(st, r.dir, access)
    browser.stylesheet = stylesheetURL() // its sign-in pages link the app's style sheet
    if (browser.hasMagicLink() === undefined) {
      yield* clearMagicLinks(st).pipe(
        Effect.catch((err) =>
          Effect.logWarning("Could not clear pending magic links.").pipe(
            Effect.annotateLogs({ event: "auth.magic-links-clear-failed", error: errorText(err) })
          )
        )
      )
    }
    // GitHub OAuth was dropped (DESIGN §11): a registration of it stays in the file for a rollback, and offers no sign-in.
    for (const reg of access?.provider.registrations ?? []) {
      if (reg.kind === "github-oauth") {
        yield* Effect.logWarning(`GitHub sign-in (${reg.id}) is not supported by this version and is ignored.`).pipe(
          Effect.annotateLogs({ event: "auth.registration-ignored" })
        )
      }
    }
    const envKey = Option.match(settings.environmentKey, { onNone: () => "", onSome: Redacted.value })
    const resolver = new Resolver(st.sql, envKey, settings.auth.mode)
    const voices = makeVoices(st, r.dir)
    let listenAddr = `${settings.host}:${settings.port}`
    // The UI asks the gateway who the caller is and calls its API; it reaches the gateway through gw,
    // which is assigned before the listener opens, so no request finds it unset.
    let gw: Server | undefined
    const ui = makeUI({
      store: st,
      catalog: cat,
      llm: theLLM,
      memory,
      noAuth,
      rootDir: r.dir,
      principal: (ar) =>
        gw === undefined ? Effect.succeed(undefined) : Effect.map(gw.access.principal(ar), (b) => b?.principal),
      signInEnabled: browser.enabled(),
      logoutURL: browser.cloudflareLogout(),
      library: lib,
      call: (p, method, path, ct, body) =>
        gw === undefined
          ? Effect.succeed({ status: 503, headers: new Headers(), body: new Uint8Array() })
          : gw.call(p, method, path, ct, body),
      voices: () => voices.list(),
      listenAddr: () => listenAddr
    })
    // Usage never stops the gateway: without it, nothing is counted.
    const usage = yield* UsageRecorder.make(st).pipe(
      Effect.tapError((err) =>
        Effect.logWarning("Usage totals are off: could not read their settings.").pipe(
          Effect.annotateLogs({ event: "usage.start-failed", error: errorText(err) })
        )
      ),
      Effect.option,
      Effect.map(Option.getOrUndefined)
    )
    // The stop's kill and give-up timers, set when the stop begins. They are cleared only after the
    // usage recorder's last flush (the finalizer added just after this one runs first), so that flush
    // is inside the deadline too, as Go's deferred stopUsage runs before its deferred timer stops.
    const stopTimers: Array<ReturnType<typeof setTimeout>> = []
    yield* Effect.addFinalizer(() => Effect.sync(() => stopTimers.splice(0).forEach(clearTimeout)))
    // In the run's scope: its last flush is one of the last finalizers, after the stop below has
    // drained the requests and the jobs it counts (Go's deferred stopUsage).
    if (usage !== undefined) yield* usage.start
    // The daily check is off by default, and this makes no request unless it is on.
    const updates = new Checker(st, yield* defaultSource, Version, releaseBuild())
    yield* Effect.forkScoped(updates.start)
    // A managed gateway that is ready acknowledges the static settings it started with.
    const started: StoreConfig = {
      ...stored,
      gatewayHost: settings.host,
      gatewayPort: settings.port
    }
    const onReady =
      serviceId !== "" && serviceToken !== ""
        ? acknowledgeStatic(st.sql, started).pipe(
            Effect.catch((err) =>
              Effect.logWarning("Could not acknowledge the startup configuration.").pipe(
                Effect.annotateLogs({ event: "config.acknowledge-failed", error: errorText(err) })
              )
            )
          )
        : undefined
    const server = yield* Server.make({
      store: st,
      catalog: cat,
      resolver,
      llm: theLLM,
      stt,
      tts,
      image,
      video,
      videoJobs,
      noAuth,
      memoryGB,
      root: r,
      runMemoryLimit: options.runMemoryLimit,
      runsMemoryLimit: options.runsMemoryLimit,
      memory,
      browser,
      library: lib,
      voices,
      onReady,
      otel: settings.otel.tracesEndpoint !== "",
      usage,
      updates,
      ui: ui.handle,
      loginPages: ui.ui,
      overrides: (c) => Effect.runSyncWith(services)(runningOverrides(llmHostFlag)(c)),
      logOutages: () => eventLog.sink.outages(),
      placement: storedPlacement(st, lib.deviceId)
    })
    gw = server
    const limits = yield* connectionLimits(
      { global: options.maxConnections, perIp: options.maxConnectionsPerIp },
      (key) => st.setting(key),
      openFileLimit()
    )
    const listening = yield* listen(server, { host: settings.host, port: settings.port, connLimits: limits })
    listenAddr = listening.address
    if (noAuth) {
      const refused = noAuthListener(listening.bound)
      if (refused !== undefined) {
        yield* listening.shutdown(0)
        return yield* new BadInput({ message: refused.message })
      }
    }

    // Memory pressure: constrained stops idle runtimes; critical stops them all.
    // A check in flight is not cut: the stop waits for it to settle (Go's <-feedDone).
    const feed = yield* Effect.forkDetach(
      Effect.uninterruptible(makeFeedCheck(r.dir, cat)).pipe(
        Effect.repeat(Schedule.spaced(Duration.millis(FEED_CHECK_INTERVAL))),
        Effect.asVoid,
        Effect.withSpan("catalog.feedScheduler")
      )
    )
    const monitor = new PressureMonitor(memory, recovery)
    if (videoJobs !== undefined) monitor.failVideo = Effect.ignore(videoJobs.failActiveForMemoryPressure())
    const pressure = yield* Effect.forkDetach(monitor.run())
    if (onReady !== undefined && server.isReady()) yield* onReady
    const baseURL = "http://" + listening.address
    let loginLink = ""
    if (firstRunLinkAllowed(noAuth, browser.enabled(), serviceToken)) {
      const link = yield* Effect.result(firstRunLink(st, listening.address))
      // A link that was issued is audited, even when recording that it was shown failed.
      const linkId =
        link._tag === "Success"
          ? link.success.linkId
          : link.failure._tag === "FirstRunRecordError"
            ? link.failure.linkId
            : ""
      if (linkId !== "") yield* makeAudit(r).localLinkIssued(linkId, false)
      if (link._tag === "Success") loginLink = link.success.url
    }
    yield* Effect.logInfo("LocalBase listening on " + baseURL).pipe(
      Effect.annotateLogs({
        event: "gateway.started",
        root: r.dir,
        memory_gb: memoryGB,
        auth: !noAuth,
        version: Version,
        commit: buildInfo().commit
      })
    )
    const enabled: Record<string, boolean> = {}
    for (const k of KINDS) enabled[k] = k === "llm" || (stored.selected[k] ?? []).length > 0
    options.reporter?.started(baseURL, enabled, loginLink)

    // A listener that fails after it started serving is logged here, and stops the run (Go's errc).
    const listenerFailed = yield* Deferred.make<never, ListenerFailed>()
    yield* Effect.forkScoped(
      listening.failed.pipe(
        Effect.flatMap((cause) => {
          const err = new ListenerFailed({ cause })
          return Effect.logError("Listener failed.").pipe(
            Effect.annotateLogs({ event: "gateway.error", error: errorText(cause) }),
            Effect.andThen(Deferred.fail(listenerFailed, err))
          )
        })
      )
    )

    // Stopping, in order, when the scope closes.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const failedListener = Deferred.isDoneUnsafe(listenerFailed)
        if (!failedListener) {
          hooks.begins?.()
          const sig = hooks.signal?.() ?? ""
          yield* Effect.logInfo(sig === "" ? "Shutting down." : "Shutting down on " + sig + ".").pipe(
            Effect.annotateLogs({ event: "gateway.stopping" })
          )
        }
        server.stopping()
        const t0 = Date.now()
        const kill = setTimeout(() => {
          Effect.runForkWith(services)(
            server.stopRuns(1000).pipe(
              Effect.andThen(Effect.sync(killAllBackends)),
              Effect.flatMap((n) =>
                Effect.logError("The gateway ran out of time to stop, so every backend is being killed.").pipe(
                  Effect.annotateLogs({ event: "gateway.stop-deadline", backends: n })
                )
              )
            )
          )
        }, STOP_KILL_AT_MS)
        stopTimers.push(kill)
        const giveUp = setTimeout(() => {
          Effect.runSyncWith(services)(
            Effect.logError("The gateway could not finish stopping in time and is exiting.").pipe(
              Effect.annotateLogs({ event: "gateway.stop-abandoned" })
            )
          )
          process.exit(1)
        }, STOP_EXIT_AT_MS)
        stopTimers.push(giveUp)
        yield* options.stopStuck ?? labStopStuck
        // A load in flight goes first: everything below would otherwise wait on it.
        theLLM.stopLoads()
        for (const s of media) s.stopLoads()
        yield* server.stopRuns(5000) // runs end as interrupted, and their event streams close
        yield* Fiber.interrupt(pressure)
        yield* Fiber.interrupt(feed)
        yield* listening.shutdown(Math.max(0, STOP_DRAIN_FOR_MS - (Date.now() - t0)))
        if (videoJobs !== undefined) yield* videoJobs.shutdown().pipe(Effect.ignore)
        yield* server.stopManagement(3000) // an accepted install gets a moment, then is interrupted and recorded
        yield* lib.stopImports(3000) // what they downloaded stays, to resume
        yield* theLLM.close()
        for (const s of media) yield* s.close()
        yield* server.logHeldBack() // nothing is coming now to bring it out
        yield* server.close()
        yield* Effect.logInfo("LocalBase stopped.").pipe(Effect.annotateLogs({ event: "gateway.stopped" }))
        // Not after a failed listener: the run fails with it instead.
        if (!failedListener) options.reporter?.stopped()
      })
    )
    return Serving.of({ failed: Deferred.await(listenerFailed) })
  })

/** The variable that makes a stop never return, in a development build (Go: a localbase_lab build). */
export const LAB_STOP_STUCK_ENV = "LOCALBASE_LAB_STOP_STUCK"

/**
 * Go's labStopStuck: a stop that never returns when LOCALBASE_LAB_STOP_STUCK is set, to test what
 * happens then (test/lab): the kill at 12 s and the exit at 13.5 s. Only a development build honours
 * it, as it does LOCALBASE_LAB_HOST_FILE; a release build does nothing.
 */
export const labStopStuck: Effect.Effect<void> = Effect.suspend(() =>
  !releaseBuild() && (process.env[LAB_STOP_STUCK_ENV] ?? "") !== "" ? Effect.never : Effect.void
)

/** The signals a run stops on, as Go's os.Signal names them. */
const STOP_SIGNALS: ReadonlyArray<readonly [NodeJS.Signals, string]> = [
  ["SIGINT", "interrupt"],
  ["SIGTERM", "terminated"]
]

/** A refusal in the configuration's own words (a LOCALBASE_* value, a flag out of range) is bad input. */
const badDocument = <A, E, R>(e: Effect.Effect<A, E, R>) =>
  e.pipe(
    Effect.catchIf(
      (err): err is E & DocumentError => err instanceof DocumentError,
      (d) => Effect.fail(new BadInput({ message: d.message }))
    )
  )

/**
 * The gateway as one Layer, stopped by closing it. hooks name the signal that stopped it, for the
 * stopping line, and hear when the stop begins.
 */
export const layer = (options: ServeOptions, hooks: StopHooks = {}) => {
  const refused = rootRefusal(options)
  if (refused !== undefined) return Layer.effect(Serving, Effect.fail(refused))
  return Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* GatewayConfig.GatewayConfig
      // Before the event log opens: a planted link must not redirect it.
      yield* preflight(yield* canonicalOrSelf(settings.paths.root))
      return Layer.effect(Serving, serve(options, hooks)).pipe(
        Layer.provide(Telemetry.layer(settings, { level: options.logLevel, eventsToStderr: options.eventsToStderr }))
      )
    })
  ).pipe(
    Layer.provideMerge(Layer.unwrap(Effect.as(options.open ?? Effect.void, GatewayConfig.layer(options)))),
    Layer.provide(BunServices.layer)
  )
}

/**
 * Go's gatewayrun.Run: the gateway, from opening the root until it has stopped. It serves until it
 * is interrupted (SIGINT or SIGTERM through BunRuntime.runMain), or until its listener fails, when it
 * stops in order and fails with ListenerFailed.
 *
 * A stop that comes while the run is still starting waits its turn: startup finishes, the
 * reporter hears that it started, and then it stops in order, closing what it opened and letting go
 * of the root's lock. Before the stop signals are listened for, the root refusal comes first.
 */
export const run = (options: ServeOptions): Effect.Effect<void, RunError> => {
  const refused = rootRefusal(options)
  if (refused !== undefined) return Effect.fail(refused)
  return Effect.scoped(
    Effect.gen(function* () {
      options.reporter?.streaming?.()
      // The signal that stops the run, for the stopping line (Go's signal.Notify); the runtime acts on it.
      let stopSignal = ""
      // Once the stop on a signal has begun, a second signal ends the process at once, as one expects
      // of a second Ctrl-C (Go's signal.Stop): the signal's listeners go, the runtime's too, and the
      // signal is raised again for its default action.
      let stopping = false
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const listeners = STOP_SIGNALS.map(([sig, name]) => {
            const on = () => {
              if (stopping) {
                process.removeAllListeners(sig)
                process.kill(process.pid, sig)
                return
              }
              if (stopSignal === "") stopSignal = name
            }
            // Ahead of the runtime's own listener, which may start the stop at once.
            process.prependListener(sig, on)
            return () => process.off(sig, on)
          })
          return () => listeners.forEach((off) => off())
        }),
        (off) => Effect.sync(off)
      )
      options.afterSignals?.()
      // Startup is not cut short: an interruption waits for it, then closes the scope, which stops
      // what started in order (the finalizer serve adds).
      const hooks: StopHooks = {
        signal: () => stopSignal,
        begins: () => {
          if (stopSignal !== "") stopping = true
        }
      }
      const served = yield* badDocument(Effect.uninterruptible(Layer.build(layer(options, hooks))))
      // Served until interrupted, or until the listener fails.
      return yield* Context.get(served, Serving).failed
    })
  )
}

/** What a run fails with: bad input, or what kept it from starting or serving. */
export type RunError = Exclude<Layer.Error<ReturnType<typeof layer>>, DocumentError> | BadInput | ListenerFailed
