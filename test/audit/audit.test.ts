// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The audit records of a command: what each says, and what's said when one can't be written. */
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { failureClass, Log } from "../../src/audit/audit.ts"
import { unendedSessions } from "../../src/audit/sessions.ts"
import { Handler, LevelError, LevelInfo } from "../../src/obs/handler.ts"
import { Sink } from "../../src/obs/sink.ts"
import { Root } from "../../src/root/root.ts"
import { listAPIKeys } from "../../src/store/keys.ts"
import { cleanupStack } from "../fixture.ts"
import { newRoot } from "../root/helpers.ts"
import { cleanUpAfterAll, close, open, run } from "../store/helpers.ts"

cleanUpAfterAll()
const undo = cleanupStack()
afterEach(undo.run)

/** The audit log of a new root, what it warned of, and the records in it. */
const auditing = (openSink?: (dir: string) => Sink) => {
  const root = new Root(newRoot())
  const warnings: Array<string> = []
  const warn = { write: (chunk: string | Uint8Array) => warnings.push(String(chunk)) > 0 }
  return {
    root,
    warnings,
    log: new Log(root, warn, openSink),
    records: (): Array<Record<string, unknown>> =>
      fs
        .readFileSync(join(root.logsDir, "audit.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const { eventName, message, attributes } = JSON.parse(line) as Record<string, unknown>
          return { eventName, message, ...(attributes as Record<string, unknown>) }
        })
  }
}

const CLI = { actor_kind: "cli", actor_id: "" }
const CHANGE = { message: "Administration change.", ...CLI }
const target = (kind: string, id: string) => ({ target_kind: kind, target_id: id })
const restored = {
  secretsIncluded: false,
  revocationsKept: 2,
  keysKept: 3,
  keysLeftOut: 1,
  keysHeldBack: 4,
  keysBroughtBack: ["key_a", "key_b"]
}

test.each<[string, (l: Log) => Effect.Effect<void>, Record<string, unknown>]>([
  [
    "audit.local-login-issued",
    (l) => l.localLinkIssued("a1b2c3d4", true),
    { message: "Local sign-in link issued.", actor_kind: "cli", link_id: "a1b2c3d4", forced: true }
  ],
  [
    "audit.local-sessions-revoked",
    (l) => l.localSessionsRevoked(3),
    { message: "Local sessions revoked.", ...CLI, count: 3 }
  ],
  [
    "audit.local-sessions-revoked",
    (l) => l.localSessionRevoked("sess_1"),
    { message: "Local sessions revoked.", ...CLI, count: 1, session_id: "sess_1" }
  ],
  [
    "audit.sessions-revoked",
    (l) => l.sessionsRevoked(5),
    { message: "All sessions revoked.", actor_kind: "cli", count: 5 }
  ],
  [
    "audit.model-backend-changed",
    (l) => l.backendChanged("set", "m.1", "b.1"),
    { ...CHANGE, action: "set", ...target("model", "m.1"), backend_id: "b.1" }
  ],
  [
    "audit.backend-registered",
    (l) => l.backendRegistered("b.1"),
    { message: CHANGE.message, actor_kind: "cli", action: "add", ...target("backend", "b.1"), backend_id: "b.1" }
  ],
  [
    "audit.backend-removed",
    (l) => l.backendRemoved("b.1"),
    { message: CHANGE.message, actor_kind: "cli", action: "remove", ...target("backend", "b.1"), backend_id: "b.1" }
  ],
  [
    "audit.backup-created",
    (l) => l.backupCreated(true, false, 12345),
    { message: "Backup created.", ...CLI, secretsincluded: true, encrypted: false, bytes: 12345 }
  ],
  [
    "audit.backup-restored",
    (l) => l.backupRestored(restored),
    {
      message: "Backup restored.",
      ...CLI,
      secretsincluded: false,
      revocationskept: 2,
      keyskept: 3,
      keysleftout: 1,
      keysheldback: 4,
      keysbroughtback: "key_a,key_b"
    }
  ],
  [
    "audit.upgrade-applied",
    (l) => l.upgrade("audit.upgrade-applied", "0.1.0", "0.2.0", "a".repeat(64), "applied"),
    {
      ...CHANGE,
      action: "applied",
      from_version: "0.1.0",
      to_version: "0.2.0",
      build: "a".repeat(12),
      outcome: "applied"
    }
  ],
  [
    "audit.api-key-changed",
    (l) => l.change("api-key", "create", "api-key", "key_1", ["scopes", "models:read"]),
    { ...CHANGE, action: "create", ...target("api-key", "key_1"), scopes: "models:read" }
  ],
  [
    "audit.model-changed",
    (l) => l.change("model", "add", "model", "PLANTED\nby a file"),
    { ...CHANGE, action: "add", ...target("model", "") }
  ]
])("%s", async (eventName, write, record) => {
  const { log, records } = auditing()
  await run(write(log))
  expect(records()).toEqual([{ eventName, ...record }])
  expect(log.outcome()).toEqual({})
})

