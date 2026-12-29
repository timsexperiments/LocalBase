// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `configure`. It is flags-only and never prompts. */
import { Effect } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { environment, secretOf, valueOf } from "../conf/environment.ts"
import { DEFAULT_KEY_SCOPES } from "../auth/auth.ts"
import { publicKey } from "../auth/keys.ts"
import { loadRoot } from "../catalog/feed.ts"
import { type Ctx, inputf, type Option, splitList } from "../cli/cli.ts"
import { findError } from "../cli/printable.ts"
import { InvalidError, publicConfig, summary } from "../conf/conf.ts"
import { type Input, mergeInput, notInCatalog, toggleChanged } from "../conf/input.ts"
import { type Overrides, parseOverrides } from "../conf/overrides.ts"
import * as lease from "../lease/lease.ts"
import { resolveOtelWithEnvironment } from "../obs/otelresolve.ts"
import { joinHostPort } from "../shared/address.ts"
import { ADDRESS_HELP, searchAddress } from "../websearch/searxng.ts"
import { loadAccess } from "../auth/access.ts"
import { ALLOWED, setWebSearch } from "../websearch/setup.ts"
import * as root from "../root/root.ts"
import { isNotExist } from "../safefile/safefile.ts"
import * as Store from "../store/store.ts"
import { type Cmd, inputError, KIND_LABEL, KINDS, withEnv } from "./common.ts"
import { refreshGateway } from "./gateway.ts"
import { intOpt } from "./options.ts"
import { type Env, memoryGB, saveAs, storeOf } from "./env.ts"
import { commandError, onFile } from "./errors.ts"

const opt = (name: string, value: string, help: string): Option => ({ name, value, help })

export const configureCommand = (): Cmd => ({
  name: "configure",
  summary: "Configure models, ports, settings, and API keys",
  examples: [
    "local-base configure --defaults --parallel auto",
    "local-base configure --llm-models qwen3.5-4b-q4_k_m --active-llm qwen3.5-4b-q4_k_m"
  ],
  options: [
    { name: "defaults", bool: true, help: "Use saved or default settings" },
    opt("config", "<file>", "Load TOML configuration overrides"),
    opt("host", "<host>", "Gateway host; applies on restart"),
    opt("port", "<port>", "Gateway port; applies on restart"),
    opt("llm-host", "<host>", "Chat runtime host"),
    opt("llm-port", "<port>", "Chat runtime port"),
    opt("ctx-size", "<tokens>", "LLM context limit ceiling"),
    opt(
      "ctx-mode",
      "<auto|explicit>",
      "auto clamps ctx-size to the memory-safe recommendation; explicit launches at ctx-size"
    ),
    opt("parallel", "<auto|1-4>", "Parallel request slots"),
    opt("max-connections", "<connections>", "Maximum open connections, 0 for no cap; applies on restart"),
    opt(
      "max-connections-per-ip",
      "<connections>",
      "Maximum open connections from one address other than loopback, 0 for no cap; applies on restart"
    ),
    opt(
      "import-deadline-hours",
      "<hours>",
      "How long one import may run before it stops and can resume (default 48); applies to the next import"
    ),
    opt(
      "import-max-unknown-gib",
      "<GiB>",
      "Largest file an import may download when its source does not say the size (default 256). A file with a stated size is limited only by free disk; applies to the next import"
    ),
    {
      name: "allow-private-imports",
      bool: true,
      help: "Let imports and catalog installs reach private addresses, such as a LAN mirror (--no-allow-private-imports: do not). Off by default"
    },
    {
      name: "allow-local-path-imports",
      bool: true,
      help: "Let the API and pages import files from this computer, with the size and checksum they report (--no-allow-local-path-imports: do not). Off by default; the CLI always can"
    },
    opt(
      "web-search",
      "<url>",
      "Address of your own SearXNG, which Chat searches the web through; empty turns web search off, as it is by default"
    ),
    opt("otel-endpoint", "<url>", "OTLP/HTTP base endpoint; empty disables export"),
    opt("otel-headers", "<key=value,...>", "OTLP exporter headers"),
    opt("otel-sample-ratio", "<0-100>", "Percentage of root traces to sample"),
    opt("stt-host", "<host>", "Transcription runtime host"),
    opt("stt-port", "<port>", "Transcription runtime port"),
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
      "Ordered default chat models: new conversations use the first that fits in memory now; one ID is the active LLM; empty clears"
    ),
    opt("hf-token", "<token>", "Hugging Face token for gated downloads"),
    { name: "create-key", bool: true, help: "Create an initial API key (--no-create-key: do not)" }
  ],
  run: (c) =>
    Effect.flatMap(prepare(c), ({ overrides, existingRoot }) =>
      withEnv((c, e) => configure(c, e, overrides, existingRoot))(c)
    )
})

