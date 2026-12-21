// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `configure` (cmd/localbase/configure.go). It is flags-only: it behaves as the TS command does under
 * --non-interactive and never prompts (DESIGN §2.8).
 */
import { Effect, Result } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_KEY_SCOPES } from "../auth/auth.ts"
import { publicKey } from "../auth/keys.ts"
import { builtInCatalog } from "../catalog/catalog.ts"
import { type Ctx, inputf, type Option, splitList } from "../cli/cli.ts"
import { findError } from "../cli/printable.ts"
import { InvalidError, publicConfig, summary } from "../conf/conf.ts"
import { type Input, mergeInput, notBuiltIn, toggleChanged } from "../conf/input.ts"
import { type Overrides, parseOverrides } from "../conf/overrides.ts"
import * as lease from "../lease/lease.ts"
import { resolveOtel } from "../obs/otelresolve.ts"
import * as root from "../root/root.ts"
import * as Store from "../store/store.ts"
import { type Cmd, inputError, intOpt, KIND_LABEL, KINDS } from "./common.ts"
import { type Env, memoryGB, openEnv, saveAs, storeOf } from "./env.ts"
import { commandError, FsError } from "./errors.ts"

const opt = (name: string, value: string, help: string): Option => ({ name, value, help })

export const configureCommand = (): Cmd => ({
  name: "configure",
  summary: "Configure models, ports, settings, and API keys",
  examples: [
    "local-base configure --defaults --parallel auto",
    "local-base configure --llm-models qwen3.5-4b-q4_k_m --active-llm qwen3.5-4b-q4_k_m"
  ],
  options: [
    { name: "all", bool: true, help: "Accepted for compatibility; Go never prompts" },
    { name: "defaults", bool: true, help: "Use saved or default settings" },
    opt("config", "<file>", "Load TOML configuration overrides"),
    opt("host", "<host>", "LLM host"),
    opt("port", "<port>", "LLM port"),
    opt("ctx-size", "<tokens>", "LLM context limit ceiling"),
    opt(
      "ctx-mode",
      "<auto|explicit>",
      "auto clamps ctx-size to the memory-safe recommendation; explicit launches at ctx-size"
    ),
    opt("parallel", "<auto|1-4>", "Parallel request slots"),
    opt("max-connections", "<connections>", "Maximum open connections, 0 for no cap; applies on restart (Go only)"),
    opt(
      "max-connections-per-ip",
      "<connections>",
      "Maximum open connections from one address other than loopback, 0 for no cap; applies on restart (Go only)"
    ),
    opt(
      "import-deadline-hours",
      "<hours>",
      "How long one import may run before it stops and can resume (default 48); applies to the next import (Go only)"
    ),
    opt(
      "import-max-unknown-gib",
      "<GiB>",
      "Largest file an import may download when its source does not say the size (default 256). A file with a stated size is limited only by free disk; applies to the next import (Go only)"
    ),
    {
      name: "allow-private-imports",
      bool: true,
      help: "Let imports and catalog installs reach private addresses, such as a LAN mirror (--no-allow-private-imports: do not). Off by default (Go only)"
    },
    {
      name: "allow-local-path-imports",
      bool: true,
      help: "Let the API and pages import files from this computer, with the size and checksum they report (--no-allow-local-path-imports: do not). Off by default; the CLI always can (Go only)"
    },
    opt("otel-endpoint", "<url>", "OTLP/HTTP base endpoint; empty disables export"),
    opt("otel-headers", "<key=value,...>", "OTLP exporter headers"),
    opt("otel-sample-ratio", "<0-100>", "Percentage of root traces to sample"),
    opt("stt-host", "<host>", "STT host"),
    opt("stt-port", "<port>", "STT port"),
    opt("llm-models", "<id,...>", "Selected LLM model IDs"),
    opt("stt-models", "<id,...>", "Selected STT model IDs; use an empty value to disable"),
    opt("tts-models", "<id,...>", "Selected TTS model IDs; use an empty value to disable"),
    opt("image-models", "<id,...>", "Selected image model IDs; use an empty value to disable"),
    opt("video-models", "<id,...>", "Selected video model IDs; use an empty value to disable"),
    opt("active-llm", "<id>", "Active LLM model ID"),
    opt("active-stt", "<id>", "Active STT model ID"),
    opt("active-tts", "<id>", "Active TTS model ID"),
    opt("active-image", "<id>", "Active image model ID"),
    opt("active-video", "<id>", "Active video model ID"),
    opt(
      "default-llm-models",
      "<id,...>",
      "Ordered default chat models: new conversations use the first that fits in memory now; one ID is the active LLM; empty clears (Go only)"
    ),
    opt("hf-token", "<token>", "Hugging Face token for gated downloads"),
    { name: "create-key", bool: true, help: "Create an initial API key (--no-create-key: do not)" }
  ],
  run: runConfigure
})

