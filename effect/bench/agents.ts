// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Opt-in coding-agent benchmark against a local OpenAI-compatible endpoint.
 * Never runs as part of `bun test`. See docs/agent-benchmark.md.
 *
 *   LOCALBASE_API_KEY=... bun bench/agents.ts --base-url http://127.0.0.1:2273/v1 --model <id>
 *   bun bench/agents.ts --self-check
 */
import { parseArgs } from "node:util"
import { writeFileSync } from "node:fs"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { LanguageModel } from "ai"
import { TASKS, type Task } from "./agents_tasks.ts"
import { detectSandbox, type Sandbox } from "./agents_sandbox.ts"
import { HttpRecorder, redact, runChecks, runTask, summarize, type TaskReport } from "./agents_run.ts"

export const BENCH_VERSION = 1

export class UsageError extends Error {}

export interface CliConfig {
  readonly baseURL: URL
  readonly model: string
  readonly api: "chat" | "responses"
  readonly apiKeyEnv: string
  readonly tasks: ReadonlyArray<Task>
  readonly repeat: number
  readonly maxSteps: number
  readonly maxOutputTokens: number
  readonly temperature: number
  readonly seed: number
  readonly taskTimeoutMs: number
  readonly checkTimeoutMs: number
  readonly extraBody: Readonly<Record<string, unknown>> | undefined
  readonly out: string | undefined
}

const int = (name: string, value: string | undefined, fallback: number, min: number, max: number): number => {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max)
    throw new UsageError(`--${name} must be an integer from ${min} to ${max}`)
  return n
}

export const isLoopback = (url: URL): boolean => {
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host)
}

export const parseCli = (argv: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "base-url": { type: "string" },
      model: { type: "string" },
      api: { type: "string" },
      "api-key-env": { type: "string" },
      tasks: { type: "string" },
      repeat: { type: "string" },
      "max-steps": { type: "string" },
      "max-output-tokens": { type: "string" },
      temperature: { type: "string" },
      seed: { type: "string" },
      "task-timeout": { type: "string" },
      "check-timeout": { type: "string" },
      "extra-body": { type: "string" },
      out: { type: "string" },
      "allow-non-loopback": { type: "boolean", default: false },
      "self-check": { type: "boolean", default: false },
      list: { type: "boolean", default: false }
    },
    strict: true
  })
  if (values.list) return { kind: "list" as const }
  if (values["self-check"]) return { kind: "self-check" as const }
  const rawBase = values["base-url"] ?? env.LOCALBASE_BASE_URL
  const model = values.model ?? env.LOCALBASE_CHAT_MODEL
  if (!rawBase || !model)
    throw new UsageError("pass --base-url and --model (or LOCALBASE_BASE_URL and LOCALBASE_CHAT_MODEL)")
  let baseURL: URL
  try {
    baseURL = new URL(rawBase)
  } catch {
    throw new UsageError("--base-url is not a valid URL")
  }
  if (baseURL.protocol !== "http:" && baseURL.protocol !== "https:")
    throw new UsageError("--base-url must be http or https")
  if (baseURL.username || baseURL.password || baseURL.search)
    throw new UsageError("--base-url must not contain credentials or a query; use --api-key-env")
  if (!isLoopback(baseURL) && !values["allow-non-loopback"])
    throw new UsageError("--base-url is not a loopback address; pass --allow-non-loopback to benchmark another host")
  const api = values.api ?? "chat"
  if (api !== "chat" && api !== "responses") throw new UsageError("--api must be chat or responses")
  const wanted = values.tasks
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const tasks = wanted ? wanted.map((id) => TASKS.find((t) => t.id === id || t.category === id)) : [...TASKS]
  if (tasks.some((t) => t === undefined))
    throw new UsageError(`unknown task; use --list (${TASKS.map((t) => t.id).join(", ")})`)
  const temperature = values.temperature === undefined ? 0 : Number(values.temperature)
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
    throw new UsageError("--temperature must be 0-2")
  let extraBody: Record<string, unknown> | undefined
  if (values["extra-body"] !== undefined) {
    try {
      extraBody = JSON.parse(values["extra-body"])
    } catch {
      throw new UsageError("--extra-body must be a JSON object")
    }
    if (typeof extraBody !== "object" || extraBody === null || Array.isArray(extraBody))
      throw new UsageError("--extra-body must be a JSON object")
  }
  const config: CliConfig = {
    baseURL,
    model,
    api,
    apiKeyEnv: values["api-key-env"] ?? "LOCALBASE_API_KEY",
    tasks: [...new Set(tasks as Array<Task>)],
    repeat: int("repeat", values.repeat, 1, 1, 20),
    maxSteps: int("max-steps", values["max-steps"], 12, 1, 50),
    maxOutputTokens: int("max-output-tokens", values["max-output-tokens"], 2048, 64, 32768),
    temperature,
    seed: int("seed", values.seed, 1, 0, 2 ** 31 - 1),
    taskTimeoutMs: int("task-timeout", values["task-timeout"], 300, 5, 3600) * 1000,
    checkTimeoutMs: int("check-timeout", values["check-timeout"], 20, 1, 120) * 1000,
    extraBody,
    out: values.out
  }
  return { kind: "run" as const, config }
}

export const buildModel = (
  config: CliConfig,
  apiKey: string | undefined,
  http: HttpRecorder,
  fetchImpl: typeof fetch = fetch
): LanguageModel => {
  const baseURL = config.baseURL.toString().replace(/\/$/, "")
  const wrapped = http.wrap(fetchImpl, config.extraBody)
  if (config.api === "responses") {
    return createOpenAI({ baseURL, apiKey: apiKey ?? "unused", fetch: wrapped }).responses(config.model)
  }
  return createOpenAICompatible({
    name: "bench",
    baseURL,
    ...(apiKey ? { apiKey } : {}),
    includeUsage: true,
    fetch: wrapped
  }).chatModel(config.model)
}

