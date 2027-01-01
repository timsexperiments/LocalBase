// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Every environment variable LocalBase reads as a setting. The table in docs/configuration.md is
 * generated from these definitions by `bun scripts/environment-docs.ts`.
 */
import { Config, Data, Effect, Option, Redacted, Result } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { feedUrlProblem, hostnameOf, parseUrl, whatwgUrl } from "../catalog/annotations.ts"
import { parseHeaders, validateEndpoint } from "../obs/otlpconfig.ts"
import { isHostName } from "../shared/address.ts"
import { releaseBuild } from "../version/version.ts"

/** Names the variables that are invalid and what each must be, never what they hold. */
export class EnvironmentError extends Data.TaggedError("EnvironmentError")<{ readonly message: string }> {}

/** Who sets a variable: a user, LocalBase itself, or a developer (ignored by a release build). */
export type Audience = "user" | "internal" | "development"

export interface Variable<A> {
  readonly name: string
  /** What it holds, for the documentation. */
  readonly type: string
  /** What applies when it is unset, for the documentation. */
  readonly defaultText: string
  readonly help: string
  readonly audience: Audience
  readonly config: Config.Config<Result.Result<A, EnvironmentError>>
}

interface Kind<A> {
  readonly type: string
  /** The value, or what is wrong with it: a phrase that doesn't repeat it. */
  readonly parse: (raw: string) => Result.Result<A, string>
}

interface Description {
  readonly help: string
  readonly defaultText?: string
  readonly audience?: Audience
}

const variable = <A, D>(
  name: string,
  kind: Kind<A>,
  fallback: D,
  { help, defaultText = "", audience = "user" }: Description
): Variable<A | D> => {
  const parsed = Config.option(Config.Redacted(name)).pipe(
    Config.map((raw): Result.Result<A | D, EnvironmentError> => {
      if (Option.isNone(raw)) return Result.succeed(fallback)
      return Result.mapError(
        kind.parse(Redacted.value(raw.value)),
        (problem) => new EnvironmentError({ message: `${name}: ${problem}` })
      )
    })
  )
  const ignored = audience === "development" && releaseBuild()
  const config = ignored ? Config.succeed(Result.succeed(fallback)) : parsed
  return { name, type: kind.type, defaultText, help, audience, config }
}

const checked = (type: string, problem: (raw: string) => string): Kind<string> => ({
  type,
  parse: (raw) => {
    const found = problem(raw)
    return found === "" ? Result.succeed(raw) : Result.fail(found)
  }
})

const text = (type: string): Kind<string> => ({ type, parse: (raw) => Result.succeed(raw.trim()) })
const path: Kind<string> = { type: "path", parse: Result.succeed }

const certificates = checked("path", (file) => {
  try {
    if (readFileSync(file, "utf8").includes("-----BEGIN CERTIFICATE-----")) return ""
  } catch {}
  return "must be a PEM file of certificates that can be read"
})

const secret = (type: string, problem: (raw: string) => string = () => ""): Kind<Redacted.Redacted<string>> => ({
  type,
  parse: (raw) => Result.map(checked(type, problem).parse(raw), (value) => Redacted.make(value))
})

const integer = (low: number, high: number): Kind<number> => ({
  type: high === Number.MAX_SAFE_INTEGER ? `integer, ${low} or more` : `integer from ${low} to ${high}`,
  parse: (raw) => {
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (n >= low && n <= high) return Result.succeed(n)
    return Result.fail(
      high === Number.MAX_SAFE_INTEGER
        ? `must be an integer of ${low} or more`
        : `must be an integer from ${low} to ${high}`
    )
  }
})

const number = (type: string, valid: (n: number) => boolean): Kind<number> => ({
  type,
  parse: (raw) => {
    const n = raw.trim() === "" ? NaN : Number(raw)
    return Number.isFinite(n) && valid(n) ? Result.succeed(n) : Result.fail(`must be a ${type}`)
  }
})

const oneOf = (values: ReadonlyArray<string>): Kind<string> =>
  checked(values.map((value) => `\`${value}\``).join(", "), (raw) =>
    values.includes(raw) ? "" : `must be ${values.length > 1 ? "one of " : ""}${values.join(", ")}`
  )

/** The smallest and largest context the gateway serves with. */
export const MIN_CONTEXT_TOKENS = 2048
export const MAX_CONTEXT_TOKENS = 2_147_483_647

