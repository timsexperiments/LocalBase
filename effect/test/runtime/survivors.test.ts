// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime/survivors_test.go: the backend records, the sweep and the guard.
import { afterAll, afterEach, expect, test } from "bun:test"
import { Deferred, Effect, Logger, References } from "effect"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type BackendRecord,
  backendRecordsDir,
  groupAlive,
  identifyRoot,
  pidExists,
  processIdentity,
  recordBackend,
  startGuard,
  ssListenerPIDs,
  sweepBackends,
  sweepOne
} from "../../src/runtime/survivors.ts"

const dirs: Array<string> = []
const tempDir = () => {
  const d = fs.mkdtempSync(join(tmpdir(), "lb-survivors-"))
  dirs.push(d)
  return d
}
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const groups: Array<number> = []
afterEach(() => {
  for (const g of groups.splice(0)) {
    try {
      process.kill(-g, "SIGKILL")
    } catch {
      // gone
    }
  }
})

const pidAlive = (pid: number) => processIdentity(pid) !== undefined

/** A group leader on its own, as a dead gateway's backend looks to its successor. */
const orphanLike = (script: string): number => {
  const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" })
  child.unref()
  const pid = child.pid ?? 0
  groups.push(pid)
  return pid
}

const writeRecord = (root: string, rec: Omit<BackendRecord, "root">): string => {
  const dir = backendRecordsDir(root)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const id = identifyRoot(root)
  if (id === undefined) throw new Error("no root identity")
  const path = join(dir, `llm-${rec.pid}.json`)
  fs.writeFileSync(path, JSON.stringify({ ...rec, root: id }), { mode: 0o600 })
  return path
}

const waitGone = async (pid: number, ms: number) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(20)) {
    if (!pidAlive(pid)) return true
  }
  return false
}

const sweep = (root: string, logs: Array<string> = []) => {
  const lines: Array<string> = []
  return Effect.runPromise(
    sweepBackends(root).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make((o) => {
            lines.push(`${String(o.message)} ${JSON.stringify(o.fiber.getRef(References.CurrentLogAnnotations))}`)
          })
        ])
      ),
      Effect.ensuring(Effect.sync(() => logs.push(...lines)))
    )
  )
}

test("TestSweepStopsARecordedSurvivor", async () => {
  const root = tempDir()
  const pid = orphanLike("exec sleep 60")
  await Bun.sleep(50) // past the exec, so the identity is sleep's
  const id = processIdentity(pid)
  expect(id).toBeDefined()
  const path = writeRecord(root, { runtime: "llm", pid, startTime: id!.start, exe: id!.exe, port: 0 })
  expect(await sweep(root)).toBe(1)
  expect(await waitGone(pid, 2000)).toBe(true)
  expect(fs.existsSync(path)).toBe(false)
})

test("TestSweepSparesAReusedPid", async () => {
  const pid = orphanLike("exec sleep 60")
  await Bun.sleep(50)
  const id = processIdentity(pid)!
  for (const rec of [
    { pid, startTime: "Thu Jan  1 00:00:00 1970", exe: id.exe },
    { pid, startTime: id.start, exe: "/somewhere/else" }
  ]) {
    const root = tempDir()
    const path = writeRecord(root, { runtime: "llm", port: 0, ...rec })
    expect(await sweep(root)).toBe(0)
    expect(pidAlive(pid)).toBe(true)
    expect(fs.existsSync(path)).toBe(false)
  }
})

test("TestSweepStopsGroupWhoseLeaderIsGone", async () => {
  const root = tempDir()
  const out = join(tempDir(), "child")
  // The member ignores TERM, so only the group's KILL can end it.
  const leader = orphanLike(`sh -c "trap '' TERM; exec sleep 60" & echo $! > ${out}; exit 0`)
  let child = 0
  for (const deadline = Date.now() + 3000; child === 0 && Date.now() < deadline; await Bun.sleep(10)) {
    child = Number.parseInt(fs.existsSync(out) ? fs.readFileSync(out, "utf8").trim() : "0", 10) || 0
  }
  expect(await waitGone(leader, 3000)).toBe(true)
  expect(child).toBeGreaterThan(0)
  await Bun.sleep(50) // the member is past its trap
  writeRecord(root, { runtime: "llm", pid: leader, startTime: "any", exe: "any", port: 0 })
  expect(await sweep(root)).toBe(1)
  expect(await waitGone(child, 2000)).toBe(true)
})

test("TestSweepIgnoresWhatIsAlreadyGone", async () => {
  const root = tempDir()
  const pid = orphanLike("exit 0")
  expect(await waitGone(pid, 3000)).toBe(true)
  await Bun.sleep(50)
  writeRecord(root, { runtime: "llm", pid, startTime: "x", exe: "y", port: 0 })
  writeRecord(root, { runtime: "llm", pid: 1, startTime: "x", exe: "y", port: 0 })
  expect(await sweep(root)).toBe(0)
  if (process.getuid?.() !== 0) {
    expect(
      await Effect.runPromise(
        sweepOne({ root: { path: "", dev: 0, inode: 0 }, runtime: "", pid: 1, startTime: "x", exe: "y", port: 0 })
      )
    ).toBe(false)
  }
})

