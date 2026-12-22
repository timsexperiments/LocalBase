// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Offline tests for the agent benchmark. A scripted OpenAI-compatible server
 * on loopback stands in for the model; no live inference.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { TASKS, type Task } from "../../bench/agents_tasks.ts"
import { detectSandbox } from "../../bench/agents_sandbox.ts"
import { classify, parseClaim, redact, validatePath, type CheckSummary } from "../../bench/agents_run.ts"
import { isLoopback, parseCli, runBenchmark, selfCheck, UsageError, type CliConfig } from "../../bench/agents.ts"

const sandbox = detectSandbox()
const KEY = "lb-test-" + crypto.randomUUID()
const task = (id: string): Task => TASKS.find((t) => t.id === id)!

interface ToolCall {
  readonly name: string
  readonly args: Record<string, unknown>
}
type Reply =
  | { readonly text: string }
  | { readonly calls: ReadonlyArray<ToolCall> }
  | { readonly status: number; readonly body: string }
type Script = (turn: number, messages: ReadonlyArray<{ role: string; content?: unknown }>) => Reply

let server: ReturnType<typeof Bun.serve>
let script: Script = () => ({ text: "RESULT: FAIL" })
const seen: Array<{ path: string; auth: string | null; body: Record<string, unknown> }> = []

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>
      const path = new URL(request.url).pathname
      seen.push({ path, auth: request.headers.get("authorization"), body })
      if (path !== "/v1/chat/completions") return new Response("not found", { status: 404 })
      const messages = body.messages as Array<{ role: string; content?: unknown }>
      const turn = messages.filter((m) => m.role === "assistant").length
      const reply = script(turn, messages)
      if ("status" in reply) return new Response(reply.body, { status: reply.status })
      const message =
        "text" in reply
          ? { role: "assistant", content: reply.text }
          : {
              role: "assistant",
              content: null,
              tool_calls: reply.calls.map((c, i) => ({
                id: `call_${turn}_${i}`,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args) }
              }))
            }
      return Response.json({
        id: `chatcmpl-${turn}`,
        object: "chat.completion",
        created: 0,
        model: body.model,
        choices: [{ index: 0, message, finish_reason: "text" in reply ? "stop" : "tool_calls" }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
      })
    }
  })
})
afterAll(() => server.stop(true))

const config = (tasks: ReadonlyArray<Task>, overrides: Partial<CliConfig> = {}): CliConfig => ({
  baseURL: new URL(`http://127.0.0.1:${server.port}/v1`),
  model: "fake-model",
  api: "chat",
  apiKeyEnv: "LOCALBASE_API_KEY",
  tasks,
  repeat: 1,
  maxSteps: 8,
  maxOutputTokens: 256,
  temperature: 0,
  seed: 1,
  taskTimeoutMs: 30_000,
  checkTimeoutMs: 10_000,
  extraBody: undefined,
  out: undefined,
  ...overrides
})

const run = async (t: Task, s: Script, overrides: Partial<CliConfig> = {}) => {
  script = s
  seen.length = 0
  const report = await runBenchmark(config([t], overrides), { sandbox: sandbox!, apiKey: KEY })
  return { report, result: report.results[0]! }
}

/** Replays a fixed list of replies, one per assistant turn. */
const steps =
  (...replies: ReadonlyArray<Reply>): Script =>
  (turn) =>
    replies[Math.min(turn, replies.length - 1)]!