const host = checked("host name or address", (raw) => (isHostName(raw) ? "" : "must be a host name without whitespace"))
const port = integer(1, 65535)
const httpUrl = checked("http or https URL", (raw) => {
  const url = parseUrl(raw)
  const usable = url !== undefined && whatwgUrl(raw) && hostnameOf(url) !== ""
  return usable && (url.scheme === "http" || url.scheme === "https") ? "" : "must be an http or https URL"
})
const feedUrl: Kind<string> = {
  type: "https URL, or `off`",
  parse: (raw) => {
    const value = raw.trim()
    const problem = value === "" || value === "off" ? "" : feedUrlProblem(value)
    return problem === "" ? Result.succeed(value) : Result.fail(problem)
  }
}
const otlpEndpoint = checked("http or https URL", validateEndpoint)
const otlpHeaders = secret("`name=value`, separated by commas", (raw) => {
  const headers = parseHeaders(raw)
  return Result.isFailure(headers) ? headers.failure.message : ""
})
const otlpProtocol = oneOf(["http/protobuf"])

const SAVED = "the saved setting"
const MANAGED = "the managed one"

export const environment = {
  root: variable("LOCALBASE_ROOT", path, "", {
    defaultText: "see [data directory](#data-directory)",
    help: "Data directory"
  }),
  apiKey: variable("LOCALBASE_API_KEY", secret("secret"), undefined, {
    help: "**A key with every permission, which the gateway accepts.** Read when it starts. Leave it unset unless you mean that, and use `local-base keys` for keys with limits"
  }),
  gatewayHost: variable("LOCALBASE_HOST", host, undefined, {
    defaultText: SAVED,
    help: "Address the gateway listens on"
  }),
  gatewayPort: variable("LOCALBASE_PORT", port, undefined, {
    defaultText: SAVED,
    help: "Port the gateway listens on"
  }),
  llmHost: variable("LOCALBASE_LLM_HOST", host, undefined, {
    defaultText: SAVED,
    help: "Address of the chat runtime"
  }),
  llmPort: variable("LOCALBASE_LLM_PORT", port, undefined, {
    defaultText: SAVED,
    help: "Port of the chat runtime"
  }),
  sttHost: variable("LOCALBASE_STT_HOST", host, undefined, {
    defaultText: SAVED,
    help: "Address of the transcription runtime"
  }),
  sttPort: variable("LOCALBASE_STT_PORT", port, undefined, {
    defaultText: SAVED,
    help: "Port of the transcription runtime"
  }),
  ctxSize: variable("LOCALBASE_CTX_SIZE", integer(MIN_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS), undefined, {
    defaultText: SAVED,
    help: "Chat context limit, in tokens"
  }),
  defaultMaxTokens: variable("LOCALBASE_DEFAULT_MAX_TOKENS", integer(1, Number.MAX_SAFE_INTEGER), 4096, {
    defaultText: "4096",
    help: "Tokens to generate when a request doesn't say"
  }),
  computerName: variable("LOCALBASE_COMPUTER_NAME", text("text"), "", {
    defaultText: SAVED + ", or the host name",
    help: "Name to show for this computer"
  }),
  catalogFeedUrl: variable("LOCALBASE_CATALOG_FEED_URL", feedUrl, "", {
    defaultText: SAVED + ", or `off`",
    help: "[Catalog feed](user-catalog.md#the-catalog-feed) address"
  }),
  gpuWorkingSetGb: variable(
    "LOCALBASE_GPU_WORKING_SET_GB",
    number("number of GiB above 0", (n) => n > 0),
    undefined,
    { defaultText: "read from Metal", help: "[GPU memory limit](gpu-memory-limit.md) on Apple Silicon" }
  ),
  downloadCaFile: variable("LOCALBASE_DOWNLOAD_CA_FILE", certificates, "", {
    help: "PEM file of extra certificates to trust for downloads"
  }),
  downloadIdleTimeoutMs: variable("LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS", integer(1, Number.MAX_SAFE_INTEGER), 60_000, {
    defaultText: "60000",
    help: "How long a download may stall, in milliseconds"
  }),
  llamaServer: variable("LOCALBASE_LLAMA_SERVER", path, "", {
    defaultText: MANAGED,
    help: "Your own `llama-server`"
  }),
  whisperServer: variable("LOCALBASE_WHISPER_SERVER", path, "", {
    defaultText: MANAGED,
    help: "Your own `whisper-server`. One without `--vad` and `--no-language-probabilities` can make up words for silence, and gets no `prompt`"
  }),
  sdServer: variable("LOCALBASE_SD_SERVER", path, "", { defaultText: MANAGED, help: "Your own `sd-server`" }),
  ttsServer: variable("LOCALBASE_TTS_SERVER", path, "", { defaultText: MANAGED, help: "Your own `tts-server`" }),
  crispasr: variable("LOCALBASE_CRISPASR", path, "", { defaultText: MANAGED, help: "Your own `crispasr`" }),
  ffmpeg: variable("LOCALBASE_FFMPEG", path, "", { defaultText: MANAGED, help: "Your own `ffmpeg`" }),
  releaseUrl: variable("LOCALBASE_RELEASE_URL", text("URL"), "", {
    defaultText: "GitHub releases",
    help: "Where `upgrade` downloads a release from"
  }),
  releaseApiUrl: variable("LOCALBASE_RELEASE_API_URL", text("URL"), "", {
    defaultText: "the GitHub API",
    help: "Where `upgrade` looks up the latest release"
  }),
  deviceId: variable("LOCALBASE_DEVICE_ID", text("text"), "", {
    defaultText: "derived from the machine's ID",
    help: "Identifies this computer for choices saved per device, such as placement"
  }),
  secretsKeyFile: variable("LOCALBASE_SECRETS_KEY_FILE", path, "", {
    defaultText: "see [the key](secrets.md#the-key)",
    help: "File that holds the key to stored secrets, for a container. It is made if it isn't there"
  }),
  hfToken: variable("HF_TOKEN", secret("secret"), undefined, {
    help: "Hugging Face token, used when none is saved"
  }),
  hfEndpoint: variable("HF_ENDPOINT", httpUrl, "https://huggingface.co", {
    defaultText: "`https://huggingface.co`",
    help: "Hugging Face address, or a mirror's"
  }),

  otelEndpoint: variable("OTEL_EXPORTER_OTLP_ENDPOINT", otlpEndpoint, "", {
    defaultText: SAVED,
    help: "Collector to export [telemetry](operations.md#telemetry) to"
  }),
  otelTracesEndpoint: variable("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", otlpEndpoint, "", {
    defaultText: "the collector's `/v1/traces`",
    help: "Full address for traces"
  }),
  otelLogsEndpoint: variable("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", otlpEndpoint, "", {
    defaultText: "the collector's `/v1/logs`",
    help: "Full address for logs"
  }),
  otelHeaders: variable("OTEL_EXPORTER_OTLP_HEADERS", otlpHeaders, undefined, {
    defaultText: SAVED,
    help: "Headers to send the collector. Secret"
  }),
  otelTracesHeaders: variable("OTEL_EXPORTER_OTLP_TRACES_HEADERS", otlpHeaders, undefined, {
    help: "More headers for traces. Secret"
  }),
  otelLogsHeaders: variable("OTEL_EXPORTER_OTLP_LOGS_HEADERS", otlpHeaders, undefined, {
    help: "More headers for logs. Secret"
  }),
  otelProtocol: variable("OTEL_EXPORTER_OTLP_PROTOCOL", otlpProtocol, "", {
    defaultText: "`http/protobuf`",
    help: "Export protocol. Others are refused"
  }),
  otelTracesProtocol: variable("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", otlpProtocol, "", {
    defaultText: "`http/protobuf`",
    help: "The same, for traces"
  }),
  otelLogsProtocol: variable("OTEL_EXPORTER_OTLP_LOGS_PROTOCOL", otlpProtocol, "", {
    defaultText: "`http/protobuf`",
    help: "The same, for logs"
  }),
  otelTracesSampler: variable(
    "OTEL_TRACES_SAMPLER",
    oneOf([
      "always_on",
      "always_off",
      "traceidratio",
      "parentbased_always_on",
      "parentbased_always_off",
      "parentbased_traceidratio"
    ]),
    "",
    { defaultText: "`parentbased_traceidratio`", help: "Which traces to keep" }
  ),
  otelTracesSamplerArg: variable(
    "OTEL_TRACES_SAMPLER_ARG",
    number("number from 0 to 1", (n) => n >= 0 && n <= 1),
    undefined,
    { defaultText: "1", help: "Share of traces a `traceidratio` sampler keeps" }
  ),

  serviceId: variable("LOCALBASE_SERVICE_ID", text("text"), "", {
    audience: "internal",
    help: "The service a gateway was started by"
  }),
  serviceToken: variable("LOCALBASE_SERVICE_TOKEN", secret("secret"), undefined, {
    audience: "internal",
    help: "Proves to the CLI that a gateway is the one its service started"
  }),
  labDebugAddress: variable("LOCALBASE_LAB_DEBUG_ADDR", text("`host:port`"), "", {
    audience: "development",
    help: "Loopback address that serves process statistics"
  }),
  labHostFile: variable("LOCALBASE_LAB_HOST_FILE", path, "", {
    audience: "development",
    help: "JSON file that stands in for this computer's memory. No NVIDIA GPU is looked for"
  }),
  labStopStuck: variable("LOCALBASE_LAB_STOP_STUCK", text("text"), "", {
    audience: "development",
    help: "When set, a stop never finishes, to test its deadline"
  })
} as const

