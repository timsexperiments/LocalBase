// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The resolved settings for one `serve`: command-line flags win over environment variables, which win
 * over the `config` row in `<root>/local-base.db` (Go: cmd/localbase/serve.go, internal/gatewayrun,
 * internal/conf/env.go).
 *
 * The database is opened as the store opens it (Store.layer): migrated, in write-ahead logging,
 * writable, so the gateway writes the same rows Go's does.
 */
import { Config, Context, Effect, Layer, Option, Redacted, Result } from "effect"
import { SqlClient } from "effect/sql"
import { existsSync } from "node:fs"
import { OTEL_ENVIRONMENT_NAMES, type OtelConfig, OtelConfigError, resolveOtel } from "../obs/otelresolve.ts"
import { signalEndpoint } from "../obs/otlpconfig.ts"
import { type RootPaths, resolveRoot } from "../root/paths.ts"
import { loadConfig } from "../store/config.ts"
import { NotConfiguredError } from "../store/errors.ts"
import * as Store from "../store/store.ts"
import { loadRoot } from "../catalog/feed.ts"
import { DocumentError, InvalidError, keepFormerSelections, validateModels } from "./conf.ts"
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
 * OTLP export, resolved as Go resolves it (obs.ResolveOtel): the saved endpoint, headers and sample
 * percentage, overridden by the OTEL_* environment, with per-signal endpoints and headers.
 */
export interface OtelSettings extends OtelConfig {
  /** `<base>/v1/metrics` when a base endpoint is set (the Effect build also exports metrics), else "". */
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
  readonly llamaServer: string | undefined
  readonly defaultMaxTokens: number
  readonly otel: OtelSettings
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewaySettings>()(
  "localbase/config/GatewayConfig"
) {}

export { NotConfiguredError }

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"])
export const isLoopback = (host: string) => LOOPBACK.has(host) || host.startsWith("127.")

/** The OTLP settings for the saved config and the OTEL_* environment; an invalid variable fails. */
export const resolveOtelSettings = (
  endpoint: string,
  headers: string,
  samplePercent: number,
  getenv: (name: string) => string | undefined
): Result.Result<OtelSettings, OtelConfigError> =>
  Result.map(resolveOtel(endpoint, headers, samplePercent, getenv), (cfg) => {
    const base = getenv("OTEL_EXPORTER_OTLP_ENDPOINT") || endpoint
    return { ...cfg, metricsEndpoint: base === "" ? "" : signalEndpoint(base, "metrics") }
  })

const Env = Config.all({
  apiKey: Config.option(Config.Redacted("LOCALBASE_API_KEY")),
  llamaServer: Config.option(Config.String("LOCALBASE_LLAMA_SERVER")),
  defaultMaxTokens: Config.option(Config.Int("LOCALBASE_DEFAULT_MAX_TOKENS")),
  otel: Config.all(Object.fromEntries(OTEL_ENVIRONMENT_NAMES.map((name) => [name, Config.option(Config.String(name))])))
})

const pick = <A>(...candidates: ReadonlyArray<A | undefined>): A | undefined =>
  candidates.find((c): c is A => c !== undefined)

/**
 * The settings for one `serve` from the saved config (Store.loadConfig), the LOCALBASE_* process
 * overrides (conf.applyEnv, as Go's gatewayrun applies them) and the flags.
 *
 * The row is checked first as Go's openEnv (cmd/localbase/env.go) checks it: the root's catalog is
 * loaded, loadConfig refuses what store.LoadConfig refuses (an empty active_llm_model among them), the
 * row must belong to this root, former catalog selections are kept, and its models must validate
 * against the catalog (validateModels without eligibility) or serve fails with Go's InvalidError.
 */
export const resolveSettings = Effect.fn("GatewayConfig.resolve")(function* (flags: ServeFlags, paths: RootPaths) {
  const env = yield* Env
  const sql = yield* SqlClient.SqlClient
  const cat = yield* loadRoot(paths.root)
  const cfg = yield* loadConfig(sql)
  if (cfg.root !== paths.root) {
    return yield* new InvalidError({
      root: paths.root,
      issues: [{ path: "root", message: `root is "${cfg.root}" but this database was opened for "${paths.root}"` }]
    })
  }
  yield* keepFormerSelections(paths.root, cfg, cat)
  const issues = validateModels(cfg, cat, false)
  if (issues.length > 0) return yield* new InvalidError({ root: paths.root, issues })
  yield* applyEnv(cfg)

  const llmPort = pick(flags.llmPort, flags.runtimePortBase) ?? cfg.port
  const llmHostRaw = pick(flags.llmHost) ?? cfg.host
  const llmHost = isLoopback(llmHostRaw) ? llmHostRaw : "127.0.0.1"

  const otelEnv = env.otel
  const otel = resolveOtelSettings(cfg.otelEndpoint, cfg.otelHeaders, cfg.otelSampleRatio, (name) => {
    const v = otelEnv[name]
    return v === undefined ? undefined : Option.getOrUndefined(v)
  })
  if (Result.isFailure(otel)) return yield* otel.failure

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
    environmentKey: env.apiKey,
    queue: {
      capacity: flags.queueCapacity ?? 16,
      timeoutMs: flags.queueTimeoutMs ?? 60_000
    },
    llamaServer: Option.getOrUndefined(env.llamaServer),
    defaultMaxTokens: Option.getOrUndefined(env.defaultMaxTokens) ?? 4096,
    otel: otel.success
  }
  const range = (name: string, v: number, lo: number, hi: number) =>
    Number.isInteger(v) && v >= lo && v <= hi ? undefined : `${name} must be an integer from ${lo} to ${hi}`
  const invalid = [
    range("--port", settings.port, 1, 65535),
    range("--llm-port", settings.llmPort, 1, 65535),
    range("--ctx-size", settings.ctxSize, 2048, Number.MAX_SAFE_INTEGER),
    range("--inference-queue-capacity", settings.queue.capacity, 1, 10_000),
    range("--inference-queue-timeout-ms", settings.queue.timeoutMs, 1, 3_600_000)
  ].filter((m) => m !== undefined)
  if (invalid.length > 0) return yield* new DocumentError({ message: invalid.join("; ") })
  // --no-auth on a host beyond loopback is refused by serve (netguard.noAuthHost), in Go's words.
  return settings
})

/**
 * The store for `<root>/local-base.db` (Store.layer): opened, migrated and held as Go's store opens
 * it, with its SqlClient. A root without a database is refused rather than created: `serve` does not
 * yet write a first configuration as Go's does.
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
export const layer = (flags: ServeFlags) => {
  const paths = resolveRoot(flags.root)
  return Layer.effect(GatewayConfig, resolveSettings(flags, paths)).pipe(Layer.provideMerge(databaseLayer(paths)))
}
