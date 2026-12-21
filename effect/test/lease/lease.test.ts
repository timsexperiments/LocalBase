// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/lease: operation_test.go, operation_busy_test.go, synced_write_test.go
import { afterAll, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as L from "../../src/lease/lease.ts"
import { fullSync } from "../../src/safefile/safefile.ts"

const dirs: Array<string> = []
const tempDir = () => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-lease-")))
  dirs.push(d)
  return d
}
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

/** Runs an effect with XDG_RUNTIME_DIR set, as t.Setenv does; nothing reaches the real runtime directory. */
const inRuntime =
  (runtime: string) =>
  <A, E>(e: Effect.Effect<A, E>): Promise<A> =>
    Effect.runPromise(
      e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { XDG_RUNTIME_DIR: runtime } }))))
    )

const failure = <A, E>(e: Effect.Effect<A, E>): Effect.Effect<E | undefined> =>
  Effect.match(e, { onFailure: (err) => err, onSuccess: () => undefined })

const deadPID = () => {
  const p = Bun.spawnSync(["true"])
  return p.pid
}

describe("busy", () => {
  // When something else holds the root, the error says so, for a caller that can wait.
  test("a lease says when it is busy", async () => {
    const dir = tempDir()
    const run = inRuntime(dir)
    const rootDir = join(dir, "root")
    const held = await run(L.acquireOperation(rootDir, "first"))
    try {
      const err = await run(failure(L.acquireOperationWith(rootDir, "second", { wait: 100 })))
      expect(err).toBeInstanceOf(L.OperationBusyError)
      expect(err?.message).toBe(
        `Timed out waiting to second LocalBase root ${rootDir}; another LocalBase operation is still active or its owner cannot be verified.`
      )
    } finally {
      await run(held.release)
    }
  })

  test("the operation wait is ten seconds", () => {
    expect(L.waitLimit({})).toBe(10_000)
    expect(L.waitLimit({ wait: 1000 })).toBe(1000)
  })

  // A busy root is refused at the wait a test sets, not at the 10 s a lease waits for itself.
  test("a busy lease is refused at its wait", async () => {
    const dir = tempDir()
    const run = inRuntime(dir)
    const rootDir = join(dir, "root")
    const wait = 100
    const held = await run(L.acquireOperation(rootDir, "first"))
    try {
      const start = performance.now()
      const err = await run(failure(L.acquireOperationWith(rootDir, "second", { wait })))
      const took = performance.now() - start
      expect(err).toBeInstanceOf(L.OperationBusyError)
      expect(took).toBeGreaterThanOrEqual(wait - 1)
      expect(took).toBeLessThanOrEqual(Math.min(10 * wait, 10_000 / 4))
    } finally {
      await run(held.release)
    }
  })
})

