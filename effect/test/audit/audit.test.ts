// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/audit's tests: audit_test.go, events_test.go, sessions_test.go, shared_lines_golden_test.go, temporary_key_test.go. */
import { afterAll, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { failureClass, Log } from "../../src/audit/audit.ts"
import { unendedSessions } from "../../src/audit/sessions.ts"
import { FileSystemError } from "../../src/safefile/safefile.ts"
import { Handler, LevelError, LevelInfo } from "../../src/obs/handler.ts"
import { Sink } from "../../src/obs/sink.ts"
import * as R from "../../src/root/root.ts"
import { listAPIKeys } from "../../src/store/keys.ts"
import * as Store from "../../src/store/store.ts"
import { REPO } from "../fixture.ts"

const dirs: Array<string> = []
afterAll(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tempDir = () => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-audit-")))
  dirs.push(d)
  return d
}

const env = { HOME: tempDir(), XDG_CONFIG_HOME: tempDir() }
const run = <A, E>(e: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))))

const newRoot = () => run(R.init(join(tempDir(), "root")))

const discard = { write: () => true }

class Buffer {
  text = ""
  write(chunk: string | Uint8Array) {
    this.text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
    return true
  }
}

const errno = (code: string) => FileSystemError.from("x", Object.assign(new Error("PLANTED_anything"), { code }))

// A class is only ever from the short list.
test("the failure class", () => {
  expect(failureClass(errno("EACCES"))).toBe("permission-denied")
  expect(failureClass(errno("ENOSPC"))).toBe("disk-full")
  expect(failureClass(errno("ENOENT"))).toBe("missing")
  expect(failureClass(errno("ENOTDIR"))).toBe("not-a-file")
  expect(failureClass(new Error("PLANTED_anything_else"))).toBe("write-failed")
})

// Whatever an error's text holds, it isn't repeated: not in the warning, and not in the result.
test("a record that cannot be written never repeats the error", async () => {
  const r = await newRoot()
  const planted = "PLANTED_secret_in_an_error_7d1e0c"
  const warnings = new Buffer()
  const l = new Log(r, warnings, () => {
    throw Object.assign(new Error(`open /${planted}: permission denied`), { code: "EACCES" })
  })
  await run(l.change("api-key", "create", "api-key", "key_1"))
  expect(warnings.text).toContain("could not be written: permission-denied")
  const o = l.outcome()
  const res = l.withResult({})
  expect(o).toEqual({ auditWritten: false, auditError: "permission-denied" })
  expect(res).toEqual({ auditWritten: false, auditError: "permission-denied" })
  expect(warnings.text + JSON.stringify([o, res])).not.toContain(planted)
})