export const variables: ReadonlyArray<Variable<unknown>> = Object.values(environment)

const isOtel = (v: Variable<unknown>) => v.name.startsWith("OTEL_")

export const readVariable = <A>(v: Variable<A>): Effect.Effect<A, EnvironmentError> =>
  v.config.pipe(
    Effect.mapError(() => new EnvironmentError({ message: `${v.name}: could not be read` })),
    Effect.flatMap((value) => (Result.isSuccess(value) ? Effect.succeed(value.success) : Effect.fail(value.failure)))
  )

/** A variable's value in a command, which {@link checkEnvironment} found valid before it started. */
export const valueOf = <A>(v: Variable<A>): Effect.Effect<A> => Effect.orDie(readVariable(v))

/** A secret in the clear, or "" when unset, for the code that has to send it or compare it. */
export const secretOf = (v: Variable<Redacted.Redacted<string> | undefined>): Effect.Effect<string> =>
  Effect.map(valueOf(v), (value) => (value === undefined ? "" : Redacted.value(value)))

type Values<R> = { readonly [K in keyof R]: R[K] extends Variable<infer A> ? A : never }

/** Several variables at once; the failure names every one that is invalid. */
export const readVariables = <const R extends Readonly<Record<string, Variable<unknown>>>>(
  wanted: R
): Effect.Effect<Values<R>, EnvironmentError> =>
  Effect.gen(function* () {
    const values: Record<string, unknown> = {}
    const problems: Array<string> = []
    for (const [key, v] of Object.entries(wanted)) {
      const read = yield* Effect.result(readVariable(v))
      if (Result.isSuccess(read)) values[key] = read.success
      else problems.push(read.failure.message)
    }
    if (problems.length > 0) return yield* new EnvironmentError({ message: problems.join("; ") })
    return values as Values<R>
  })