describe("operation lease", () => {
  // os.Stat failing with anything but ENOENT is not a lease mid-creation: the metadata is invalid.
  test("a lease path that is a plain file is invalid metadata, not busy", async () => {
    const dir = tempDir()
    const run = inRuntime(dir)
    const rootDir = join(dir, "root")
    const p = await run(L.operationPaths(rootDir))
    fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(p.lock, "", { mode: 0o600 })
    const start = performance.now()
    const err = await run(failure(L.acquireOperationWith(rootDir, "second", { wait: 5000 })))
    expect(err).toBeInstanceOf(L.LeaseError)
    expect(err?.message).toBe(`Cannot coordinate LocalBase operations for ${rootDir}: operation metadata is invalid.`)
    expect(performance.now() - start).toBeLessThan(2500)
  })

  // kill(2) takes a 32-bit pid_t: Go's int is cut to it, so a recorded pid of 2^31 asks about a
  // process group that is not there, and 2^32 + pid asks about pid.
  test("presence cuts a pid to pid_t", () => {
    expect(L.presence(2 ** 31)).toBe(0)
    expect(L.presence(2 ** 32 + process.pid)).toBe(1)
    expect(L.presence(deadPID())).toBe(0)
  })

  test("waits, reclaims, hands off, is claimed", async () => {
    const runtime = tempDir()
    const run = inRuntime(runtime)
    const rootDir = join(tempDir(), "root")
    let l = await run(L.acquireOperation(rootDir, "configure"))
    const p = await run(L.operationPaths(rootDir))
    const o = L.readOperationOwner(p.owner)
    expect(o !== undefined && L.validOwner(o)).toBe(true)
    expect(o?.operation).toBe("configure")
    expect(o?.rootHash).toBe(L.hash(rootDir))

    // A second operation waits for the first.
    let got = 0
    const second = await run(
      Effect.forkDetach(
        Effect.gen(function* () {
          const l2 = yield* L.acquireOperation(rootDir, "second")
          got = performance.now()
          yield* l2.release
        })
      )
    )
    await Bun.sleep(200)
    const released = performance.now()
    await run(l.release)
    await run(Fiber.join(second))
    expect(got).toBeGreaterThanOrEqual(released)
    expect(L.isDir(p.lock)).toBe(false)

    // A lease whose process is gone is reclaimed.
    fs.mkdirSync(p.lock, 0o700)
    await run(
      L.writeJSONAtomic(p.owner, {
        version: 1,
        operationId: crypto.randomUUID(),
        operation: "dead",
        root: rootDir,
        rootHash: L.hash(rootDir),
        pid: deadPID(),
        startedAt: new Date().toISOString()
      })
    )
    l = await run(L.acquireOperation(rootDir, "after-crash"))

    // Service start hands the lease to the gateway holding the token.
    const token = "11111111-2222-4333-8444-555555555555"
    await run(l.handoff(token))
    await run(l.release) // no-op once handed off
    expect(L.isDir(p.lock)).toBe(true)
    let served = await run(L.serveInitialization(rootDir, token))
    expect(served.claimed).toBe(true)
    const claimed = L.readOperationOwner(p.owner)
    expect(claimed?.operation).toBe("serve-initialize")
    expect(claimed?.handoffToken).toBe("")
    expect(claimed?.pid).toBe(process.pid)
    await run(served.release)
    expect(L.isDir(p.lock)).toBe(false)

    // Without a handoff to claim, a service gateway takes a fresh lease.
    served = await run(L.serveInitialization(rootDir, token))
    expect(served.claimed).toBe(false)
    await run(served.release)
  })

  test("a claimed lease cannot be handed off", async () => {
    const runtime = tempDir()
    const run = inRuntime(runtime)
    const rootDir = join(tempDir(), "root")
    const l = await run(L.acquireOperation(rootDir, "service-start"))
    await run(l.handoff("token"))
    const served = await run(L.serveInitialization(rootDir, "token"))
    const err = await run(failure(served.handoff("again")))
    expect(err?.message).toBe("Cannot hand off claimed LocalBase operation ownership.")
    await run(served.release)
  })

  test("withOperation releases after the work", async () => {
    const runtime = tempDir()
    const run = inRuntime(runtime)
    const rootDir = join(tempDir(), "root")
    const p = await run(L.operationPaths(rootDir))
    const inside = await run(
      L.withOperation(
        rootDir,
        "configure",
        Effect.sync(() => L.isDir(p.lock))
      )
    )
    expect(inside).toBe(true)
    expect(L.isDir(p.lock)).toBe(false)
  })

  test("held and running", async () => {
    const runtime = tempDir()
    const run = inRuntime(runtime)
    const rootDir = join(tempDir(), "root")
    expect(await run(L.held(rootDir))).toEqual({ pid: 0, operation: "", held: false })
    const l = await run(L.acquireOperation(rootDir, "restore"))
    expect(await run(L.held(rootDir))).toEqual({ pid: process.pid, operation: "restore", held: true })
    expect(await run(L.running(rootDir, "restore"))).toBe(true)
    expect(await run(L.running(rootDir, "configure"))).toBe(false)
    await run(l.release)
  })
})