test("a change of the service is recorded with how it ended, and ends as it did", async () => {
  const { root, log, records } = auditing()
  await run(log.serviceChange("started", Effect.void))
  expect(await run(Effect.flip(log.serviceChange("stopped", Effect.fail("PLANTED"))))).toBe("PLANTED")
  const service = { ...CHANGE, root: root.dir, service_id: expect.stringMatching(/./) }
  expect(records()).toEqual([
    { ...service, eventName: "audit.service-started", action: "started", result: "ok" },
    { ...service, eventName: "audit.service-stopped", action: "stopped", result: "failed", disabled: false }
  ])
})

describe("a record that can't be written", () => {
  const denied = Object.assign(new Error("open /PLANTED: permission denied"), { code: "EACCES" })
  const failing: Array<[string, (dir: string) => Sink]> = [
    [
      "as the log doesn't open",
      () => {
        throw denied
      }
    ],
    ["as the write fails", (dir) => Object.assign(Sink.openSync(dir), { auditErr: () => denied })]
  ]
  test.each(failing)("%s is warned of and in the result, never with the error's own words", async (_, openSink) => {
    const { log, warnings } = auditing(openSink)
    await run(log.change("api-key", "create", "api-key", "key_1"))
    expect(warnings.join("")).toContain("could not be written: permission-denied")
    const says = { auditWritten: false, auditError: "permission-denied" }
    expect([log.outcome(), log.withResult({ id: "key_1" })]).toEqual([says, { id: "key_1", ...says }])
    expect(warnings.join("")).not.toContain("PLANTED")
  })

  test.each([
    ["EACCES", "permission-denied"],
    ["ENOSPC", "disk-full"],
    ["ENOENT", "missing"],
    ["ENOTDIR", "not-a-file"],
    [undefined, "write-failed"]
  ])("for %p is told as %s", (code, want) => {
    const cause = Object.assign(new Error("PLANTED"), code === undefined ? {} : { code })
    expect(failureClass(new Error("PLANTED", { cause }))).toBe(want)
  })
})

test("sessions that couldn't be ended are counted until all are", async () => {
  const { root } = auditing()
  const sink = Sink.openSync(root.logsDir)
  undo.add(() => sink.close())
  const handler = new Handler(sink, LevelInfo)
  const unendedAfter = async (...events: Array<string>) => {
    for (const event of events) {
      handler.log(LevelError, "x", ["event", event])
      await Bun.sleep(2)
    }
    return run(unendedSessions(root.dir))
  }
  expect([
    await unendedAfter(),
    await unendedAfter("auth.session-delete-failed", "local-session.delete-failed", "gateway.started"),
    await unendedAfter("audit.sessions-revoked"),
    await unendedAfter("auth.session-delete-failed")
  ]).toEqual([0, 2, 0, 1])
})

test("a temporary key expires in a day, is audited when it's made and ended, and then gone", async () => {
  const { root, log, records } = auditing()
  const st = await open(root.db)
  undo.add(() => close(st))
  const { key, raw, end } = await run(log.temporaryKey(st.sql, "a command", ["models:read"], "testing"))
  expect(key).toMatchObject({ name: "a command", scopes: ["models:read"] })
  expect(Date.parse(String(key.expiresAt)) - Date.now()).toBeLessThanOrEqual(86_400_000)
  await run(end)
  expect(await run(listAPIKeys(st.sql))).toEqual([])
  expect(records()).toMatchObject(
    ["create", "delete"].map((action) => ({ action, target_id: key.id, purpose: "testing" }))
  )
  expect(JSON.stringify(records())).not.toContain(raw)
})