const varying = /"id":"[^"]*",|,"timestamp":"[^"]*"/g

/** Every line one record wrote, each with the log file it went to, without id and timestamp. */
const lineOf = async (write: (l: Log) => Effect.Effect<void>) => {
  const r = await newRoot()
  await run(write(new Log(r)))
  const got: Array<string> = []
  for (const f of fs.readdirSync(r.logsDir).sort()) {
    if (!f.endsWith(".jsonl")) continue
    for (const line of fs.readFileSync(join(r.logsDir, f), "utf8").trim().split("\n")) {
      if (line !== "") got.push(basename(f) + " " + line.replace(varying, ""))
    }
  }
  expect(got.length).toBeGreaterThan(0)
  return got.join("\n")
}

// Each constructor writes exactly the line its call site wrote by hand before it existed.
describe("each event writes the line its call wrote", () => {
  const cases: ReadonlyArray<readonly [string, (l: Log) => Effect.Effect<void>, (l: Log) => Effect.Effect<void>]> = [
    [
      "LocalLinkIssued",
      (l) =>
        l.record(
          "Local sign-in link issued.",
          ["event", "audit.local-login-issued"],
          ["link_id", "a1b2c3d4"],
          ["actor_kind", "cli"],
          ["forced", true]
        ),
      (l) => l.localLinkIssued("a1b2c3d4", true)
    ],
    [
      "LocalSessionsRevoked",
      (l) =>
        l.record(
          "Local sessions revoked.",
          ["event", "audit.local-sessions-revoked"],
          ["actor_kind", "cli"],
          ["actor_id", ""],
          ["count", 3]
        ),
      (l) => l.localSessionsRevoked(3)
    ],
    [
      "LocalSessionRevoked",
      (l) =>
        l.record(
          "Local sessions revoked.",
          ["event", "audit.local-sessions-revoked"],
          ["actor_kind", "cli"],
          ["actor_id", ""],
          ["session_id", "sess_1"],
          ["count", 1]
        ),
      (l) => l.localSessionRevoked("sess_1")
    ],
    [
      "SessionsRevoked",
      (l) =>
        l.record("All sessions revoked.", ["event", "audit.sessions-revoked"], ["actor_kind", "cli"], ["count", 5]),
      (l) => l.sessionsRevoked(5)
    ],
    [
      "BackendChanged",
      (l) =>
        l.record(
          "Administration change.",
          ["event", "audit.model-backend-changed"],
          ["action", "set"],
          ["actor_kind", "cli"],
          ["actor_id", ""],
          ["target_kind", "model"],
          ["target_id", "m.1"],
          ["backend_id", "b.1"]
        ),
      (l) => l.backendChanged("set", "m.1", "b.1")
    ],
    [
      "BackendChanged reset",
      (l) =>
        l.record(
          "Administration change.",
          ["event", "audit.model-backend-changed"],
          ["action", "reset"],
          ["actor_kind", "cli"],
          ["actor_id", ""],
          ["target_kind", "model"],
          ["target_id", "m.1"],
          ["backend_id", ""]
        ),
      (l) => l.backendChanged("reset", "m.1", "")
    ],
    [
      "BackendRegistered",
      (l) =>
        l.record(
          "Administration change.",
          ["event", "audit.backend-registered"],
          ["action", "add"],
          ["actor_kind", "cli"],
          ["target_kind", "backend"],
          ["target_id", "b.1"],
          ["backend_id", "b.1"]
        ),
      (l) => l.backendRegistered("b.1")
    ],
    [
      "BackendRemoved",
      (l) =>
        l.record(
          "Administration change.",
          ["event", "audit.backend-removed"],
          ["action", "remove"],
          ["actor_kind", "cli"],
          ["target_kind", "backend"],
          ["target_id", "b.1"],
          ["backend_id", "b.1"]
        ),
      (l) => l.backendRemoved("b.1")
    ],
    [
      "BackupCreated",
      (l) =>
        l.record(
          "backup.created",
          ["event", "backup.created"],
          ["category", "audit"],
          ["component", "backup"],
          ["secretsIncluded", true],
          ["bytes", 12345]
        ),
      (l) => l.backupCreated(true, 12345)
    ],
    [
      "BackupRestored",
      (l) =>
        l.record(
          "backup.restored",
          ["event", "backup.restored"],
          ["category", "audit"],
          ["component", "backup"],
          ["secretsIncluded", false],
          ["revocationsKept", 2],
          ["keysKept", 3],
          ["keysLeftOut", 1],
          ["keysHeldBack", 4],
          ["keysBroughtBack", "key_a,key_b"]
        ),
      (l) =>
        l.backupRestored({
          secretsIncluded: false,
          revocationsKept: 2,
          keysKept: 3,
          keysLeftOut: 1,
          keysHeldBack: 4,
          keysBroughtBack: ["key_a", "key_b"]
        })
    ]
  ]
  for (const [name, was, now] of cases) {
    test(name, async () => {
      expect(await lineOf(now)).toBe(await lineOf(was))
    })
  }
})

// The command line's lines for the two events the gateway writes too, against Go's golden file.
test("the command line's shared audit lines", async () => {
  const r = await newRoot()
  const l = new Log(r, discard)
  await run(
    Effect.all([
      l.localSessionsRevoked(3),
      l.localSessionRevoked("sess_1"),
      l.backendChanged("set", "m.1", "b.1"),
      l.backendChanged("reset", "m.1", ""),
      l.backendChanged("import", "m.1", "b.1")
    ])
  )
  const raw = fs.readFileSync(join(r.logsDir, "audit.jsonl"), "utf8")
  let out = ""
  for (const line of raw.trim().split("\n")) {
    const m = JSON.parse(line) as Record<string, unknown>
    delete m["id"]
    delete m["timestamp"]
    const sorted = Object.fromEntries(
      Object.keys(m)
        .sort()
        .map((k) => [k, m[k]])
    )
    out += JSON.stringify(sorted) + "\n"
  }
  const want = fs.readFileSync(join(REPO, "internal/audit/testdata/shared_audit_lines.golden"), "utf8")
  expect(out).toBe(want)
})

test("unended session count", async () => {
  const r = await newRoot()
  const sink = Sink.openSync(r.logsDir)
  const h = new Handler(sink, LevelInfo)
  const emit = async (event: string) => {
    h.log(LevelError, "x", ["event", event])
    await Bun.sleep(2) // timestamps are in milliseconds
  }
  try {
    expect(await run(unendedSessions(r.dir))).toBe(0)
    await emit("auth.session-delete-failed")
    await emit("local-session.delete-failed")
    await emit("gateway.started")
    expect(await run(unendedSessions(r.dir))).toBe(2)
    await emit("audit.sessions-revoked")
    expect(await run(unendedSessions(r.dir))).toBe(0)
    await emit("auth.session-delete-failed")
    expect(await run(unendedSessions(r.dir))).toBe(1)
  } finally {
    sink.close()
  }
})

// A temporary key is made with what was asked, expires in a day, and is audited when made and when
// ended, both with the purpose; once ended it is gone.
test("temporary key", async () => {
  const r = await newRoot()
  const st = await run(Store.open(r.db))
  try {
    const l = new Log(r, discard)
    const { key, raw, end } = await run(l.temporaryKey(st.sql, "a command (temporary)", ["models:read"], "testing"))
    expect(key.name).toBe("a command (temporary)")
    expect(key.scopes).toEqual(["models:read"])
    expect(key.expiresAt).toBeDefined()
    expect(raw).not.toBe("")
    await run(end)
    const keys = await run(listAPIKeys(st.sql))
    expect(keys.some((x) => x.id === key.id)).toBe(false)
    const b = fs.readFileSync(join(r.logsDir, "audit.jsonl"), "utf8")
    let made = 0
    let ended = 0
    for (const line of b.split("\n")) {
      if (!line.includes(key.id) || !line.includes(`"purpose":"testing"`)) continue
      if (line.includes(`"action":"create"`)) made++
      else if (line.includes(`"action":"delete"`)) ended++
    }
    expect([made, ended]).toEqual([1, 1])
  } finally {
    await run(st.close)
  }
})