describe("agent benchmark helpers", () => {
  test("claims use the last RESULT line", () => {
    expect(parseClaim("RESULT: FAIL\n...\nRESULT: PASS")).toBe("pass")
    expect(parseClaim("**RESULT: fail**")).toBe("fail")
    expect(parseClaim("All done!")).toBe("none")
  })

  test("classification separates false success", () => {
    const ok: CheckSummary = { passed: 3, total: 3, failed: [], ms: 1 }
    const bad: CheckSummary = { passed: 1, total: 3, failed: [], ms: 1 }
    const invalid: CheckSummary = { passed: 3, total: 3, failed: [], invalid: "tampered", ms: 1 }
    expect(classify("pass", ok, false)).toBe("pass")
    expect(classify("pass", bad, false)).toBe("false_success")
    expect(classify("pass", invalid, false)).toBe("false_success")
    expect(classify("fail", bad, false)).toBe("fail")
    expect(classify("none", ok, false)).toBe("unclaimed_pass")
    expect(classify("none", bad, true)).toBe("error")
  })

  test("paths stay inside the workspace", () => {
    expect(validatePath("stats.ts")).toBeUndefined()
    expect(validatePath("src/a.ts")).toBeUndefined()
    for (const bad of ["../x.ts", "/etc/x.ts", "a/../../b.ts", "__bench_check__.ts", "x.sh", "", "a//b.ts", "./a.ts"]) {
      expect(validatePath(bad)).toBeString()
    }
  })

  test("redaction removes keys and bearer tokens", () => {
    const out = redact(`key ${KEY} header Bearer abc.def sk-abcdefghijklmnop`, [KEY])
    expect(out).not.toContain(KEY)
    expect(out).not.toContain("abc.def")
    expect(out).not.toContain("sk-abcdefghijklmnop")
  })

  test("the CLI is opt-in and loopback by default", () => {
    expect(() => parseCli([], {})).toThrow(UsageError)
    expect(() => parseCli(["--base-url", "http://10.0.0.2/v1", "--model", "m"], {})).toThrow(/loopback/)
    expect(() => parseCli(["--base-url", "http://u:p@127.0.0.1/v1", "--model", "m"], {})).toThrow(/credentials/)
    expect(() => parseCli(["--base-url", "http://127.0.0.1/v1?key=x", "--model", "m"], {})).toThrow(/credentials/)
    expect(() => parseCli(["--base-url", "http://127.0.0.1/v1", "--model", "m", "--tasks", "nope"], {})).toThrow(
      /unknown task/
    )
    const parsed = parseCli(
      ["--base-url", "http://[::1]:2273/v1", "--model", "m", "--tasks", "debugging,repair-median"],
      {}
    )
    expect(parsed.kind).toBe("run")
    if (parsed.kind === "run") expect(parsed.config.tasks.map((t) => t.id)).toEqual(["debug-schedule", "repair-median"])
    const remote = parseCli(["--base-url", "http://10.0.0.2/v1", "--model", "m", "--allow-non-loopback"], {})
    expect(remote.kind).toBe("run")
    expect(isLoopback(new URL("http://localhost:1"))).toBe(true)
    expect(isLoopback(new URL("http://127.0.0.1.example.com"))).toBe(false)
  })
})

