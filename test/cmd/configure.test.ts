// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { Ctx } from "../../src/cli/cli.ts"
import { stopGatewayAdvice } from "../../src/cmd/gateway.ts"
import { printUsage } from "../../src/cmd/usage.ts"
import { canBeDefaultLlm, ineligible } from "../../src/conf/conf.ts"
import type { Owner } from "../../src/root/lock.ts"
import { LOCAL_PATH_IMPORTS_KEY, MAX_CONNECTIONS_KEY, PRIVATE_IMPORTS_KEY } from "../../src/store/settings.ts"
import type { Config } from "../../src/store/store.ts"
import type { Report, Stats } from "../../src/usage/usage.ts"
import { auditLog, capture, configuredRoot, onStore, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const saved = (root: string): Promise<Config> => onStore(join(root, "local-base.db"), (st) => st.loadConfig())

const setting = (root: string, key: string) => onStore(join(root, "local-base.db"), (st) => st.setting(key))

const configure = (root: string, ...flags: Array<string>) =>
  runApp(["--root", root, "configure", "--no-create-key", ...flags])

const overrides = (toml: string): string => {
  const p = box.path("configure.toml")
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, toml, { mode: 0o600 })
  return p
}

const [a, b] = builtInCatalog()
  .all()
  .filter((s) => s.kind === "llm" && canBeDefaultLlm(s) && ineligible(s, false) === "")
  .map((s) => s.modelId) as [string, string]