/**
 * Refuses an invalid variable before a command starts. OTEL_* belongs to other programs too, so it is
 * checked only by commands that use it, and a setting meant for another can't block `stop`.
 */
export const checkEnvironment: Effect.Effect<void, EnvironmentError> = Effect.asVoid(
  readVariables(Object.fromEntries(variables.filter((v) => !isOtel(v)).map((v) => [v.name, v])))
)

/** A variable as it was set, or "": one whose name the user gave, or one the platform defines. */
export const namedVariable = (name: string): Effect.Effect<string> =>
  Config.String(name).pipe(Effect.orElseSucceed(() => ""))

export const platformVariable = (
  name: "HOME" | "USERPROFILE" | "LOCALAPPDATA" | "TMPDIR" | "XDG_CACHE_HOME" | "XDG_CONFIG_HOME" | "XDG_RUNTIME_DIR"
): Effect.Effect<string> => namedVariable(name)

/** ggml's switch against card memory that the processor can write to; runtime/gpuPin.ts says what LocalBase does with it. */
export const CARD_MEMORY_ONLY = "GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM"

/** Whether a service definition may set a variable. */
export const isForService = (name: string): boolean =>
  name.startsWith("OTEL_") || name === environment.secretsKeyFile.name || name === CARD_MEMORY_ONLY

/** The account's systemd runtime directory, or "". su and cron leave XDG_RUNTIME_DIR unset while it exists. */
export const linuxRuntimeDir: Effect.Effect<string> = Effect.map(platformVariable("XDG_RUNTIME_DIR"), (set) => {
  const standard = `/run/user/${process.getuid?.()}`
  return set !== "" ? set : existsSync(standard) ? standard : ""
})

/**
 * The variables a service definition carries, if they are set: OTEL_* and the card memory switch, as written,
 * and where the key to stored secrets is.
 */
export const variablesForService: Effect.Effect<Record<string, string>> = Effect.gen(function* () {
  const set: Record<string, string> = {}
  for (const { name } of variables.filter(isOtel)) {
    const value = yield* namedVariable(name)
    if (value !== "") set[name] = value
  }
  const keyFile = yield* namedVariable(environment.secretsKeyFile.name)
  // A service starts in another directory.
  if (keyFile !== "") set[environment.secretsKeyFile.name] = resolve(keyFile)
  const cardMemory = yield* namedVariable(CARD_MEMORY_ONLY)
  if (cardMemory !== "") set[CARD_MEMORY_ONLY] = cardMemory
  return set
})