describe("release", () => {
  const holdMutation = async (run: ReturnType<typeof inRuntime>, p: L.OpPaths) => {
    fs.mkdirSync(p.mutation, 0o700)
    await run(L.writeJSONAtomic(join(p.mutation, "owner.json"), { version: 1, token: "held", pid: process.pid }))
  }

  // A lease is released even when the mutation lock cannot be taken.
  test("without the mutation lock", async () => {
    const run = inRuntime(tempDir())
    const rootDir = join(tempDir(), "root")
    const l = await run(L.acquireOperation(rootDir, "install model"))
    const p = await run(L.operationPaths(rootDir))
    await holdMutation(run, p)
    l.paths.mutationWait = 50
    await run(l.release)
    expect(L.isDir(p.lock)).toBe(false)
    fs.rmSync(p.mutation, { recursive: true, force: true })
    const began = performance.now()
    const l2 = await run(L.acquireOperation(rootDir, "next"))
    await run(l2.release)
    expect(performance.now() - began).toBeLessThan(1000)
  })

  // Releasing without the mutation lock only ever removes this lease.
  test("without the mutation lock keeps another lease", async () => {
    const run = inRuntime(tempDir())
    const rootDir = join(tempDir(), "root")
    const stale = await run(L.acquireOperation(rootDir, "first"))
    await run(stale.release)
    const current = await run(L.acquireOperation(rootDir, "second"))
    const p = await run(L.operationPaths(rootDir))
    await holdMutation(run, p)
    try {
      stale.paths.mutationWait = 50
      await run(stale.release)
      expect(L.isDir(p.lock)).toBe(true)
    } finally {
      fs.rmSync(p.mutation, { recursive: true, force: true })
      await run(current.release)
    }
  })

  // A removal that fails, as it can on a full copy-on-write volume, keeps trying.
  test("retries a removal that fails", async () => {
    const run = inRuntime(tempDir())
    const rootDir = join(tempDir(), "root")
    const l = await run(L.acquireOperation(rootDir, "install model"))
    let fails = 3
    l.remove = (path) => {
      if (fails-- > 0) {
        // As a partial removal does: the owner record goes first.
        fs.rmSync(join(path, "owner.json"), { force: true })
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
      }
      fs.rmSync(path, { recursive: true, force: true })
    }
    l.retry = 10
    const p = await run(L.operationPaths(rootDir))
    await run(l.release)
    const deadline = performance.now() + 5000
    while (L.isDir(p.lock)) {
      if (performance.now() > deadline) throw new Error("the lease never cleared")
      await Bun.sleep(5)
    }
    const l2 = await run(L.acquireOperation(rootDir, "next"))
    await run(l2.release)
  })
})

// An operation lease's record is synced before it gets its name, and a failed sync leaves the old one.
test("a lease record is synced before its name", async () => {
  const path = join(tempDir(), "owner.json")
  fs.writeFileSync(path, `{"old":true}`, { mode: 0o600 })
  const synced: Array<string> = []
  const sync = (fd: number, name: string) => {
    synced.push(name)
    expect(fs.readFileSync(path, "utf8")).not.toContain(`"new"`)
    fullSync(fd)
  }
  await Effect.runPromise(L.writeJSONAtomic(path, { new: true }, { sync }))
  expect(synced.length).toBe(1)
  expect(synced[0]).not.toBe(path)

  const err = await Effect.runPromise(
    failure(
      L.writeJSONAtomic(
        path,
        { newer: true },
        {
          sync: () => {
            throw new Error("planted sync failure")
          }
        }
      )
    )
  )
  expect(err?.message).toContain("planted sync failure")
  expect(fs.readFileSync(path, "utf8")).toBe(`{"new":true}`)
  expect(fs.readdirSync(dirname(path))).toEqual(["owner.json"])
})
