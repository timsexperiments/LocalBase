// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What commands print: hostile values, exact numbers and output nothing can take. */
import { expect, test } from "bun:test"
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { Writable } from "node:stream"
import { Ctx } from "../../src/cli/cli.ts"
import { gpuLines } from "../../src/cmd/doctor.ts"
import { writeOut } from "../../src/cmd/logs.ts"
import { printUsage } from "../../src/cmd/usage.ts"
import { specs } from "../../src/memory/specs.ts"
import type { Report } from "../../src/usage/usage.ts"
import { setEnv } from "../effects.ts"
import { REPO } from "../fixture.ts"
import { nvidiaGpu } from "../memory/gpus.ts"
import { capture, run, sandbox } from "./harness.ts"

const box = sandbox()

/** The line that could still move the cursor, reorder text or fake a line; "" when there is none. */
const unsafeLine = (out: string): string =>
  out.split("\n").find((l) => /[\x00\x07\x1b\u009b\u202e\u2028]/.test(l) || l.trim().startsWith("FAKE-LINE")) ?? ""

// Each command that prints a value someone else chose, given one: as an argument, or stored in the root by a
// command before. A command may refuse it, or fail; either way what it prints is safe.
test.each([
  ["erase and a fake line", "x\x1b[2K\nFAKE-LINE"],
  ["c1 control", "x\u009b1A"],
  ["reversed text", "x\u202ey"],
  ["line separator", "x\u2028y"],
  ["nul", "a\x00b"]
])("commands print hostile values safely: %s", async (_name, hostile) => {
  const cli = await box.root()
  for (const [command, ...values] of [
    ["keys create --name", hostile],
    ["keys list"],
    ["keys revoke", hostile],
    ["keys rotate", hostile],
    ["keys scopes", hostile],
    ["configure --llm-models", hostile],
    ["connect", hostile],
    ["connect curl --create-key --name", hostile],
    ["access users invite --roles member --email", hostile],
    ["access show"],
    ["access users list"],
    ["access email show"],
    ["voices list"],
    ["usage"],
    ["status"],
    ["logs"],
    ["models list"],
    ["models show", hostile],
    ["models export", hostile],
    ["models import", hostile],
    ["models feed use", hostile],
    ["backends show", hostile],
    ["backends list"],
    ["auth-profiles list"],
    ["diagnostics --output", box.path("bundle.zip")],
    ["", hostile]
  ] as const) {
    const { out } = await cli.run(command, ...values)
    // Only the line it's in: some commands print a new key's secret.
    expect({ command, unsafe: JSON.stringify(unsafeLine(out).slice(0, 200)) }).toEqual({ command, unsafe: `""` })
  }
})

test("ordinary text is left alone", async () => {
  const cli = await box.root()
  for (const name of ["日本語", "written \\x1b out"]) {
    await cli.ok("keys create --name", name)
    expect(await cli.ok("keys list")).toContain(name)
  }
})

test.each([
  ["x\x1b[2Ky", "x\\x1b[2Ky"],
  ["x\x1b]0;x\x07y", "x\\x1b]0;x\\x07y"],
  ["x\x1by", "x\\x1by"],
  ["x\u009b1Ay", "x\\x9b1Ay"]
])("control characters in the root's path are shown, not obeyed: %j", async (name, want) => {
  const { out } = await box.cliAt(box.write(name, "not a root")).run("keys list")
  expect(unsafeLine(out)).toBe("")
  expect(out).toContain(want)
})

test("key scopes are trimmed and ordered, and an unknown one is refused", async () => {
  const cli = await box.root()
  const { key } = await cli.json("keys create --name k --scopes", " keys:read , inference:chat")
  expect(key.scopes).toEqual(["inference:chat", "keys:read"])
  await cli.refused("scopes: Invalid option", "keys create --name k2 --scopes keys:read,keys:everything")
})

test("a number too large to hold exactly is not a whole number", async () => {
  const cli = box.noRoot()
  await cli.refused("days: expected a whole number", "usage retention 99999999999999999999")
  await cli.refused("retention must be from 1 to 365 days", "usage retention 9223372036854775807")
})

