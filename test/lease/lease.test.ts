// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The lease one operation on a root holds: nobody else gets it, and it never outlives its process. */
import { beforeEach, describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as L from "../../src/lease/lease.ts"
import { isLocked } from "../../src/lease/lock.ts"
import { cleanUpAfterAll, plant, resetEnv, run, tempRoot, testEnv } from "../root/helpers.ts"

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
    isHeld: () => isLocked(paths.lock)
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

  test("waits without stopping anything else, and can be interrupted", async () => {
    const { root, acquire, isHeld } = await freshRoot()
    const first = await acquire("first")
    let ticks = 0
    const timer = setInterval(() => ticks++, 1)
    const waiting = await run(Effect.forkDetach(L.acquireOperation(root, "second")))
    while (ticks < 20) await Bun.sleep(1)
    clearInterval(timer)
    await run(Fiber.interrupt(waiting))
    await run(first.release)
    expect(isHeld()).toBe(false)
  })

  test("goes on when its record can't be written, since that is only for messages", async () => {
    const { root, paths, acquire } = await freshRoot()
    fs.mkdirSync(join(paths.record, "in-the-way"), { recursive: true })
    const l = await acquire("on a full disk")
    expect(await run(L.held(root))).toEqual({ pid: process.pid, operation: "", held: true })
    await run(l.release)
  })

  test("is told apart from what the last one's record says", async () => {
    const { root, paths, acquire } = await freshRoot()
    await run((await acquire("restore")).release)
    expect(fs.existsSync(paths.record)).toBe(true)
    expect([await run(L.held(root)), await run(L.running(root, "restore"))]).toEqual([free, false])
  })

  test("released twice leaves the lease of whoever came next", async () => {
    const { acquire, isHeld } = await freshRoot()
    const first = await acquire("first")
    await run(first.release)
    await acquire("second")
    await run(first.release)
    expect(isHeld()).toBe(true)
  })
})

describe("an older version's lease", () => {
  const TOO_LONG = { wait: 60 }

  test("is left to it while it may be alive, and the refusal says what to do", async () => {
    const { root, paths, isHeld } = await freshRoot()
    const refusal = () => messageOf(L.acquireOperationWith(root, "configure", TOO_LONG))
    plant(join(paths.older, "owner.json"), 0o600, JSON.stringify({ pid: process.pid }))
    expect(await refusal()).toContain(`an older version of LocalBase (process ${process.pid}) is working on it.`)
    expect(await run(L.held(root))).toMatchObject({ pid: process.pid, held: true })
    fs.rmSync(join(paths.older, "owner.json"))
    expect(await refusal()).toContain(`If none runs any more, delete the folder ${paths.older}, then try again.`)
    expect([fs.existsSync(paths.older), isHeld()]).toEqual([true, false])
  })

  test("goes when its owner is dead", async () => {
    const { paths, acquire } = await freshRoot()
    plant(join(paths.older, "owner.json"), 0o600, JSON.stringify({ pid: Bun.spawnSync(["true"]).pid }))
    await acquire("next")
    expect(fs.existsSync(paths.older)).toBe(false)
  })
})

test("operations killed at any moment while others compete never block the root, and never hold it together", async () => {
  const { root, acquire, isHeld } = await freshRoot()
  const marker = join(tempRoot(), "..", "marker")
  const said: Array<string> = []
  let kills = 0
  const worker = async (rounds: number) => {
    for (let i = 0; i < rounds; i++) {
      const p = Bun.spawn(["bun", join(import.meta.dir, "probe.ts"), "loop", root, marker], {
        env: { ...process.env, ...testEnv },
        stdout: "pipe",
        stderr: "inherit"
      })
      const reader = p.stdout.getReader()
      const decoder = new TextDecoder()
      let text = ""
      let killing: Promise<void> | undefined
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        text += decoder.decode(r.value)
        // From its first turn on it takes and releases the lease all the time, so any moment is in the middle of that.
        if (text.includes("\n")) killing ??= Bun.sleep(Math.random() * 60).then(() => void p.kill("SIGKILL"))
      }
      await p.exited
      expect(p.signalCode).toBe("SIGKILL")
      kills++
      said.push(...text.trim().split("\n"))
    }
  }
  await Promise.all([worker(12), worker(12), worker(12)])
  expect(kills).toBe(36)
  expect(said.filter((line) => line !== "held")).toEqual([])
  await run((await acquire("after them all")).release)
  expect(isHeld()).toBe(false)
}, 240_000)

describe("a lease handed to the gateway a service starts", () => {
  const TOKEN = "11111111-2222-4333-8444-555555555555"

  test("lets the gateway with its token go before others, who come after it", async () => {
    const { root, acquire, isHeld } = await freshRoot()
    const l = await acquire("service-start")
    await run(l.handoff(TOKEN))
    await run(l.release)
    expect(isHeld()).toBe(false)
    expect(await messageOf(L.acquireOperationWith(root, "stop", { wait: 60 }))).toContain("service-start-handoff")
    expect(await messageOf(L.acquireOperationWith(root, "serve", { wait: 60 }, "another"))).toContain("Timed out")
    const served = await run(L.serveInitialization(root, TOKEN))
    expect(await run(L.held(root))).toMatchObject({ operation: "serve-initialize", held: true })
    await run(served.release)
    await run((await acquire("stop")).release)
  })

  test("keeps nobody waiting for a gateway that never comes", async () => {
    const { paths, acquire } = await freshRoot()
    await run((await acquire("service-start")).handoff(TOKEN))
    const record = JSON.parse(fs.readFileSync(paths.record, "utf8"))
    expect(record.nextUntil - Date.now()).toBeLessThanOrEqual(L.HANDOFF_TTL_MS)
    // Its time is over, or the clock was set back since.
    for (const nextUntil of [Date.now() - 1, Date.now() + 3_600_000]) {
      fs.writeFileSync(paths.record, JSON.stringify({ ...record, nextUntil }))
      await run((await acquire("next")).release)
    }
  })

  test("isn't waited for when there is none", async () => {
    const { root } = await freshRoot()
    await run((await run(L.serveInitialization(root, TOKEN))).release)
  })
})
