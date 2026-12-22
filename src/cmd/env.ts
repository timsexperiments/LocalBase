// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a command runs on: the root, its store and its configuration. Opening a root without a
 * configuration initializes the defaults.
 */
import { Context, Effect, Result, Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { mkdirSync } from "node:fs"
import * as audit from "../audit/audit.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot } from "../catalog/feed.ts"
import { inputf, type Writer } from "../cli/cli.ts"
import { updateConfig } from "../conf/active.ts"
import { check, defaultConfig, InvalidError, validateModels } from "../conf/conf.ts"
import { GIB } from "../memory/estimate.ts"
import { type HostProvider, LAB_HOST_ENV, type LabHostError, makeHostProvider } from "../memory/host.ts"
import { resolveOtel } from "../obs/otelresolve.ts"
import * as root from "../root/root.ts"
import * as Store from "../store/store.ts"
import { releaseBuild } from "../version/version.ts"

/**
 * The memory provider that stands in for this computer's in a test, so what a test checks doesn't depend on what else the machine is running. main sets none.
 */
export const TestHost: Context.Reference<HostProvider | undefined> = Context.Reference<HostProvider | undefined>(
  "localbase/cmd/TestHost",
  { defaultValue: () => undefined }
)

/** A lab host file is honoured in a development build only. A test's host never applies. */
export const machineHost: Effect.Effect<HostProvider, LabHostError, ChildProcessSpawner.ChildProcessSpawner> =
  Effect.suspend(() => makeHostProvider(releaseBuild() ? undefined : process.env[LAB_HOST_ENV]))

/** This computer's memory, or the host a test provided. */
export const hostFor: Effect.Effect<HostProvider, LabHostError, ChildProcessSpawner.ChildProcessSpawner> = Effect.gen(
  function* () {
    const h = yield* TestHost
    if (h !== undefined) return h
    return yield* machineHost
  }
)

/** What a command runs on. */
export interface Env {
  /** Why the database could not be read (readEnvKeepingProblems). */
  databaseProblem: unknown
  root: root.Root
  store: Store.Store | undefined
  catalog: Catalog
  config: Store.Config
  host: HostProvider
  /** Where this command's audit records go. */
  audit: audit.Log
}

/** This machine's memory in whole GiB. */
export const memoryGB = (e: Pick<Env, "host">): number => Math.floor(e.host.topology().systemCapacity / GIB + 0.5)

/** The open store of an env that has one: openEnv's always does. */
export const storeOf = (e: Env): Store.Store => {
  if (e.store === undefined) throw new Error("cmd: env has no store") // a defect: openEnv always opens one
  return e.store
}

/** Opens a store for the scope's lifetime. */
export const scopedStore = <E, R>(
  open: Effect.Effect<Store.Store, E, R>
): Effect.Effect<Store.Store, E, R | Scope.Scope> => Effect.acquireRelease(open, (s) => Effect.ignore(s.close))

/** Rejects invalid OTEL_* variables before a command does anything. */
export const checkOtelEnvironment = Effect.suspend(() => {
  const r = resolveOtel("", "", 100, (n) => process.env[n])
  return Result.isFailure(r) ? Effect.fail(inputf(r.failure.message)) : Effect.void
})

/** initializes the root, opens (and migrates) its store, and writes the defaults on a fresh one. */
export const openEnv = Effect.fn("cmd.openEnv")(function* (globalRoot: string, stderr?: Writer) {
  yield* checkOtelEnvironment
  const r = yield* root.init(yield* root.resolve(globalRoot))
  const st = yield* scopedStore(Store.open(r.db))
  const host = yield* hostFor
  const catalog = yield* loadRoot(r.dir)
  const e: Env = {
    databaseProblem: undefined,
    root: r,
    store: st,
    catalog,
    config: Store.emptyConfig(),
    host,
    audit: audit.make(r, stderr)
  }
  const loaded = yield* Effect.result(st.loadConfig())
  let cfg: Store.Config
  if (loaded._tag === "Failure") {
    if (!(loaded.failure instanceof Store.NotConfiguredError)) return yield* Effect.fail(loaded.failure)
    cfg = defaultConfig(r.dir, memoryGB(e), catalog)
    yield* save(e, cfg)
  } else {
    cfg = loaded.success
  }
  if (cfg.root !== r.dir) {
    return yield* new InvalidError({
      root: r.dir,
      issues: [{ path: "root", message: `root is "${cfg.root}" but this database was opened for "${r.dir}"` }]
    })
  }
  const issues = validateModels(cfg, catalog, false)
  if (issues.length > 0) return yield* new InvalidError({ root: r.dir, issues })
  e.config = cfg
  return e
})

/** Validates and writes the config, creating the model directories. */
export const save = (e: Env, cfg: Store.Config) => saveAs(e, cfg, false)

/**
 * save; marking also records a pending restart when the listener or memory policy changed, and writes settings in the same transaction.
 */
export const saveAs = Effect.fn("cmd.saveAs")(function* (
  e: Env,
  cfg: Store.Config,
  marking: boolean,
  settings: ReadonlyArray<Store.SettingValue> = []
) {
  const invalid = check(cfg, e.catalog)
  if (invalid !== undefined) return yield* invalid
  for (const k of Store.KINDS) {
    yield* Effect.try({
      try: () => mkdirSync(e.root.modelsDir(k), { recursive: true, mode: 0o700 }),
      catch: (err) => err
    })
  }
  const st = storeOf(e)
  if (marking) yield* st.saveConfigMarking(cfg, ...settings)
  else if (settings.length > 0) return yield* Effect.die(new Error("saveAs: settings are written only with marking"))
  else yield* st.saveConfig(cfg)
  e.config = cfg
})

/** Changes the saved configuration as it is once the root is leased. */
export const changeConfig = <E>(e: Env, change: (saved: Store.Config) => Result.Result<void, E>) =>
  updateConfig(e.root.dir, storeOf(e).sql, change, (saved) => {
    e.config = saved
  })