interface Setting {
  readonly key: string
  readonly value: string
  /** An import opt-in: a change to it is audited. */
  readonly toggle: boolean
}

function runConfigure(c: Ctx) {
  return Effect.scoped(
    Effect.gen(function* () {
      let overrides: Overrides | undefined
      if (c.has("config")) overrides = yield* loadOverrides(c.string("config"))
      if (overrides?.root !== undefined && c.global.root === "" && (process.env["LOCALBASE_ROOT"] ?? "") === "") {
        c.global.root = overrides.root
      }
      // TS assertCatalogModels runs in the command's validate step, before the root's catalog sources
      // load: only built-in ids pass it.
      const builtIn = builtInCatalog()
      for (const k of ["llm", "stt", "tts", "image"]) {
        if (!c.has(`${k}-models`)) continue
        const invalid = notBuiltIn(builtIn, k, splitList(c.string(`${k}-models`)))
        if (invalid.length > 0) return yield* inputf(`Invalid ${k} model ids: ${invalid.join(", ")}`)
      }
      const hasConfig = existsSync(yield* rootDBPath(c))
      const e = yield* openEnv(c.global.root, c.stderr)
      const cfg = Store.cloneConfig(e.config)
      const merged = mergeInput(cfg, configureInputOf(c, hasConfig, memoryGB(e)), overrides, e.catalog)
      for (const w of merged.warnings) c.error`${w}`
      if (merged.error !== undefined) return yield* Effect.fail(inputError(merged.error))
      // Every setting option is checked before anything is written, then the configuration and the
      // settings go in together, in this order and in one transaction: a refused command writes
      // nothing, and neither does one whose write fails partway.
      const settings: Array<Setting> = []
      for (const o of [
        { flag: "max-connections", key: Store.MAX_CONNECTIONS_KEY, low: 0 },
        { flag: "max-connections-per-ip", key: Store.MAX_CONNECTIONS_PER_IP_KEY, low: 0 },
        { flag: "import-deadline-hours", key: Store.IMPORT_DEADLINE_KEY, low: 1 },
        { flag: "import-max-unknown-gib", key: Store.IMPORT_MAX_UNKNOWN_KEY, low: 1 }
      ]) {
        if (c.has(o.flag)) {
          const n = yield* intOpt(c, o.flag, o.low, 10_000_000)
          settings.push({ key: o.key, value: String(n ?? 0), toggle: false })
        }
      }
      for (const o of [
        { flag: "allow-private-imports", key: Store.PRIVATE_IMPORTS_KEY },
        { flag: "allow-local-path-imports", key: Store.LOCAL_PATH_IMPORTS_KEY }
      ]) {
        const v = c.optBool(o.flag)
        if (v !== undefined) settings.push({ key: o.key, value: v ? "on" : "off", toggle: true })
      }
      // The toggles whose value this command changes; unset counts as off.
      const changed: Array<Setting> = []
      const saved = yield* Effect.result(
        lease.withOperation(
          e.root.dir,
          "configure",
          Effect.gen(function* () {
            for (const s of settings) {
              if (!s.toggle) continue
              const was = yield* storeOf(e).setting(s.key)
              if (toggleChanged(was ?? "", s.value)) changed.push(s)
            }
            yield* saveAs(
              e,
              cfg,
              true,
              settings.map((s) => ({ key: s.key, value: s.value }))
            )
          })
        )
      )
      if (saved._tag === "Failure") {
        const inv = findError(saved.failure, (x): x is InvalidError => x instanceof InvalidError)
        if (inv !== undefined) return yield* inputf(summary(inv.issues))
        return yield* Effect.fail(saved.failure)
      }
      yield* e.audit.change("config", "configure", "configuration", "")
      for (const s of changed) {
        yield* e.audit.change("config", "set-setting", "setting", s.key, ["setting", s.key], ["value", s.value])
      }
      c.info`Saved configuration to ${cfg.root}/local-base.db`
      for (const k of KINDS) {
        const ids = cfg.selected[k] ?? []
        if (ids.length > 0) c.info`Selected ${KIND_LABEL[k] ?? k} models: ${ids.join(", ")}`
      }
      const eff = resolveOtel(cfg.otelEndpoint, cfg.otelHeaders, cfg.otelSampleRatio, (n) => process.env[n])
      if (Result.isFailure(eff)) return yield* Effect.fail(eff.failure)
      const data: Record<string, unknown> = { configuration: publicConfig(cfg, eff.success) }
      return yield* createInitialKey(c, e, data)
    })
  )
}

