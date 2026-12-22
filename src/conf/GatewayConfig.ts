// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The resolved settings for one `serve`: command-line flags win over environment variables, which win over the
 * `config` row in `<root>/local-base.db`.
 */
import { Context, Effect, Layer, Option, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { existsSync } from "node:fs"
import { type OtelConfig, readOtelEnvironment, resolveOtel } from "../obs/otelresolve.ts"
import { signalEndpoint } from "../obs/otlpconfig.ts"
import { resolve } from "../root/canonical.ts"
import { type RootPaths, rootPaths } from "../root/paths.ts"
import { loadConfig } from "../store/config.ts"
import { NotConfiguredError } from "../store/errors.ts"
import * as Store from "../store/store.ts"
import { loadRoot } from "../catalog/feed.ts"
import { DocumentError, InvalidError, validateModels } from "./conf.ts"
import { environment, MIN_CONTEXT_TOKENS, readVariable } from "./environment.ts"
import { applyEnv } from "./env.ts"

export type AuthMode = "bearer" | "x-api-key" | "either"

/** What `serve` accepts on the command line. Absent means "use the config". */
export interface ServeFlags {
  readonly root?: string | undefined
  readonly host?: string | undefined
  readonly port?: number | undefined
  readonly llmHost?: string | undefined
  readonly llmPort?: number | undefined
  readonly runtimePortBase?: number | undefined
  readonly ctxSize?: number | undefined
  readonly queueCapacity?: number | undefined
  readonly queueTimeoutMs?: number | undefined
  readonly llmModelFile?: string | undefined
  readonly auth?: boolean | undefined
  readonly authMode?: AuthMode | undefined
}

/**
 * OTLP export: the saved endpoint, headers and sample percentage, overridden by the OTEL_* environment, with
 * per-signal endpoints and headers.
 */
export interface OtelSettings extends OtelConfig {
  /** `<base>/v1/metrics` when a base endpoint is set, else "". */
  readonly metricsEndpoint: string
}

export interface GatewaySettings {
  readonly paths: RootPaths
  readonly host: string
  readonly port: number
  readonly llmHost: string
  readonly llmPort: number
  readonly ctxSize: number
  readonly ctxMode: "auto" | "explicit"
  readonly parallel: string
  readonly activeLlm: string
  readonly selectedLlms: ReadonlyArray<string>
  readonly llmModelFile: string | undefined
  readonly auth: { readonly enabled: boolean; readonly mode: AuthMode }
  readonly environmentKey: Option.Option<Redacted.Redacted<string>>
  readonly queue: { readonly capacity: number; readonly timeoutMs: number }
  /** "" for the managed one. */
  readonly llamaServer: string
  readonly otel: OtelSettings
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewaySettings>()(
  "localbase/config/GatewayConfig"
) {}

export { NotConfiguredError }

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"])
export const isLoopback = (host: string) => LOOPBACK.has(host) || host.startsWith("127.")

const pick = <A>(...candidates: ReadonlyArray<A | undefined>): A | undefined =>
  candidates.find((c): c is A => c !== undefined)

/**
 * The settings for one `serve` from the saved config, the LOCALBASE_* process overrides and the flags. The row
 * must belong to this root and its models must validate against the root's catalog.
 */
export const resolveSettings = Effect.fn("GatewayConfig.resolve")(function* (flags: ServeFlags, paths: RootPaths) {
  const sql = yield* SqlClient.SqlClient
  const cat = yield* loadRoot(paths.root)
  const cfg = yield* loadConfig(sql)
  if (cfg.root !== paths.root) {
    return yield* new InvalidError({
      root: paths.root,
      issues: [{ path: "root", message: `root is "${cfg.root}" but this database was opened for "${paths.root}"` }]
    })
  }
  const issues = validateModels(cfg, cat, false)
  if (issues.length > 0) return yield* new InvalidError({ root: paths.root, issues })
  yield* applyEnv(cfg)

  const llmPort = pick(flags.llmPort, flags.runtimePortBase) ?? cfg.llmPort
  const llmHostRaw = pick(flags.llmHost) ?? cfg.llmHost
  const llmHost = isLoopback(llmHostRaw) ? llmHostRaw : "127.0.0.1"

  const otelEnvironment = yield* readOtelEnvironment
  const otel = yield* Effect.fromResult(
    resolveOtel(cfg.otelEndpoint, cfg.otelHeaders, cfg.otelSampleRatio, otelEnvironment)
  )
  const collector = otelEnvironment.endpoint || cfg.otelEndpoint
  const apiKey = yield* readVariable(environment.apiKey)

  const settings: GatewaySettings = {
    paths,
    host: pick(flags.host) ?? cfg.gatewayHost,
    port: pick(flags.port) ?? cfg.gatewayPort,
    llmHost,
    llmPort,
    ctxSize: pick(flags.ctxSize) ?? cfg.ctxSize,
    ctxMode: cfg.ctxMode === "explicit" ? "explicit" : "auto",
    parallel: cfg.parallel,
    activeLlm: cfg.active["llm"] ?? "",
    selectedLlms: cfg.selected["llm"] ?? [],
    llmModelFile: flags.llmModelFile,
    auth: { enabled: flags.auth ?? true, mode: flags.authMode ?? "either" },
    environmentKey: Option.fromUndefinedOr(apiKey),
    queue: {
      capacity: flags.queueCapacity ?? 16,
      timeoutMs: flags.queueTimeoutMs ?? 60_000
    },
    llamaServer: yield* readVariable(environment.llamaServer),
    otel: { ...otel, metricsEndpoint: collector === "" ? "" : signalEndpoint(collector, "metrics") }
  }
  const range = (name: string, v: number, lo: number, hi: number) =>
    Number.isInteger(v) && v >= lo && v <= hi ? undefined : `${name} must be an integer from ${lo} to ${hi}`
  const invalid = [
    range("--port", settings.port, 1, 65535),
    range("--llm-port", settings.llmPort, 1, 65535),
    range("--ctx-size", settings.ctxSize, MIN_CONTEXT_TOKENS, Number.MAX_SAFE_INTEGER),
    range("--inference-queue-capacity", settings.queue.capacity, 1, 10_000),
    range("--inference-queue-timeout-ms", settings.queue.timeoutMs, 1, 3_600_000)
  ].filter((m) => m !== undefined)
  if (invalid.length > 0) return yield* new DocumentError({ message: invalid.join("; ") })
  // --no-auth on a host beyond loopback is refused by serve.
  return settings
})

/**
 * The store for `<root>/local-base.db` with its SqlClient. A root without a database is refused rather than
 * created.
 */
export const databaseLayer = (paths: RootPaths) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (!existsSync(paths.database)) {
        return yield* new NotConfiguredError({
          message: `No LocalBase database at ${paths.database}; run \`local-base configure\` first`
        })
      }
      return Store.layer(paths.database)
    })
  )

/** GatewayConfig plus the store and SqlClient it was read from (the auth store reuses them). */
export const layer = (flags: ServeFlags) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const paths = rootPaths(yield* resolve(flags.root ?? ""))
      return Layer.effect(GatewayConfig, resolveSettings(flags, paths)).pipe(Layer.provideMerge(databaseLayer(paths)))
    })
  )
