// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `serve` (cmd/localbase/serve.go): checks every flag before anything starts, then runs the gateway
 * (gatewayrun.run) with openEnv as its opener, so a fresh root gets a first configuration.
 */
import { Effect } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { type Ctx, inputf, type Option } from "../cli/cli.ts"
import { findError } from "../cli/printable.ts"
import * as Server from "../gatewayrun/run.ts"
import { type Cmd, intOpt } from "./common.ts"
import { canonicalOrSelf, resolve } from "../root/canonical.ts"
import { openEnv } from "./env.ts"
import { printLoginLink } from "./shared.ts"
import { stopsCleanlyOnSignal } from "./signals.ts"

const opt = (name: string, value: string, help: string): Option => ({ name, value, help })
const flag = (name: string, help: string): Option => ({ name, bool: true, help })

/** The runtimes of the port block, in its order (runtime.PortOrder). */
const PORT_ORDER = ["llm", "stt", "tts", "image", "video"] as const

export const serveCommand = (): Cmd => ({
  name: "serve",
  summary: "Start the unified LocalBase API gateway",
  options: [
    flag("install-missing", "Download selected models that are missing"),
    flag("allow-root", "Serve even as root, in a container that holds nothing else"),
    opt("host", "<host>", "Gateway host"),
    opt("port", "<port>", "Gateway port"),
    flag("llm", "Enable the LLM service (--no-llm disables it)"),
    flag("stt", "Enable the STT service (--no-stt disables it)"),
    flag("tts", "Enable speech generation (--no-tts disables it)"),
    flag("image", "Enable image generation (--no-image disables it)"),
    flag("video", "Enable video generation runtime (--no-video disables it)"),
    opt(
      "runtime-port-base",
      "<port>",
      "First of five backend ports in a row: LLM, STT, TTS, image, video (for a second gateway on this computer). A --<runtime>-port flag wins"
    ),
    opt("llm-host", "<host>", "llama-server host"),
    opt("llm-port", "<port>", "llama-server port"),
    opt("stt-host", "<host>", "whisper-server host"),
    opt("stt-port", "<port>", "whisper-server port"),
    opt("image-host", "<host>", "sd-server host"),
    opt("image-port", "<port>", "sd-server port"),
    opt("video-host", "<host>", "video sd-server host"),
    opt("video-port", "<port>", "video sd-server port"),
    opt("tts-host", "<host>", "tts-server host"),
    opt("tts-port", "<port>", "tts-server port"),
    opt("ctx-size", "<tokens>", "LLM context limit"),
    opt("inference-queue-capacity", "<requests>", "Maximum waiting requests per inference type"),
    opt("inference-queue-timeout-ms", "<milliseconds>", "Maximum inference queue wait"),
    opt("run-memory-limit-mib", "<MiB>", "Most one detached chat run may hold in memory (default 32)"),
    opt("runs-memory-limit-mib", "<MiB>", "Most all retained detached runs may hold in memory together (default 256)"),
    opt(
      "max-connections",
      "<connections>",
      "Maximum open connections, 0 for no cap (default: the configured value, or 4096)"
    ),
    opt(
      "max-connections-per-ip",
      "<connections>",
      "Maximum open connections from one address other than loopback, 0 for no cap (default: the configured value, or 256)"
    ),
    opt("stt-path", "<path>", "Whisper endpoint path"),
    opt("llm-model-file", "<file>", "LLM model filename override"),
    opt("stt-model-file", "<file>", "STT model filename override"),
    opt("tts-model-file", "<file>", "TTS backbone model filename override"),
    opt("image-model-file", "<file>", "Image model filename override"),
    flag(
      "auth",
      "Enable API key authentication (--no-auth disables it: local development only, on loopback, never tunneled)"
    ),
    opt("auth-mode", "<bearer|x-api-key|either>", "Authentication header mode"),
    flag("bypass-memory-check", "Start despite model memory warnings"),
    opt("log-level", "<debug|info|warn|error>", "Minimum event severity (default info)")
  ],
  run: serve
})

const SLOG_LEVELS: Readonly<Record<string, number>> = { DEBUG: -4, INFO: 0, WARN: 4, ERROR: 8 }

/**
 * slog.Level's UnmarshalText: a level's name in any case, optionally with a signed offset
 * ("warn+2"); undefined for anything else.
 */
export const parseSlogLevel = (s: string): number | undefined => {
  const m = /^([A-Za-z]+)(?:([+-])(\d+))?$/.exec(s)
  if (m === null) return undefined
  const base = SLOG_LEVELS[(m[1] ?? "").toUpperCase()]
  if (base === undefined) return undefined
  const off = m[3] === undefined ? 0 : Number(m[3])
  return m[2] === "-" ? base - off : base + off
}

const AUTH_MODES = ["bearer", "x-api-key", "either"] as const
const isAuthMode = (s: string): s is (typeof AUTH_MODES)[number] => (AUTH_MODES as ReadonlyArray<string>).includes(s)