const createInitialKey = (c: Ctx, e: Env, data: Record<string, unknown>) =>
  Effect.gen(function* () {
    const keys = yield* storeOf(e).listAPIKeys()
    const active = keys.some((k) => k.revokedAt === undefined)
    const create = c.optBool("create-key") ?? !c.global.json
    if (!active && create) {
      const { key: k, raw } = yield* storeOf(e).createAPIKey("default", [...DEFAULT_KEY_SCOPES])
      yield* e.audit.keyChange("create", k, ["purpose", "initial"])
      c.info`\nCreated initial API key:`
      c.info`id=${k.id} name=${k.name} prefix=${k.prefix}`
      if (!c.global.json) {
        c.info`secret=${raw}`
        c.info`Store this secret now. It is not shown again.`
      }
      data["createdKey"] = { ...publicKey(k), secret: raw }
    }
    return e.audit.withResult(data)
  })

/** What configure was given on the command line. */
export const configureInputOf = (c: Ctx, existingRoot: boolean, memGB: number): Input => {
  const given = (name: string): string | undefined => (c.has(name) ? c.string(name) : undefined)
  const models: Record<string, ReadonlyArray<string>> = {}
  const active: Record<string, string | undefined> = {}
  for (const k of KINDS) {
    if (c.has(`${k}-models`)) models[k] = splitList(c.string(`${k}-models`))
    active[k] = given(`active-${k}`)
  }
  return {
    models,
    active,
    defaultLlms: c.has("default-llm-models") ? splitList(c.string("default-llm-models")) : undefined,
    host: given("host"),
    sttHost: given("stt-host"),
    ctxMode: given("ctx-mode"),
    otelEndpoint: given("otel-endpoint"),
    otelHeaders: given("otel-headers"),
    parallel: given("parallel"),
    hfToken: given("hf-token"),
    port: given("port"),
    sttPort: given("stt-port"),
    ctxSize: given("ctx-size"),
    otelSampleRatio: given("otel-sample-ratio"),
    existingRoot,
    hfTokenEnv: process.env["HF_TOKEN"] ?? "",
    memoryGB: memGB
  }
}

/** The database path of the root the command was given, canonical when it can be. */
const rootDBPath = (c: Ctx) =>
  Effect.gen(function* () {
    let dir = yield* root.resolve(c.global.root)
    const canon = yield* Effect.result(root.canonical(dir))
    if (canon._tag === "Success") dir = canon.success
    return join(dir, "local-base.db")
  })

/**
 * Reads a configure TOML file (TS loadTomlOverrides). A file that isn't valid is bad input (exit 2),
 * with parseOverrides's message.
 */
export const loadOverrides = (path: string) =>
  Effect.gen(function* () {
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch (e) {
      if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") {
        return yield* Effect.fail(commandError(`Config file not found: ${path}`))
      }
      return yield* Effect.fail(new FsError({ cause: e }))
    }
    const o = parseOverrides(text)
    if (Result.isFailure(o)) return yield* Effect.fail(inputError(o.failure))
    return o.success
  })