interface Setting {
  readonly key: string
  readonly value: string
  /** An import opt-in: a change to it is audited. */
  readonly toggle: boolean
}

/** The stored settings the flags ask to change, in the order they are written. */
const settingsOf = (c: Ctx) =>
  Effect.gen(function* () {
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
    return settings
  })

/** The search service's address the flag gives, "" to turn web search off, or undefined without the flag. */
const webSearchOf = (c: Ctx) => {
  if (!c.has("web-search")) return Effect.succeed(undefined)
  const given = c.string("web-search").trim()
  const address = given === "" ? "" : searchAddress(given)
  return address === undefined ? Effect.fail(inputf(ADDRESS_HELP)) : Effect.succeed(address)
}

/** What to do before the root is opened: its overrides can name it, and a bad model id must not create it. */
const prepare = (c: Ctx) =>
  Effect.gen(function* () {
    const overrides = c.has("config") ? yield* loadOverrides(c.string("config")) : undefined
    if (overrides?.root !== undefined && c.global.root === "" && (yield* valueOf(environment.root)) === "") {
      c.global.root = overrides.root
    }
    const dir = yield* rootDir(c)
    const catalog = yield* loadRoot(dir)
    for (const k of ["llm", "stt", "tts", "image"]) {
      if (!c.has(`${k}-models`)) continue
      const invalid = notInCatalog(catalog, k, splitList(c.string(`${k}-models`)))
      if (invalid.length > 0) return yield* inputf(`Invalid ${k} model ids: ${invalid.join(", ")}`)
    }
    return { overrides, existingRoot: existsSync(join(dir, "local-base.db")) }
  })

/** Saves the configuration with its settings, and returns the toggles whose value that changes; unset counts as off. */
const saveConfigured = (e: Env, cfg: Store.Config, settings: ReadonlyArray<Setting>) =>
  lease
    .withOperation(
      e.root.dir,
      "configure",
      Effect.gen(function* () {
        const changed: Array<Setting> = []
        for (const s of settings) {
          if (s.toggle && toggleChanged((yield* storeOf(e).setting(s.key)) ?? "", s.value)) changed.push(s)
        }
        yield* saveAs(
          e,
          cfg,
          true,
          settings.map(({ key, value }) => ({ key, value }))
        )
        return changed
      })
    )
    .pipe(
      Effect.mapError((err) => {
        const invalid = findError(err, (x): x is InvalidError => x instanceof InvalidError)
        return invalid === undefined ? err : inputf(summary(invalid.issues))
      })
    )

