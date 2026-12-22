// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Everything that happens before the gateway has anything to serve: the checks, the lock and the configuration. */
import { Config, Effect } from "effect"
import { join } from "node:path"
import { loadRoot } from "../catalog/feed.ts"
import { applyEnv } from "../conf/env.ts"
import type * as GatewayConfig from "../conf/GatewayConfig.ts"
import { serveInitialization } from "../lease/lease.ts"
import { NoAuthRefusal, noAuthHost } from "../netguard/noauth.ts"
import { checkRootFiles, clearStartRefusal, logStartRefusal, recordStartRefusal } from "../obs/rootfiles.ts"
import { boundServiceStderr } from "../obs/stderr.ts"
import { canonicalOrSelf } from "../root/canonical.ts"
import { lockScoped } from "../root/lock.ts"
import { tightenPermissions } from "../root/permissions.ts"
import { Root } from "../root/root.ts"
import { sweepBackends } from "../runtime/survivors.ts"
import { UnsafeFileError } from "../safefile/safefile.ts"
import { errorText } from "../shared/errors.ts"
import { type Config as StoreConfig, loadConfig } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { BadInput, type ServeOptions } from "./options.ts"

export const ROOT_REFUSAL =
  "Refusing to serve as root: a gateway runs the backends it downloads and reads model files from anywhere, and all of that would run as root. Run it as an ordinary user, or pass --allow-root in a container that holds nothing else."

/** The refusal to serve as root without --allow-root, made before the root is opened. */
export const rootRefusal = (options: ServeOptions): BadInput | undefined => {
  const uid = options.effectiveUid?.() ?? process.geteuid?.() ?? -1
  return uid === 0 && options.allowRoot !== true ? new BadInput({ message: ROOT_REFUSAL }) : undefined
}

export const env = (name: string) => Config.String(name).pipe(Config.withDefault(""))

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

const privateFiles = Effect.fn("gateway.tightenPermissions")(function* (dir: string) {
  const failed: Array<readonly [string, unknown]> = []
  const tightened = tightenPermissions(dir, (path, err) => failed.push([path, err]))
  for (const [path, err] of failed) {
    yield* Effect.logWarning("Could not make a file private.").pipe(
      Effect.annotateLogs({ event: "root.permissions-failed", path, error: errorText(err) })
    )
  }
  if (tightened > 0) {
    yield* Effect.logInfo("Made existing files private.").pipe(
      Effect.annotateLogs({ event: "root.permissions-tightened", count: tightened })
    )
  }
})

/**
 * Takes the root for this process until the scope closes: the lock, then whatever an earlier gateway
 * left running is stopped before this one starts backends on the same ports.
 */
export const openRoot = Effect.fn("gateway.openRoot")(function* (settings: GatewayConfig.GatewaySettings) {
  const root = new Root(yield* canonicalOrSelf(settings.paths.root))
  const serviceId = yield* env("LOCALBASE_SERVICE_ID")
  const serviceToken = yield* env("LOCALBASE_SERVICE_TOKEN")
  yield* privateFiles(root.dir)
  const noAuth = !settings.auth.enabled
  if (noAuth) {
    yield* noAuthHost(settings.host).pipe(
      Effect.catchIf(
        (err): err is NoAuthRefusal => err instanceof NoAuthRefusal,
        (refusal) => Effect.fail(new BadInput({ message: refusal.message }))
      )
    )
  }
  // Hold the operation lease (or claim the one a service start handed off) until this process owns
  // the gateway lock.
  const lease = yield* serveInitialization(root.dir, serviceToken)
  yield* lockScoped(root, settings.host, settings.port, serviceId, serviceToken).pipe(Effect.ensuring(lease.release))
  yield* sweepBackends(root.dir)
  return { root, serviceId, serviceToken, noAuth }
})

export type OpenedRoot = Effect.Success<ReturnType<typeof openRoot>>

export const loadCatalog = Effect.fn("gateway.loadCatalog")(function* (rootDir: string) {
  const catalog = yield* loadRoot(rootDir)
  for (const d of catalog.diagnostics) {
    yield* Effect.logWarning("Skipped a catalog file: " + d.message).pipe(
      Effect.annotateLogs({ event: "catalog.entry-skipped", path: d.path })
    )
  }
  return catalog
})

/** The saved configuration with the LOCALBASE_* overrides and --llm-host: what the runtimes run with. */
export const startupConfig = Effect.fn("gateway.startupConfig")(function* (store: Store, llmHost: string) {
  const config: StoreConfig = yield* loadConfig(store.sql)
  yield* applyEnv(config).pipe(Effect.mapError((e) => new BadInput({ message: e.message })))
  if (llmHost !== "") config.host = llmHost
  return config
})

/**
 * Puts back what only this process has when a saved configuration is published: the environment and
 * --llm-host. The environment was checked at startup, so a failure here means it changed: it is
 * logged, and leaves that value saved.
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
