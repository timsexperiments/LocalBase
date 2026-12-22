// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: configure_refused_test.go, configure_tx_test.go, configure_toggles_audit_test.go,
// usage_test.go
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Ctx } from "../../src/cli/cli.ts"
import { printUsage, stopGatewayAdvice } from "../../src/cmd/usage.ts"
import type { Owner } from "../../src/root/lock.ts"
import { LOCAL_PATH_IMPORTS_KEY, MAX_CONNECTIONS_KEY, PRIVATE_IMPORTS_KEY } from "../../src/store/localSchema.ts"
import type { Report, Stats } from "../../src/usage/usage.ts"
import { configuredRoot, roomyHost, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

interface AuditLine {
  readonly event: string
  readonly action: string
  readonly actorKind: string
  readonly targetKind: string
  readonly targetId: string
  readonly setting: string
  readonly value: string
}

const AUDIT_ATTRIBUTES = [
  "action",
  "actor_kind",
  "actor_id",
  "target_kind",
  "target_id",
  "backend_id",
  "scopes",
  "count",
  "purpose",
  "setting",
  "value"
]

/** Go's auditLines: the root's audit log as a person reads it, checking it holds ids and names only. */
const auditLines = (root: string): Array<AuditLine> => {
  const file = join(root, "logs", "audit.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const ev = JSON.parse(l)
      const a: Record<string, unknown> = ev.attributes ?? {}
      for (const k of Object.keys(a)) expect(AUDIT_ATTRIBUTES).toContain(k)
      const s = (k: string) => (typeof a[k] === "string" ? String(a[k]) : "")
      return {
        event: String(ev.eventName),
        action: s("action"),
        actorKind: s("actor_kind"),
        targetKind: s("target_kind"),
        targetId: s("target_id"),
        setting: s("setting"),
        value: s("value")
      }
    })
}

const settingOf = (root: string, key: string): string | undefined => {
  const db = new Database(join(root, "local-base.db"))
  try {
    const row = db.query("SELECT value FROM go_settings WHERE key = ?").get(key) as { value: string } | null
    return row?.value
  } finally {
    db.close()
  }
}

const configOf = (root: string): { port: number; ctx_size: number } => {
  const db = new Database(join(root, "local-base.db"))
  try {
    return db.query("SELECT port, ctx_size FROM config").get() as { port: number; ctx_size: number }
  } finally {
    db.close()
  }
}

describe("configure_refused_test.go", () => {
  // A configure refused for one bad option writes nothing.
  test("TestARefusedConfigureWritesNothing", async () => {
    const host = roomyHost()
    const root = await configuredRoot(box.path(), host)
    const read = () => [configOf(root).port, settingOf(root, PRIVATE_IMPORTS_KEY)] as const
    const before = read()
    for (const bad of [
      ["--import-deadline-hours", "0"],
      ["--max-connections", "abc"],
      ["--import-max-unknown-gib", "0"]
    ]) {
      const r = await runApp(
        ["--root", root, "configure", "--no-create-key", "--port", "12345", "--allow-private-imports", ...bad],
        host
      )
      expect({ bad, accepted: r.code === 0 }).toEqual({ bad, accepted: false })
      expect(read()).toEqual(before)
    }
    const r = await runApp(
      ["--root", root, "configure", "--no-create-key", "--port", "12345", "--allow-private-imports"],
      host
    )
    expect(r.code).toBe(0)
    expect(read()).toEqual([12345, "on"])
  })
})

describe("configure_tx_test.go", () => {
  // configure saves the configuration and its settings in one transaction.
  test("TestAConfigureThatFailsPartwaySavesNothing", async () => {
    const root = await configuredRoot(box.path())
    const before = configOf(root)
    const db = new Database(join(root, "local-base.db"))
    db.run(
      `CREATE TRIGGER refuse_private BEFORE INSERT ON go_settings WHEN NEW.key = '${PRIVATE_IMPORTS_KEY}' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )
    db.close()
    const audited = auditLines(root).length
    const ctx = Math.floor(before.ctx_size / 2) + 1024
    const r = await runApp([
      "--root",
      root,
      "configure",
      "--no-create-key",
      "--ctx-size",
      String(ctx),
      "--max-connections",
      "7",
      "--allow-private-imports"
    ])
    expect(r.code).not.toBe(0)
    expect(configOf(root).ctx_size).toBe(before.ctx_size)
    expect(settingOf(root, MAX_CONNECTIONS_KEY)).toBeUndefined()
    expect(auditLines(root).slice(audited)).toEqual([])
  })
})

describe("configure_toggles_audit_test.go", () => {
  for (const toggle of [
    { flag: "allow-private-imports", key: PRIVATE_IMPORTS_KEY },
    { flag: "allow-local-path-imports", key: LOCAL_PATH_IMPORTS_KEY }
  ]) {
    test(`TestConfigureAuditsAChangedImportToggle/${toggle.flag}`, async () => {
      const root = await configuredRoot(box.path())
      const toggles = async (...args: Array<string>) => {
        const before = auditLines(root).length
        const r = await runApp(["--root", root, "configure", "--no-create-key", ...args])
        expect(r.code).toBe(0)
        const lines = auditLines(root).slice(before)
        expect(lines[0]?.action).toBe("configure")
        return lines.slice(1)
      }
      const want = (got: Array<AuditLine>, value: string) => {
        expect(got).toEqual([
          {
            event: "audit.config-changed",
            action: "set-setting",
            actorKind: "cli",
            targetKind: "setting",
            targetId: toggle.key,
            setting: toggle.key,
            value
          }
        ])
      }
      // Unset is off, so turning it off changes nothing.
      expect(await toggles(`--no-${toggle.flag}`)).toEqual([])
      want(await toggles(`--${toggle.flag}`), "on")
      expect(await toggles(`--${toggle.flag}`)).toEqual([])
      expect(await toggles()).toEqual([])
      // A refused command writes nothing, so it audits nothing.
      const before = auditLines(root).length
      const r = await runApp([
        "--root",
        root,
        "configure",
        "--no-create-key",
        `--no-${toggle.flag}`,
        "--max-connections",
        "abc"
      ])
      expect(r.code).not.toBe(0)
      expect(auditLines(root).slice(before)).toEqual([])
      want(await toggles(`--no-${toggle.flag}`), "off")
    })
  }
})

describe("usage_test.go", () => {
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
  const discard = { write: () => undefined }

  // The table is buffered until the end, so this is the only place a failed write can show. Go's
  // brokenWriter fails every write and Info ignores it; here the writer fails the table's write.
  test("TestUsageTableThatCannotBeWrittenIsAnError", () => {
    const broken = {
      write: (chunk: string) => {
        if (chunk.startsWith("WHO")) throw new Error("broken pipe")
      }
    }
    const g = { root: "", json: false, nonInteractive: false }
    expect(printUsage(new Ctx(g, broken, discard), report)).toBeInstanceOf(Error)
    expect(printUsage(new Ctx(g, discard, discard), report)).toBeUndefined()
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
  test("TestStopAdviceSaysWhatItDoes", async () => {
    const said = await advice("/it's", owner("a-service"))
    for (const want of ["--root '/it'\\''s' stop", "disables the service", "--root '/it'\\''s' start"]) {
      expect(said).toContain(want)
    }
  })

  test("TestStopAdviceFitsTheRootAndTheGateway", async () => {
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