/** serve's flags, checked before anything starts (Go's serveOptions). */
export const serveOptions = Effect.fn("cmd.serveOptions")(function* (c: Ctx) {
  let logLevel: number | undefined
  // What slog reads is accepted as before (any case); the rest would quietly have been info.
  const level = c.string("log-level")
  if (level !== "") {
    logLevel = parseSlogLevel(level)
    if (logLevel === undefined) {
      return yield* inputf(`log-level: Invalid option: expected one of "debug"|"info"|"warn"|"error"`)
    }
  }
  const port = yield* intOpt(c, "port", 1, 65535)
  const llmPort = yield* intOpt(c, "llm-port", 1, 65535)
  const runtimePortBase = yield* intOpt(c, "runtime-port-base", 1, 65535 - (PORT_ORDER.length - 1))
  const ctxSize = yield* intOpt(c, "ctx-size", 2048, 2_147_483_647)
  const queueCapacity = yield* intOpt(c, "inference-queue-capacity", 1, 10_000)
  const queueTimeoutMs = yield* intOpt(c, "inference-queue-timeout-ms", 1, 3_600_000)
  const runMemory = yield* intOpt(c, "run-memory-limit-mib", 1, 1 << 20)
  const runsMemory = yield* intOpt(c, "runs-memory-limit-mib", 1, 1 << 20)
  const authMode = c.string("auth-mode") === "" ? "either" : c.string("auth-mode")
  if (!isAuthMode(authMode)) {
    return yield* inputf(`Invalid --auth-mode value: ${authMode}. Expected bearer|x-api-key|either`)
  }
  const authOn = c.optBool("auth")
  const noAuth = authOn === false
  // A media runtime that is off takes no host or port, as before.
  const media: Record<string, Server.MediaOptions> = {}
  for (const name of ["stt", "tts", "image", "video"]) {
    if (c.optBool(name) === false) {
      media[name] = { off: true }
      continue
    }
    const host = c.string(`${name}-host`)
    const mediaPort = c.has(`${name}-port`) ? yield* intOpt(c, `${name}-port`, 1, 65535) : undefined
    media[name] = { host, port: mediaPort ?? 0 }
  }
  const maxConnections = c.has("max-connections") ? yield* intOpt(c, "max-connections", 0, 10_000_000) : undefined
  const maxConnectionsPerIp = c.has("max-connections-per-ip")
    ? yield* intOpt(c, "max-connections-per-ip", 0, 10_000_000)
    : undefined
  const mib = (n: number | undefined) => (n === undefined ? undefined : n * (1 << 20))
  // The root openEnv opens, so the run serves that root and no other.
  const root = yield* canonicalOrSelf(yield* resolve(c.global.root))
  const options: Server.ServeOptions = {
    root,
    allowRoot: c.bool("allow-root"),
    host: c.has("host") && c.string("host") !== "" ? c.string("host") : undefined,
    port,
    llmHost: c.string("llm-host") === "" ? undefined : c.string("llm-host"),
    llmPort,
    runtimePortBase,
    ctxSize,
    queueCapacity,
    queueTimeoutMs,
    llmModelFile: c.string("llm-model-file") === "" ? undefined : c.string("llm-model-file"),
    installMissing: c.bool("install-missing"),
    bypassMemoryCheck: c.bool("bypass-memory-check"),
    eventsToStderr: !c.global.json,
    logLevel,
    runMemoryLimit: mib(runMemory),
    runsMemoryLimit: mib(runsMemory),
    auth: !noAuth,
    authMode,
    media,
    maxConnections,
    maxConnectionsPerIp
  }
  return options
})

/** serve's output (Go's serveReporter): a line for each under --json, else what a person reads. */
export const serveReporter = (c: Ctx): Server.Reporter => ({
  streaming: () => {
    if (c.global.json) c.streaming()
  },
  started: (baseURL, enabled, loginLink) => {
    if (c.global.json) {
      const line: Record<string, unknown> = { event: "started", baseUrl: baseURL, enabled }
      if (loginLink !== "") line["loginLink"] = loginLink
      c.line(line)
      return
    }
    c.info`LocalBase gateway listening on ${baseURL}`
    printLoginLink(c, loginLink)
  },
  stopped: () => {
    if (c.global.json) c.line({ event: "stopped", exitCode: 0 })
  }
})

const serve = (c: Ctx) =>
  Effect.gen(function* () {
    const options = yield* serveOptions(c)
    const reporter = serveReporter(c)
    // openEnv, as Go's opener: the store it opens closes again before the run opens its own.
    const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
    const open = Effect.scoped(Effect.asVoid(openEnv(c.global.root, c.stderr))).pipe(
      Effect.mapError((cause) => new Server.OpenFailed({ cause })),
      Effect.provide(services)
    )
    yield* Server.run({
      ...options,
      open,
      reporter: {
        ...reporter,
        stopped: () => {
          // A run that stopped as it was asked to exits 0, as Go's serve does.
          stopsCleanlyOnSignal()
          reporter.stopped()
        }
      }
    }).pipe(
      Effect.catch((err) => {
        if (err instanceof Server.BadInput) return Effect.fail(inputf(err.message))
        if (err instanceof Server.OpenFailed) return Effect.fail(err.cause)
        const bad = findError(err, (x): x is Server.BadInput => x instanceof Server.BadInput)
        return Effect.fail(bad !== undefined ? inputf(bad.message) : err)
      })
    )
    return undefined
  })
