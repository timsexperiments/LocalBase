// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The gateway over the runtimes: credentials, browser access, the web UI, usage and the update check. */
import { Effect, Option, Redacted } from "effect"
import { loadAccess } from "../auth/access.ts"
import { Resolver } from "../auth/auth.ts"
import { Browser } from "../auth/browser.ts"
import { nameBindingIssuers } from "../auth/start.ts"
import { clearMagicLinks } from "../auth/users.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { environment, valueOf } from "../conf/environment.ts"
import type * as GatewayConfig from "../conf/GatewayConfig.ts"
import { storedPlacement } from "../library/placementChange.ts"
import { Server } from "../gateway/server.ts"
import { spawner } from "../memory/process.ts"
import { hostGpus } from "../memory/host.ts"
import { plannedGpu } from "../memory/specs.ts"
import type { LogOutage } from "../obs/sink.ts"
import { errorText } from "../shared/errors.ts"
import { acknowledgeStatic, type Config as StoreConfig } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { Checker } from "../upgrade/check.ts"
import { defaultSource } from "../upgrade/upgrade.ts"
import { Recorder as UsageRecorder } from "../usage/usage.ts"
import { releaseBuild, Version } from "../version/version.ts"
import { make as makeVoices } from "../voices/voices.ts"
import { stylesheetURL } from "../web/assets.ts"
import { makeUI } from "../web/ui.ts"
import type { ServeOptions } from "./options.ts"
import type { Runtimes } from "./runtimes.ts"
import { type OpenedRoot, runningOverrides } from "./startup.ts"

/** Browser sign-in, with the sign-in pages linking the app's style sheet. */
export const makeBrowser = Effect.fnUntraced(function* (store: Store, rootDir: string, noAuth: boolean) {
  const access = yield* loadAccess(rootDir)
  if (!noAuth) yield* nameBindingIssuers(store, access)
  const browser = new Browser(store, rootDir, access)
  browser.stylesheet = stylesheetURL()
  if (browser.hasMagicLink() === undefined) {
    yield* clearMagicLinks(store).pipe(
      Effect.catch((err) =>
        Effect.logWarning("Could not clear pending magic links.").pipe(
          Effect.annotateLogs({ event: "auth.magic-links-clear-failed", error: errorText(err) })
        )
      )
    )
  }
  return browser
})

/**
 * Usage totals, or undefined when their settings can't be read: usage never stops the gateway. The
 * recorder's last flush is a finalizer of the run's scope.
 */
const startUsage = Effect.fnUntraced(function* (store: Store) {
  const usage = yield* UsageRecorder.make(store).pipe(
    Effect.tapError((err) =>
      Effect.logWarning("Usage totals are off: could not read their settings.").pipe(
        Effect.annotateLogs({ event: "usage.start-failed", error: errorText(err) })
      )
    ),
    Effect.option,
    Effect.map(Option.getOrUndefined)
  )
  if (usage !== undefined) yield* usage.start
  return usage
})

/** A managed gateway that is ready acknowledges the static settings it started with. */
const acknowledgement = (
  opened: OpenedRoot,
  store: Store,
  settings: GatewayConfig.GatewaySettings,
  config: StoreConfig
): Effect.Effect<void> | undefined => {
  if (opened.serviceId === "" || opened.serviceToken === "") return undefined
  return acknowledgeStatic(store.sql, { ...config, gatewayHost: settings.host, gatewayPort: settings.port }).pipe(
    Effect.catch((err) =>
      Effect.logWarning("Could not acknowledge the startup configuration.").pipe(
        Effect.annotateLogs({ event: "config.acknowledge-failed", error: errorText(err) })
      )
    )
  )
}

export interface GatewayInput {
  readonly options: ServeOptions
  readonly settings: GatewayConfig.GatewaySettings
  readonly opened: OpenedRoot
  readonly store: Store
  readonly catalog: Catalog
  readonly config: StoreConfig
  readonly runtimes: Runtimes
  readonly logOutages: () => ReadonlyArray<LogOutage>
}

export const makeGateway = Effect.fnUntraced(function* (input: GatewayInput) {
  const { options, settings, opened, store, catalog, config, runtimes } = input
  const { root, noAuth } = opened
  const { llm, memory, library } = runtimes
  const browser = yield* makeBrowser(store, root.dir, noAuth)
  const envKey = Option.match(settings.environmentKey, { onNone: () => "", onSome: Redacted.value })
  const resolver = new Resolver(store.sql, envKey, settings.auth.mode)
  const voices = makeVoices(store, root.dir)

  let listenAddress = `${settings.host}:${settings.port}`
  // The UI asks the gateway who the caller is and calls its API through `server`, which is assigned
  // before the listener opens, so no request finds it unset.
  let server: Server | undefined
  const processes = yield* spawner
  const gpu = memory.topology().unified
    ? undefined
    : Effect.map(hostGpus(memory.host, processes), (gpus) => plannedGpu(gpus))
  const ui = makeUI({
    store,
    catalog,
    llm,
    memory,
    gpu,
    noAuth,
    rootDir: root.dir,
    principal: (ar) =>
      server === undefined ? Effect.succeed(undefined) : Effect.map(server.access.principal(ar), (b) => b?.principal),
    signInEnabled: browser.enabled(),
    logoutURL: browser.cloudflareLogout(),
    library,
    call: (p, method, path, contentType, body) =>
      server === undefined
        ? Effect.succeed({ status: 503, headers: new Headers(), body: new Uint8Array() })
        : server.call(p, method, path, contentType, body),
    voices: () => voices.list(),
    listenAddr: () => listenAddress,
    computerName: yield* valueOf(environment.computerName)
  })

  const usage = yield* startUsage(store)
  // The daily check is off by default, and this makes no request unless it is on.
  const updates = new Checker(store, yield* defaultSource, Version, releaseBuild())
  yield* Effect.forkScoped(updates.start)
  const onReady = acknowledgement(opened, store, settings, config)
  const llmHost = options.llmHost ?? ""

  server = yield* Server.make({
    store,
    catalog,
    resolver,
    llm,
    stt: runtimes.stt,
    tts: runtimes.tts,
    image: runtimes.image,
    video: runtimes.video,
    videoJobs: runtimes.videoJobs,
    noAuth,
    root,
    runMemoryLimit: options.runMemoryLimit,
    runsMemoryLimit: options.runsMemoryLimit,
    memory,
    gpu,
    browser,
    library,
    voices,
    onReady,
    otel: settings.otel.tracesEndpoint !== "",
    usage,
    updates,
    ui: ui.handle,
    loginPages: ui.ui,
    overrides: runningOverrides(llmHost),
    logOutages: input.logOutages,
    placement: storedPlacement(store, library.deviceId)
  })
  return {
    server,
    browser,
    onReady,
    listeningAt: (address: string) => {
      listenAddress = address
    }
  }
})