describe("configure", () => {
  test("every setting flag reaches the saved configuration, over the --config file", async () => {
    const root = await configuredRoot(box.path())
    const file = overrides(
      'gatewayHost = "127.0.0.3"\ngatewayPort = 18009\nllmHost = "127.0.0.5"\nllmPort = 18010\n[memory.systemReserve]\npercent = 30\nminimumGb = 4\n'
    )
    const r = await configure(
      root,
      ...[
        "--config",
        file,
        "--host",
        "127.0.0.2",
        "--llm-host",
        "127.0.0.6",
        "--stt-host",
        "127.0.0.4",
        "--stt-port",
        "18003"
      ],
      ...["--ctx-mode", "explicit", "--ctx-size", "4096", "--parallel", "2", "--hf-token", "hf_flag"],
      ...["--otel-endpoint", "http://127.0.0.1:4318", "--otel-headers", "x-a=1", "--otel-sample-ratio", "25"],
      ...["--llm-models", `${a},${b}`, "--active-llm", a, "--default-llm-models", `${b},${a}`]
    )
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(await saved(root)).toMatchObject({
      gatewayHost: "127.0.0.2",
      gatewayPort: 18009,
      llmHost: "127.0.0.6",
      llmPort: 18010,
      sttHost: "127.0.0.4",
      sttPort: 18003,
      ctxMode: "explicit",
      ctxSize: 4096,
      parallel: "2",
      hfToken: "hf_flag",
      otelEndpoint: "http://127.0.0.1:4318",
      otelHeaders: "x-a=1",
      otelSampleRatio: 25,
      systemReserve: { percent: 30, minimumGb: 4 },
      active: { llm: a },
      defaultLlms: [b, a]
    })
  })

  test.each([
    ["an unknown model", ["--llm-models", "no-such-model"], "Invalid llm model ids: no-such-model"],
    ["a flag the rules refuse", ["--parallel", "9"], "Invalid parallel value: 9"],
    ["a file that isn't TOML", ["--config", "port = "], "Invalid TOML configuration: "],
    ["an unknown key in the file", ["--config", 'colour = "red"'], "colour: Unrecognized key"],
    ["a bad setting", ["--max-connections", "abc"], "max-connections"],
    ["a setting below its floor", ["--import-deadline-hours", "0"], "--import-deadline-hours must be from 1"]
  ])("%s is bad input and writes nothing", async (_name, flags, want) => {
    const root = await configuredRoot(box.path())
    const before = await saved(root)
    const args = flags[0] === "--config" ? ["--config", overrides(flags[1] ?? "")] : flags
    const r = await configure(root, "--port", "12345", "--allow-private-imports", ...args)
    expect(r.code).toBe(2)
    expect(r.out).toContain(want)
    expect(await saved(root)).toEqual(before)
    expect(await setting(root, PRIVATE_IMPORTS_KEY)).toBeUndefined()
  })

  test("a configure that fails partway saves nothing", async () => {
    const root = await configuredRoot(box.path())
    const before = await saved(root)
    const db = new Database(join(root, "local-base.db"))
    db.run(
      `CREATE TRIGGER refuse_private BEFORE INSERT ON settings WHEN NEW.key = '${PRIVATE_IMPORTS_KEY}' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )
    db.close()
    const audited = auditLog(root).length
    const r = await configure(root, "--ctx-size", "4096", "--max-connections", "7", "--allow-private-imports")
    expect(r.code).not.toBe(0)
    expect(await saved(root)).toEqual(before)
    expect(await setting(root, MAX_CONNECTIONS_KEY)).toBeUndefined()
    expect(auditLog(root).length).toBe(audited)
  })

  test.each([
    ["allow-private-imports", PRIVATE_IMPORTS_KEY],
    ["allow-local-path-imports", LOCAL_PATH_IMPORTS_KEY]
  ])("a changed %s is audited", async (flag, key) => {
    const root = await configuredRoot(box.path())
    const toggled = async (...args: Array<string>) => {
      const before = auditLog(root).length
      expect((await configure(root, ...args)).code).toBe(0)
      return auditLog(root)
        .slice(before + 1)
        .map((r) => [r.attributes["action"], r.attributes["setting"], r.attributes["value"]])
    }
    // Unset is off, so turning it off changes nothing.
    expect(await toggled(`--no-${flag}`)).toEqual([])
    expect(await toggled(`--${flag}`)).toEqual([["set-setting", key, "on"]])
    expect(await toggled(`--${flag}`)).toEqual([])
    expect(await toggled()).toEqual([])
    expect(await toggled(`--no-${flag}`)).toEqual([["set-setting", key, "off"]])
  })
})

describe("usage", () => {
  const stats: Stats = {
    requests: 0,
    failed: 0,
    refused: 0,
    cancelled: 0,
    errorRate: 0,
    inputTokens: 0,
    outputTokens: 0,
    requestsWithTokens: 0,
    latencyMs: { p50: null, p95: null, p99: null, approximate: false },
    queueWaitMsAvg: 0
  }
  const report: Report = {
    object: "usage.report",
    scope: "all",
    range: { from: new Date(0), to: new Date(0), step: "day" },
    recording: true,
    retentionDays: 30,
    totals: stats,
    groups: [stats],
    series: []
  }

  // The table is buffered until the end, so this is the only place a failed write can show.
  test("usage table that cannot be written is an error", () => {
    const broken = {
      write: (chunk: string) => {
        if (chunk.startsWith("WHO")) throw new Error("broken pipe")
      }
    }
    const g = { root: "", json: false, nonInteractive: false }
    expect(printUsage(new Ctx(g, broken, capture()), report)).toBeInstanceOf(Error)
    expect(printUsage(new Ctx(g, capture(), capture()), report)).toBeUndefined()
  })

  const owner = (serviceId: string): Owner => ({
    version: 1,
    instanceId: "",
    root: "",
    rootHash: "",
    pid: 0,
    startedAt: "",
    host: "",
    port: 0,
    instanceToken: "",
    serviceId,
    serviceToken: ""
  })
  const advice = (dir: string, o: Owner) => run(stopGatewayAdvice(dir, o))

  // Stopping the service disables it, so advice to do that has to say so, and how to undo it.
  test("stop advice says what it does", async () => {
    const said = await advice("/it's", owner("a-service"))
    for (const want of ["--root '/it'\\''s' stop", "disables the service", "--root '/it'\\''s' start"]) {
      expect(said).toContain(want)
    }
  })

  test("stop advice fits the root and the gateway", async () => {
    const def = join(process.env["HOME"] ?? "", ".local", "share", "local-base")
    const note = " This is the default root, the one your installed LocalBase uses."
    const service = owner("a-service")
    const foreground = owner("")
    for (const [dir, o, want] of [
      [
        "/a/root",
        service,
        " Nothing changed. Try again, or stop the gateway first: local-base --root '/a/root' stop. That also disables the service, until you run: local-base --root '/a/root' start"
      ],
      [
        def,
        service,
        ` Nothing changed.${note} Try again, or stop the gateway first: local-base --root '${def}' stop. That also disables the service, until you run: local-base --root '${def}' start`
      ],
      [
        "/a/root",
        foreground,
        " Nothing changed. Try again, or stop the gateway where it is running, with Ctrl-C or by ending that process. The service commands don't control it."
      ],
      [
        def,
        foreground,
        ` Nothing changed.${note} Try again, or stop the gateway where it is running, with Ctrl-C or by ending that process. The service commands don't control it.`
      ]
    ] as const) {
      expect(await advice(dir, o)).toBe(want)
    }
  })
})