test("TestBackendDiesWithItsGateway", async () => {
  // A successor's backend is another group: nothing here may touch it.
  const successor = orphanLike("exec sleep 60")
  const helper = Bun.spawn([process.execPath, join(import.meta.dir, "guardHelper.ts")], { stdout: "pipe" })
  let pid = 0
  try {
    const reader = helper.stdout.getReader()
    let text = ""
    while (pid === 0) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
      const m = /pid=(\d+)/.exec(text)
      if (m !== null) pid = Number(m[1])
    }
    expect(pid).toBeGreaterThan(0)
    groups.push(pid)
    expect(pidAlive(pid)).toBe(true)
    helper.kill("SIGKILL")
    expect(await waitGone(pid, 3000)).toBe(true)
    for (const deadline = Date.now() + 7000; groupAlive(pid) && Date.now() < deadline;) await Bun.sleep(50)
    expect(groupAlive(pid)).toBe(false)
    expect(pidAlive(successor)).toBe(true)
  } finally {
    helper.kill("SIGKILL")
  }
}, 15_000)

test("TestGuardEndsWithItsBackend and TestBackendSurvivesItsGuardBeingKilled", async () => {
  const pid = orphanLike("exec sleep 30")
  const guard = await Effect.runPromise(startGuard(pid))
  expect(guard).toBeDefined()
  expect(pidAlive(guard!.pid)).toBe(true)
  guard!.end()
  for (const deadline = Date.now() + 2000; pidExists(guard!.pid) && Date.now() < deadline;) await Bun.sleep(20)
  expect(pidExists(guard!.pid)).toBe(false)
  await Bun.sleep(100)
  // A guard killed outright changes nothing for its backend.
  expect(pidAlive(pid)).toBe(true)
})

test("TestSweepNeverSignalsASuccessorsBackend", async () => {
  const root = tempDir()
  const pid = orphanLike("exec sleep 30")
  await Bun.sleep(50)
  writeRecord(root, { runtime: "llm", pid, startTime: "an earlier start", exe: "/bin/sleep", port: 0 })
  expect(await sweep(root)).toBe(0)
  await Bun.sleep(300)
  expect(pidAlive(pid)).toBe(true)
})

test("TestBackendRecordFollowsTheProcess", async () => {
  const root = tempDir()
  const pid = orphanLike("exec sleep 30")
  await Bun.sleep(50)
  const done = Deferred.makeUnsafe<void>()
  await Effect.runPromise(recordBackend(root, "llm", 1234, pid, Deferred.await(done)))
  const path = join(backendRecordsDir(root), `llm-${pid}.json`)
  const rec = JSON.parse(fs.readFileSync(path, "utf8")) as BackendRecord
  expect(rec.pid).toBe(pid)
  expect(rec.port).toBe(1234)
  expect(rec.root).toEqual(identifyRoot(root)!)
  expect(fs.statSync(path).mode & 0o777).toBe(0o600)
  Deferred.doneUnsafe(done, Effect.void)
  for (const deadline = Date.now() + 2000; fs.existsSync(path) && Date.now() < deadline;) await Bun.sleep(10)
  expect(fs.existsSync(path)).toBe(false)
})

test("TestSweepIgnoresARecordFromAnotherRoot", async () => {
  const source = tempDir()
  const copied = tempDir()
  const pid = orphanLike("exec sleep 30")
  await Bun.sleep(50)
  await Effect.runPromise(recordBackend(source, "llm", 1234, pid, Effect.never))
  const name = `llm-${pid}.json`
  fs.mkdirSync(backendRecordsDir(copied), { recursive: true })
  fs.copyFileSync(join(backendRecordsDir(source), name), join(backendRecordsDir(copied), name))
  const logs: Array<string> = []
  expect(await sweep(copied, logs)).toBe(0)
  expect(logs.some((l) => l.includes("runtime.record-ignored") && l.includes(name))).toBe(true)
  await Bun.sleep(300)
  expect(pidAlive(pid)).toBe(true)
  expect(fs.existsSync(join(backendRecordsDir(copied), name))).toBe(true)
  expect(fs.existsSync(join(backendRecordsDir(source), name))).toBe(true)
  expect(await sweep(source)).toBe(1)
})

test("TestRootIdentityDiffersForACopyAtTheSamePath", () => {
  const root = join(tempDir(), "root")
  fs.mkdirSync(root)
  const before = identifyRoot(root)!
  fs.renameSync(root, root + ".moved")
  fs.mkdirSync(root)
  const after = identifyRoot(root)!
  expect(after).not.toEqual(before)
  expect(after.path).toBe(before.path)
})

test("TestSweepLeavesARenamedRootsRecordsAlone", async () => {
  const root = join(tempDir(), "root")
  fs.mkdirSync(root)
  const pid = orphanLike("exec sleep 30")
  await Bun.sleep(50)
  await Effect.runPromise(recordBackend(root, "llm", 1234, pid, Effect.never))
  const renamed = root + ".renamed"
  fs.renameSync(root, renamed)
  const name = `llm-${pid}.json`
  const logs: Array<string> = []
  expect(await sweep(renamed, logs)).toBe(0)
  expect(logs.filter((l) => l.includes("runtime.record-ignored")).length).toBe(1)
  expect(logs.some((l) => l.includes(name))).toBe(true)
  await Bun.sleep(300)
  expect(pidAlive(pid)).toBe(true)
  expect(fs.existsSync(join(backendRecordsDir(renamed), name))).toBe(true)
})

test("ss reports listening processes once, ignoring sockets without owner details", () => {
  const line = 'LISTEN 0 128 127.0.0.1:8877 0.0.0.0:* users:(("worker",pid=42,fd=5),("server",pid=17,fd=5))'
  expect(ssListenerPIDs(line + "\n" + line)).toEqual([42, 17])
  expect(ssListenerPIDs("LISTEN 0 128 [::1]:8877 [::]:*")).toEqual([])
})