test("logs --json writes a stored line without the spaces between its values", async () => {
  const cli = await box.root()
  const event = {
    ...{ schemaVersion: 2, id: "0b7c4a62-0f3b-4f6f-9d0e-6a8a1d2c3e4f", timestamp: "2026-01-02T03:04:05.000Z" },
    ...{ severity: "info", eventName: "gateway.test", category: "gateway", component: "gateway", runtime: "gateway" },
    message: 'spaced  out \\" '
  }
  const stored = JSON.stringify(event, null, 1).replace(/\n/g, " ")
  appendFileSync(join(cli.dir, "logs", "events.jsonl"), `${stored}\n`, { mode: 0o600 })
  expect((await cli.run("--json logs")).stdout).toContain(JSON.stringify(event))
})

test.each([
  ["version = 1", "gateway: Invalid input: expected object, received undefined"],
  ["extra = true", 'input: Unrecognized key: "extra"'],
  ['"token=hunter2" = 1', 'input: Unrecognized key: "token=[REDACTED]"']
])("config apply says what is wrong with %j", async (content, want) => {
  await box.noRoot().fails(want, "config apply --file", box.write("desired.toml", content))
})

test.each(["--help", "status", "--json models catalog", "logs --follow", "--json logs --follow"])(
  "%s ends quietly when its reader has gone",
  async (command) => {
    const cli = await box.root()
    const main = join(REPO, "src/main.ts")
    const line = `{ "$0" "$1" --root "$2" ${command}; echo "exit $?" >&2; } | true`
    const shell = Bun.spawn(["sh", "-c", line, process.execPath, main, cli.dir], { stderr: "pipe", env: process.env })
    const said = await new Response(shell.stderr).text()
    expect(said).toEndWith("exit 0\n")
    expect(said).not.toContain("EPIPE")
  }
)

test("output nothing can take ends the command with an error", async () => {
  const refusing = new Writable({
    write: (_chunk, _encoding, done) => done(new Error("no space left on device"))
  })
  expect((await run(Effect.flip(writeOut(refusing, "x\n")))).message).toBe("write /dev/stdout: no space left on device")

  // usage writes its table at the end.
  const stats = {
    ...{ requests: 0, failed: 0, refused: 0, cancelled: 0, errorRate: 0, inputTokens: 0, outputTokens: 0 },
    ...{ requestsWithTokens: 0, latencyMs: { p50: null, p95: null, p99: null, approximate: false }, queueWaitMsAvg: 0 }
  }
  const report: Report = {
    ...{ object: "usage.report", scope: "all", recording: true, retentionDays: 30, series: [] },
    ...{
      range: { from: new Date(0), to: new Date(0), step: "day" },
      totals: stats,
      groups: [{ lastHour: new Date(0), ...stats }]
    }
  }
  const print = (write: (chunk: string) => void) =>
    printUsage(new Ctx({ root: "", json: false, nonInteractive: false }, { write }, capture()), report)
  expect(print(() => undefined)).toBeUndefined()
  const broken = (chunk: string) => {
    if (chunk.startsWith("WHO")) throw new Error("broken pipe")
  }
  expect(print(broken)).toBeInstanceOf(Error)
})

test("doctor says what each NVIDIA GPU has free, and how to choose between two", () => {
  const card = { name: "NVIDIA GeForce RTX 3060", memoryMiB: 12288 }
  const host = specs({ osName: "Ubuntu", gpuName: card.name, nvidiaGpus: [card] })
  const free = nvidiaGpu(0, { name: card.name })
  const one = gpuLines(host, [free]).join("\n")
  expect(one).toContain("NVIDIA GPU 0: NVIDIA GeForce RTX 3060, 11.6 GiB free of 12.0 GiB")
  expect(one).not.toContain("CUDA_VISIBLE_DEVICES")
  const two = { ...host, nvidiaGpus: [card, { name: "NVIDIA A10", memoryMiB: 23028 }] }
  expect(gpuLines(two, [free, nvidiaGpu(1)]).join("\n")).toContain("only one GPU, GPU 0.")
  const unusable = gpuLines(host, [free], { name: card.name, models: "transcription" }).join("\n")
  expect(unusable).toContain(
    `transcription models run on the CPU. The engine can't use ${card.name}. To run models on it, install NVIDIA's Vulkan`
  )
  expect(unusable).not.toContain("planned against")
  setEnv({ CUDA_VISIBLE_DEVICES: "7" })
  expect(gpuLines(host, [free]).join("\n")).toContain("names no GPU here")
})