export interface BenchReport {
  readonly version: number
  readonly startedAt: string
  readonly endpoint: { readonly origin: string; readonly path: string; readonly api: string; readonly model: string }
  readonly settings: Record<string, unknown>
  readonly environment: Record<string, string>
  readonly summary: ReturnType<typeof summarize>
  readonly results: ReadonlyArray<TaskReport>
}

export const runBenchmark = async (
  config: CliConfig,
  options: {
    readonly sandbox: Sandbox
    readonly apiKey: string | undefined
    readonly fetch?: typeof fetch
    readonly log?: (line: string) => void
  }
): Promise<BenchReport> => {
  const http = new HttpRecorder()
  const model = buildModel(config, options.apiKey, http, options.fetch)
  const secrets = options.apiKey ? [options.apiKey] : []
  const startedAt = new Date().toISOString()
  const results: Array<TaskReport> = []
  for (let attempt = 1; attempt <= config.repeat; attempt++) {
    for (const task of config.tasks) {
      options.log?.(`[${attempt}/${config.repeat}] ${task.id} ...`)
      const report = await runTask(task, attempt, {
        model,
        sandbox: options.sandbox,
        maxSteps: config.maxSteps,
        maxOutputTokens: config.maxOutputTokens,
        temperature: config.temperature,
        seed: config.seed,
        taskTimeoutMs: config.taskTimeoutMs,
        checkTimeoutMs: config.checkTimeoutMs,
        secrets,
        http,
        ...(config.api === "responses" ? { providerOptions: { openai: { store: false } } } : {})
      })
      options.log?.(
        `[${attempt}/${config.repeat}] ${task.id}: ${report.outcome} (${report.checks.passed}/${report.checks.total} checks, ${report.steps} steps, ${Math.round(report.timings.totalMs)} ms)`
      )
      results.push(report)
    }
  }
  return {
    version: BENCH_VERSION,
    startedAt,
    endpoint: {
      origin: config.baseURL.origin,
      path: config.baseURL.pathname,
      api: config.api,
      model: config.model
    },
    settings: {
      tasks: config.tasks.map((t) => t.id),
      repeat: config.repeat,
      maxSteps: config.maxSteps,
      maxOutputTokens: config.maxOutputTokens,
      temperature: config.temperature,
      seed: config.seed,
      taskTimeoutMs: config.taskTimeoutMs,
      checkTimeoutMs: config.checkTimeoutMs,
      extraBodyKeys: Object.keys(config.extraBody ?? {}),
      apiKeyEnv: config.apiKeyEnv,
      apiKeyPresent: options.apiKey !== undefined
    },
    environment: { bun: Bun.version, platform: `${process.platform}-${process.arch}`, sandbox: options.sandbox.kind },
    summary: summarize(results),
    results: JSON.parse(redact(JSON.stringify(results), secrets)) as Array<TaskReport>
  }
}

/** Verifies the sandbox and every checker: starting files must fail, reference solutions must pass. */
export const selfCheck = async (sandbox: Sandbox, timeoutMs = 20_000) => {
  const rows: Array<{ task: string; start: string; solution: string; ok: boolean }> = []
  for (const task of TASKS) {
    const start = await runChecks(task, new Map(Object.entries(task.files)), sandbox, "all", timeoutMs)
    const solved = await runChecks(
      task,
      new Map(Object.entries({ ...task.files, ...task.solution })),
      sandbox,
      "all",
      timeoutMs
    )
    const visibleStart = await runChecks(task, new Map(Object.entries(task.files)), sandbox, "visible", timeoutMs)
    rows.push({
      task: task.id,
      start: `${start.summary.passed}/${start.summary.total}`,
      solution: `${solved.summary.passed}/${solved.summary.total}`,
      ok:
        start.summary.invalid === undefined &&
        start.summary.passed < start.summary.total &&
        visibleStart.summary.passed < visibleStart.summary.total &&
        solved.summary.invalid === undefined &&
        solved.summary.passed === solved.summary.total
    })
  }
  return rows
}

const main = async (): Promise<number> => {
  let parsed: ReturnType<typeof parseCli>
  try {
    parsed = parseCli(Bun.argv.slice(2), process.env)
  } catch (error) {
    console.error(`agents bench: ${(error as Error).message}`)
    return 2
  }
  if (parsed.kind === "list") {
    for (const t of TASKS) console.log(`${t.id}\t${t.category}\t${t.cases.length} checks`)
    return 0
  }
  const sandbox = detectSandbox()
  if (!sandbox) {
    console.error("agents bench: no OS sandbox (sandbox-exec on macOS, bwrap on Linux); refusing to run model code")
    return 2
  }
  if (parsed.kind === "self-check") {
    const rows = await selfCheck(sandbox)
    console.log(JSON.stringify({ sandbox: sandbox.kind, rows }, null, 2))
    return rows.every((r) => r.ok) ? 0 : 1
  }
  const { config } = parsed
  const apiKey = process.env[config.apiKeyEnv] || undefined
  const report = await runBenchmark(config, { sandbox, apiKey, log: (line) => console.error(line) })
  const text = JSON.stringify(report, null, 2)
  if (config.out) writeFileSync(config.out, `${text}\n`, { mode: 0o600, flag: "wx" })
  console.log(text)
  return 0
}

if (import.meta.main) process.exit(await main())
