// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The records of running backends, the sweep that stops a dead gateway's, and the guard beside each.
import { expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import {
  type BackendRecord,
  backendRecordsDir,
  groupAlive,
  identifyRoot,
  pidExists,
  processIdentity,
  recordBackend,
  ssListenerPIDs,
  startGuard,
  sweepBackends
} from "../../src/runtime/survivors.ts"
import { sleep, waitFor } from "../effects.ts"
import { afterTest, tempDir } from "../tempDirs.ts"
import { capture } from "./logs.ts"

const alive = (pid: number) => processIdentity(pid) !== undefined
const gone = (pid: number, ms = 3000) => waitFor(`process ${pid} to end`, () => !alive(pid), ms)

const killGroup = (pid: number) => {
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    // It has ended.
  }
}

/** A group leader on its own, as a dead gateway's backend looks to its successor. */
const orphan = async (script = "exec sleep 60") => {
  const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" })
  child.unref()
  const pid = child.pid!
  afterTest(() => killGroup(pid))
  await sleep(50) // past the exec
  return pid
}

const recordPath = (root: string, pid: number) => join(backendRecordsDir(root), `llm-${pid}.json`)

const writeRecord = (root: string, pid: number, startTime: string, exe: string) => {
  fs.mkdirSync(backendRecordsDir(root), { recursive: true, mode: 0o700 })
  const record: BackendRecord = { runtime: "llm", pid, startTime, exe, port: 0, root: identifyRoot(root)! }
  fs.writeFileSync(recordPath(root, pid), JSON.stringify(record), { mode: 0o600 })
}

const sweep = (root: string, logs = capture()) =>
  Effect.runPromise(sweepBackends(root).pipe(Effect.provide(logs.layer)))

test("a sweep stops the backend its record names, and drops the record", async () => {
  const root = tempDir()
  const pid = await orphan()
  const id = processIdentity(pid)!
  writeRecord(root, pid, id.start, id.exe)
  expect(await sweep(root)).toBe(1)
  await gone(pid)
  expect(fs.existsSync(recordPath(root, pid))).toBe(false)
})

test.each([
  ["start time", (id: { exe: string }) => ["Thu Jan  1 00:00:00 1970", id.exe]],
  ["program", (id: { start: string }) => [id.start, "/somewhere/else"]]
])("a sweep spares a reused pid: another %s", async (_, recorded) => {
  const root = tempDir()
  const pid = await orphan()
  const [start, exe] = recorded(processIdentity(pid)!)
  writeRecord(root, pid, start!, exe!)
  expect(await sweep(root)).toBe(0)
  await sleep(300)
  expect(alive(pid)).toBe(true)
  expect(fs.existsSync(recordPath(root, pid))).toBe(false)
})

test("a sweep stops a group whose leader is gone, even one that ignores TERM", async () => {
  const root = tempDir()
  const out = join(tempDir(), "child")
  const leader = await orphan(`sh -c "trap '' TERM; exec sleep 60" & echo $! > ${out}; exit 0`)
  await waitFor("the member's pid", () => fs.existsSync(out) && Number(fs.readFileSync(out, "utf8")) > 0)
  const member = Number(fs.readFileSync(out, "utf8"))
  await gone(leader)
  writeRecord(root, leader, "any", "any")
  expect(await sweep(root)).toBe(1)
  await gone(member)
})

test("a sweep ignores what has ended, and pid 1", async () => {
  const root = tempDir()
  const pid = await orphan("exit 0")
  await gone(pid)
  for (const p of [pid, 1]) writeRecord(root, p, "x", "y")
  expect(await sweep(root)).toBe(0)
})

test.each([
  ["copied", (root: string, other: string) => fs.cpSync(root, other, { recursive: true })],
  ["renamed", (root: string, other: string) => fs.renameSync(root, other)]
])("a sweep leaves the records of a root that was %s alone", async (_, relocate) => {
  const parent = tempDir()
  const [root, other] = [join(parent, "root"), join(parent, "other")]
  fs.mkdirSync(root)
  const pid = await orphan()
  await Effect.runPromise(recordBackend(root, "llm", 1234, pid, Effect.never))
  relocate(root, other)
  const logs = capture()
  expect(await sweep(other, logs)).toBe(0)
  expect(JSON.stringify(logs.events("runtime.record-ignored"))).toContain(`llm-${pid}.json`)
  await sleep(300)
  expect(alive(pid)).toBe(true)
  expect(fs.existsSync(recordPath(other, pid))).toBe(true)
})

test("a new root at an old one's path is another root", () => {
  const root = join(tempDir(), "root")
  fs.mkdirSync(root)
  const before = identifyRoot(root)!
  fs.renameSync(root, `${root}.moved`)
  fs.mkdirSync(root)
  const after = identifyRoot(root)!
  expect(after).not.toEqual(before)
  expect(after.path).toBe(before.path)
})

test("a backend's record is private and lasts as long as its process", async () => {
  const root = tempDir()
  const pid = await orphan()
  const done = Deferred.makeUnsafe<void>()
  await Effect.runPromise(recordBackend(root, "llm", 1234, pid, Deferred.await(done)))
  const path = recordPath(root, pid)
  expect(JSON.parse(fs.readFileSync(path, "utf8"))).toMatchObject({ pid, port: 1234, root: identifyRoot(root)! })
  expect(fs.statSync(path).mode & 0o777).toBe(0o600)
  Deferred.doneUnsafe(done, Effect.void)
  await waitFor("the record to go", () => !fs.existsSync(path), 2000)
})

test("a backend dies with its gateway, and another gateway's does not", async () => {
  const another = await orphan()
  const gateway = Bun.spawn([process.execPath, join(import.meta.dir, "guardHelper.ts")], { stdout: "pipe" })
  afterTest(() => gateway.kill("SIGKILL"))
  const { value } = await gateway.stdout.getReader().read()
  const pid = Number(/pid=(\d+)/.exec(new TextDecoder().decode(value))![1])
  afterTest(() => killGroup(pid))
  expect(alive(pid)).toBe(true)
  gateway.kill("SIGKILL")
  await waitFor("the whole group to end", () => !groupAlive(pid))
  expect(alive(another)).toBe(true)
}, 15_000)

test("a guard ends with its backend, and its own end changes nothing for the backend", async () => {
  const pid = await orphan()
  const guard = (await Effect.runPromise(startGuard(pid)))!
  expect(alive(guard.pid)).toBe(true)
  guard.end()
  await waitFor("the guard to end", () => !pidExists(guard.pid), 2000)
  await sleep(100)
  expect(alive(pid)).toBe(true)
})

test("ss reports listening processes once, ignoring sockets without owner details", () => {
  const line = 'LISTEN 0 128 127.0.0.1:8877 0.0.0.0:* users:(("worker",pid=42,fd=5),("server",pid=17,fd=5))'
  expect(ssListenerPIDs(line + "\n" + line)).toEqual([42, 17])
  expect(ssListenerPIDs("LISTEN 0 128 [::1]:8877 [::]:*")).toEqual([])
})