const configure = (c: Ctx, e: Env, overrides: Overrides | undefined, existingRoot: boolean) =>
  Effect.gen(function* () {
    const before = e.config
    const cfg = Store.cloneConfig(before)
    const hfToken = yield* secretOf(environment.hfToken)
    const noKey = existingRoot || hfToken === "" ? undefined : yield* storeOf(e).secrets.check
    if (noKey !== undefined) c.error`Warning: ${environment.hfToken.name} was not saved. ${noKey.message}`
    const input = configureInputOf(c, existingRoot, memoryGB(e), noKey === undefined ? hfToken : "")
    const merged = mergeInput(cfg, input, overrides, e.catalog)
    for (const w of merged.warnings) c.error`${w}`
    if (merged.error !== undefined) return yield* Effect.fail(inputError(merged.error))
    const webSearch = yield* webSearchOf(c)
    const changed = yield* saveConfigured(e, cfg, yield* settingsOf(c))
    yield* e.audit.change("config", "configure", "configuration", "")
    if (webSearch !== undefined) {
      const signIn = webSearch === "" ? undefined : yield* loadAccess(e.root.dir)
      const { roles, nobody, command } = yield* setWebSearch(storeOf(e).sql, webSearch, true, signIn)
      for (const { id, name } of roles) {
        yield* e.audit.change(ALLOWED.area, ALLOWED.action, ALLOWED.targetKind, id)
        c.info`The role ${name} may now search the web in Chat.`
      }
      if (nobody === "roles") {
        c.info`No role was let search the web, so nobody who signs in can yet. To let one: ${command ?? "local-base access policy grant <role> --permissions web:search"}`
      } else if (nobody === "sign-in") {
        c.info`Nobody who signs in may search the web yet. Run the local-base access command that set up sign-in again, with --permissions ${[...(signIn?.permissions ?? []), "web:search"].join(",")}, then local-base restart.`
      }
      // Without the address: it can say where someone's own server is.
      yield* e.audit.change("config", webSearch === "" ? "clear" : "save", "web-search", "")
    }
    for (const s of changed) {
      yield* e.audit.change("config", "set-setting", "setting", s.key, ["setting", s.key], ["value", s.value])
    }
    c.info`Saved configuration to ${cfg.root}/local-base.db`
    if (cfg.gatewayHost !== before.gatewayHost || cfg.gatewayPort !== before.gatewayPort) {
      c.info`The gateway listens on ${joinHostPort(cfg.gatewayHost, cfg.gatewayPort)} from its next start.`
    }
    for (const k of KINDS) {
      const ids = cfg.selected[k] ?? []
      if (ids.length > 0) c.info`Selected ${KIND_LABEL[k] ?? k} models: ${ids.join(", ")}`
    }
    yield* refreshGateway(c, e.root)
    const telemetry = yield* resolveOtelWithEnvironment(cfg.otelEndpoint, cfg.otelHeaders, cfg.otelSampleRatio)
    const createdKey = yield* createInitialKey(c, e)
    return { configuration: publicConfig(cfg, telemetry), ...(createdKey === undefined ? {} : { createdKey }) }
  })

/** Creates the root's first API key, unless it has one or the command says not to. */
const createInitialKey = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const keys = yield* storeOf(e).listAPIKeys()
    const active = keys.some((k) => k.revokedAt === undefined)
    const create = c.optBool("create-key") ?? !c.global.json
    if (active || !create) return undefined
    const { key: k, raw } = yield* storeOf(e).createAPIKey("default", [...DEFAULT_KEY_SCOPES])
    yield* e.audit.keyChange("create", k, ["purpose", "initial"])
    c.info`\nCreated initial API key:`
    c.info`id=${k.id} name=${k.name} prefix=${k.prefix}`
    if (!c.global.json) {
      c.info`secret=${raw}`
      c.info`Store this secret now. It is not shown again.`
    }
    return { ...publicKey(k), secret: raw }
  })

/** What configure was given on the command line. */
const configureInputOf = (c: Ctx, existingRoot: boolean, memGB: number, hfTokenEnv: string): Input => {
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
    gatewayHost: given("host"),
    llmHost: given("llm-host"),
    sttHost: given("stt-host"),
    ctxMode: given("ctx-mode"),
    otelEndpoint: given("otel-endpoint"),
    otelHeaders: given("otel-headers"),
    parallel: given("parallel"),
    hfToken: given("hf-token"),
    gatewayPort: given("port"),
    llmPort: given("llm-port"),
    sttPort: given("stt-port"),
    ctxSize: given("ctx-size"),
    otelSampleRatio: given("otel-sample-ratio"),
    existingRoot,
    hfTokenEnv,
    memoryGB: memGB
  }
}

/** The root the command was given, canonical when it can be. */
const rootDir = (c: Ctx) =>
  Effect.flatMap(root.resolve(c.global.root), (dir) => Effect.orElseSucceed(root.canonical(dir), () => dir))

/**
 * Reads a configure TOML file. A file that isn't valid is bad input (exit 2),
 * with parseOverrides's message.
 */
const loadOverrides = (path: string) =>
  Effect.gen(function* () {
    const text = yield* onFile(path, () => readFileSync(path, "utf8")).pipe(
      Effect.mapError((e) => (isNotExist(e) ? commandError(`Config file not found: ${path}`) : e))
    )
    return yield* Effect.fromResult(parseOverrides(text)).pipe(Effect.mapError(inputError))
  })
