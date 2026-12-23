// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The lease one operation on a root holds: nobody else gets it, and it never outlives its process. */
import { beforeEach, describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as L from "../../src/lease/lease.ts"
import { cleanUpAfterAll, plant, resetEnv, run, tempRoot } from "../root/helpers.ts"

cleanUpAfterAll()
beforeEach(() => resetEnv())

const messageOf = async (e: Effect.Effect<unknown, { readonly message: string }>) =>
  run(Effect.match(e, { onFailure: (err) => err.message, onSuccess: () => "succeeded" }))

/** A root nobody has an operation on yet, and the files of its lease. */
const freshRoot = async () => {
  const root = tempRoot()
  const paths = await run(L.operationPaths(root))
  return {
    root,
    paths,
    acquire: (operation: string) => run(L.acquireOperation(root, operation)),
    isHeld: () => L.isDir(paths.lock),
    record: () => JSON.parse(fs.readFileSync(paths.owner, "utf8")) as Record<string, unknown>
  }
}

const free = { pid: 0, operation: "", held: false }

describe("an operation", () => {
  test("holds its root by name until it's released", async () => {
    const { root, acquire, isHeld } = await freshRoot()
    expect(await run(L.held(root))).toEqual(free)
    const l = await acquire("restore")
    expect(await run(L.held(root))).toEqual({ pid: process.pid, operation: "restore", held: true })
    expect([await run(L.running(root, "restore")), await run(L.running(root, "configure"))]).toEqual([true, false])
    await run(l.release)
    expect([await run(L.held(root)), isHeld()]).toEqual([free, false])
    expect(await run(L.withOperation(root, "configure", Effect.sync(isHeld)))).toBe(true)
    expect(isHeld()).toBe(false)
  })

  test("waits for the one before it", async () => {
    const { root, acquire } = await freshRoot()
    const first = await acquire("first")
    const order: Array<string> = []
    const second = await run(
      Effect.forkDetach(
        L.withOperation(
          root,
          "second",
          Effect.sync(() => order.push("second starts"))
        )
      )
    )
    await Bun.sleep(150)
    order.push("first ends")
    await run(first.release)
    await run(Fiber.join(second))
    expect(order).toEqual(["first ends", "second starts"])
  })

  test("is refused as busy once it has waited, ten seconds unless told otherwise", async () => {
    expect(L.waitLimit({})).toBe(10_000)
    const { root, acquire } = await freshRoot()
    await acquire("first")
    const began = performance.now()
    const err = await run(Effect.flip(L.acquireOperationWith(root, "second", { wait: 100 })))
    const waited = performance.now() - began
    expect(err).toBeInstanceOf(L.OperationBusyError)
    expect(err.message).toStartWith(`Timed out waiting to second LocalBase root ${root}; another LocalBase operation`)
    expect([waited >= 99, waited < 2500]).toEqual([true, true])
  })

  test("is refused at once when the lease is no lease", async () => {
    const { root, paths } = await freshRoot()
    plant(paths.lock, 0o600, "")
    const began = performance.now()
    expect(await messageOf(L.acquireOperationWith(root, "second", { wait: 5000 }))).toBe(
      `Cannot coordinate LocalBase operations for ${root}: operation metadata is invalid.`
    )
    expect(performance.now() - began).toBeLessThan(2500)
  })

  test("takes the lease of a process that died", async () => {
    const { acquire, paths, record } = await freshRoot()
    await acquire("dead")
    const dead = Bun.spawnSync(["true"]).pid
    expect(L.presence(dead)).toBe(0)
    fs.writeFileSync(paths.owner, JSON.stringify({ ...record(), pid: dead }))
    await acquire("after a crash")
    expect(record()).toMatchObject({ operation: "after a crash", pid: process.pid })
  })

  test("asks about a pid as the system would cut it", () => {
    expect([L.presence(2 ** 31), L.presence(2 ** 32 + process.pid)]).toEqual([0, 1])
  })

  test("writes its record to the disk before it gets its name, or fails and leaves nothing", async () => {
    const { root, paths, isHeld } = await freshRoot()
    const seen: Array<boolean> = []
    const sync = () => void seen.push(fs.existsSync(paths.owner))
    await run(Effect.flatMap(L.acquireOperationWith(root, "synced", { sync }), (l) => l.release))
    expect(seen).toEqual([false])
    const broken = () => {
      throw new Error("PLANTED")
    }
    expect(await messageOf(L.acquireOperationWith(root, "broken", { sync: broken }))).toContain("PLANTED")
    expect(isHeld()).toBe(false)
  })
})

describe("a lease handed to the gateway a service starts", () => {
  const TOKEN = "11111111-2222-4333-8444-555555555555"

  test("outlives the command that started it, and is claimed by the gateway with its token", async () => {
    const { root, acquire, isHeld, record } = await freshRoot()
    const l = await acquire("service-start")
    await run(l.handoff(TOKEN))
    await run(l.release)
    expect(isHeld()).toBe(true)
    const served = await run(L.serveInitialization(root, TOKEN))
    expect(served.claimed).toBe(true)
    expect(record()).toMatchObject({ operation: "serve-initialize", pid: process.pid })
    expect(record()["handoffToken"]).toBeUndefined()
    expect(await messageOf(served.handoff("again"))).toBe("Cannot hand off claimed LocalBase operation ownership.")
    await run(served.release)
    expect(isHeld()).toBe(false)
  })

  test("isn't another gateway's to claim", async () => {
    const { root, acquire, record } = await freshRoot()
    await run((await acquire("service-start")).handoff(TOKEN))
    const claim = L.serveInitialization(root, "another-token")
    await run(Effect.ignore(Effect.timeout(claim, 200)))
    expect(record()).toMatchObject({ operation: "service-start-handoff", handoffToken: TOKEN })
  })

  test("isn't waited for when there is none", async () => {
    const { root } = await freshRoot()
    expect((await run(L.serveInitialization(root, TOKEN))).claimed).toBe(false)
  })
})

describe("a release", () => {
  /** Holds the lock that edits of a lease take, as a live process would. */
  const holdEdits = (paths: L.OpPaths) => {
    plant(join(paths.mutation, "owner.json"), 0o600, JSON.stringify({ version: 1, token: "held", pid: process.pid }))
  }

  test("works while something else edits the lease", async () => {
    const { acquire, paths, isHeld } = await freshRoot()
    const l = await acquire("install model")
    holdEdits(paths)
    l.paths.mutationWait = 50
    await run(l.release)
    expect(isHeld()).toBe(false)
  })

  test("leaves the lease someone took since", async () => {
    const { acquire, paths, record } = await freshRoot()
    const first = await acquire("first")
    await run(first.release)
    await acquire("second")
    for (const edited of [false, true]) {
      if (edited) holdEdits(paths)
      first.paths.mutationWait = 50
      await run(first.release)
      expect(record()["operation"]).toBe("second")
    }
  })

  test("that a full disk stops half way tries again until it's done", async () => {
    const { acquire, isHeld } = await freshRoot()
    const l = await acquire("install model")
    let failures = 3
    l.retry = 10
    l.remove = (path) => {
      if (failures-- === 0) return fs.rmSync(path, { recursive: true })
      fs.rmSync(join(path, "owner.json"), { force: true })
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    }
    await run(l.release)
    for (const deadline = performance.now() + 5000; isHeld() && performance.now() < deadline;) await Bun.sleep(5)
    expect(isHeld()).toBe(false)
  })
})