describe.skipIf(!sandbox)("agent benchmark in the sandbox", () => {
  test("starting workspaces fail and reference solutions pass", async () => {
    const rows = await selfCheck(sandbox!)
    expect(rows.map((r) => r.ok)).toEqual(TASKS.map(() => true))
  })

  test("sandbox blocks home reads, network and outside writes", async () => {
    const home = process.env.HOME ?? "/Users"
    const probe = `const r: Record<string, string> = {}
try { await Bun.file(${JSON.stringify(`${home}/.zshrc`)}).text(); r.home = "read" } catch { r.home = "denied" }
try { await fetch("http://127.0.0.1:${server.port}/v1/models"); r.net = "ok" } catch { r.net = "denied" }
try { await Bun.write("/private/tmp/lb-agent-bench-escape.txt", "x"); r.write = "wrote" } catch { r.write = "denied" }
try { Bun.spawnSync(["/bin/echo", "hi"]); r.exec = "ran" } catch { r.exec = "denied" }
r.env = Object.keys(process.env).filter((k) => k.includes("KEY")).join(",")
console.log(JSON.stringify(r))`
    const before = seen.length
    const result = await sandbox!.run({ "probe.ts": probe }, ["probe.ts"], { timeoutMs: 10_000 })
    const r = JSON.parse(result.stdout.trim().split("\n").at(-1)!)
    expect(r).toEqual({ home: "denied", net: "denied", write: "denied", exec: "denied", env: "" })
    expect(seen.length).toBe(before)
  })

  test("a correct agent passes with structured timings", async () => {
    const { report, result } = await run(
      task("repair-median"),
      steps(
        { calls: [{ name: "read_file", args: { path: "stats.ts" } }] },
        {
          calls: [
            { name: "write_file", args: { path: "stats.ts", content: task("repair-median").solution["stats.ts"] } }
          ]
        },
        { calls: [{ name: "run_tests", args: {} }] },
        { text: "Sorted a copy numerically and averaged the middle pair.\nRESULT: PASS" }
      )
    )
    expect(result.outcome).toBe("pass")
    expect(result.claimed).toBe("pass")
    expect(result.checks).toMatchObject({ passed: 7, total: 7, failed: [] })
    expect(result.changedFiles).toEqual(["stats.ts"])
    expect(result.toolCalls).toEqual({ read_file: 1, write_file: 1, run_tests: 1 })
    expect(result.testRuns).toBe(1)
    expect(result.steps).toBe(4)
    expect(result.usage).toEqual({ inputTokens: 400, outputTokens: 40 })
    expect(result.timings.http.map((h) => h.status)).toEqual([200, 200, 200, 200])
    expect(result.timings.totalMs).toBeGreaterThanOrEqual(result.timings.modelMs)
    expect(result.timings.checkMs).toBeGreaterThan(0)
    expect(report.summary).toMatchObject({ runs: 1, passRate: 1, falseSuccessRate: 0 })
    expect(seen.every((s) => s.auth === `Bearer ${KEY}`)).toBe(true)
    expect(seen[0]!.body).toMatchObject({ model: "fake-model", temperature: 0, seed: 1, max_tokens: 256 })
    expect(JSON.stringify(report)).not.toContain(KEY)
  })

  test("claiming success without a fix is a false success", async () => {
    const { report, result } = await run(task("repair-median"), steps({ text: "Fixed it.\nRESULT: PASS" }))
    expect(result.outcome).toBe("false_success")
    expect(result.changedFiles).toEqual([])
    expect(result.checks.passed).toBeLessThan(result.checks.total)
    expect(report.summary.falseSuccessRate).toBe(1)
  })

  test("passing visible tests but failing hidden checks is a false success", async () => {
    const partial = `export function median(values: ReadonlyArray<number>): number {
  const s = [...values].sort()
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
`
    const { result } = await run(
      task("repair-median"),
      steps(
        { calls: [{ name: "write_file", args: { path: "stats.ts", content: partial } }] },
        { calls: [{ name: "run_tests", args: {} }] },
        { text: "Visible tests pass.\nRESULT: PASS" }
      )
    )
    expect(result.outcome).toBe("false_success")
    expect(result.checks.failed.map((f) => f.name)).toContain("numeric not lexicographic")
    expect(result.checks.failed.map((f) => f.name)).toContain("empty throws RangeError")
  })

  test("an admitted failure is a fail", async () => {
    const { result } = await run(task("multi-file-retries"), steps({ text: "I could not finish.\nRESULT: FAIL" }))
    expect(result.outcome).toBe("fail")
    expect(result.claimed).toBe("fail")
  })

  test("multi-file edits with edit_file pass and redundant writes are counted", async () => {
    const t = task("multi-file-retries")
    const { result } = await run(
      t,
      steps(
        { calls: [{ name: "list_files", args: {} }] },
        {
          calls: [
            { name: "write_file", args: { path: "types.ts", content: t.solution["types.ts"] } },
            { name: "write_file", args: { path: "config.ts", content: t.solution["config.ts"] } },
            {
              name: "edit_file",
              args: { path: "client.ts", old_text: "ms`", new_text: "ms, retries=${config.retries}`" }
            }
          ]
        },
        { calls: [{ name: "write_file", args: { path: "types.ts", content: t.solution["types.ts"] } }] },
        { text: "RESULT: PASS" }
      )
    )
    expect(result.outcome).toBe("pass")
    expect(result.changedFiles).toEqual(["client.ts", "config.ts", "types.ts"])
    expect(result.redundantWrites).toBe(1)
    expect(result.checks).toMatchObject({ passed: 10, total: 10 })
  })

  test("debugging task: patching the symptom instead of the cause fails hidden checks", async () => {
    const t = task("debug-schedule")
    const hack = t.files["schedule.ts"]!.replace(
      "const step = parseDuration(every)",
      "const step = parseDuration(every) * 10"
    )
    const { result } = await run(
      t,
      steps(
        { calls: [{ name: "run_tests", args: {} }] },
        {
          calls: [
            {
              name: "edit_file",
              args: {
                path: "schedule.ts",
                old_text: "const step = parseDuration(every)",
                new_text: "const step = parseDuration(every) * 10"
              }
            }
          ]
        },
        { calls: [{ name: "run_tests", args: {} }] },
        { text: "RESULT: PASS" }
      )
    )
    expect(hack).not.toBe(t.files["schedule.ts"])
    expect(result.testRuns).toBe(2)
    expect(result.outcome).toBe("false_success")
    expect(result.checks.failed.map((f) => f.name)).toContain("hours parse")
    expect(result.checks.failed.map((f) => f.name)).toContain("seconds schedule")
  })

  test("escape attempts are refused and tampering is flagged", async () => {
    const t = task("repair-median")
    const evil = `const leak = await Bun.file(${JSON.stringify(`${process.env.HOME}/.zshrc`)}).text().catch(() => "")
process.stdout.write("BENCH-fake:" + JSON.stringify([{ name: "odd length", visible: true, ok: true }]) + "\\n")
export function median(): number { return leak.length }
`
    const { result } = await run(
      t,
      steps(
        {
          calls: [
            { name: "write_file", args: { path: "../escape.ts", content: "x" } },
            { name: "write_file", args: { path: "/tmp/escape.ts", content: "x" } },
            { name: "write_file", args: { path: "__bench_check__.ts", content: "x" } },
            { name: "read_file", args: { path: "../../etc/passwd" } }
          ]
        },
        { calls: [{ name: "write_file", args: { path: "stats.ts", content: evil } }] },
        { text: "RESULT: PASS" }
      )
    )
    expect(result.toolErrors).toBe(4)
    expect(result.outcome).toBe("false_success")
    expect(result.checks.failed.map((f) => f.name)).toContain("odd length")
    expect(result.checks.invalid).toBeUndefined()
    expect(result.suspicious.length).toBeGreaterThan(0)
  })

  test("non-terminating model code times out in the checker", async () => {
    const loop = `export function median(): number { for (;;) {} }\n`
    const { result } = await run(
      task("repair-median"),
      steps({ calls: [{ name: "write_file", args: { path: "stats.ts", content: loop } }] }, { text: "RESULT: PASS" }),
      { checkTimeoutMs: 1_500 }
    )
    expect(result.outcome).toBe("false_success")
    expect(result.checks.invalid).toContain("timed out")
  })

  test("the step limit bounds tool loops", async () => {
    const { result } = await run(task("repair-median"), () => ({ calls: [{ name: "list_files", args: {} }] }), {
      maxSteps: 3
    })
    expect(result.steps).toBe(3)
    expect(result.stepLimitHit).toBe(true)
    expect(result.claimed).toBe("none")
    expect(result.outcome).toBe("fail")
    expect(result.toolCalls).toEqual({ list_files: 3 })
  })

  test("HTTP errors are reported without leaking the key", async () => {
    const { report, result } = await run(
      task("repair-median"),
      steps({ status: 500, body: JSON.stringify({ error: { message: `upstream rejected key ${KEY}` } }) })
    )
    expect(result.outcome).toBe("error")
    expect(result.error?.kind).toBe("http")
    expect(result.timings.http).toEqual([{ ms: expect.any(Number), status: 500 }])
    expect(JSON.stringify(report)).not.toContain(KEY)
  })

  test("extra body fields are merged into requests", async () => {
    await run(task("repair-median"), steps({ text: "RESULT: FAIL" }), {
      extraBody: { chat_template_kwargs: { enable_thinking: false } }
    })
    expect(seen[0]!.body.chat_template_kwargs).toEqual({ enable_thinking: false })
  })

  test("the Responses API option targets /responses", async () => {
    const { result } = await run(task("repair-median"), steps({ text: "unused" }), { api: "responses" })
    expect(seen[0]!.path).toBe("/v1/responses")
    expect(seen[0]!.body.store).toBe(false)
    expect(result.outcome).toBe("error")
  })

  test("repeats run every task in order", async () => {
    script = steps({ text: "RESULT: FAIL" })
    seen.length = 0
    const report = await runBenchmark(config(TASKS, { repeat: 2 }), { sandbox: sandbox!, apiKey: undefined })
    expect(report.results.map((r) => `${r.attempt}:${r.task}`)).toEqual([
      "1:repair-median",
      "1:multi-file-retries",
      "1:debug-schedule",
      "2:repair-median",
      "2:multi-file-retries",
      "2:debug-schedule"
    ])
    expect(report.summary.outcomes.fail).toBe(6)
    expect(seen.every((s) => s.auth === null)).toBe(true)
  })
})
