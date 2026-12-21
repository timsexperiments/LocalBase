// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/lab_debug.go: the reliability lab's debug listener (Go has no test of its own; the lab
// reads /debug/stats).
import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { Deferred, Effect, Fiber } from "effect"
import { labStats, liveFibers, startLabDebug } from "../../src/cmd/labdebug.ts"
import { sandbox } from "./harness.ts"

sandbox()

describe("lab_debug.go", () => {
  test("serves the process's counts in Go's keys, and frees on asking", async () => {
    const d = startLabDebug("127.0.0.1:0", false)
    if (d === undefined) throw new Error("no listener")
    try {
      const stats = (await (await fetch(`http://127.0.0.1:${d.port}/debug/stats`)).json()) as Record<string, number> // the JSON labStats wrote
      expect(Object.keys(stats)).toEqual([
        "goroutines",
        "fds",
        "threads",
        "heapInuse",
        "heapAlloc",
        "heapObjects",
        "sys",
        "numGC"
      ])
      expect(stats.fds).toBeGreaterThan(0)
      expect(stats.heapObjects).toBeGreaterThan(0)
      expect((await fetch(`http://127.0.0.1:${d.port}/debug/free`)).status).toBe(200)
      expect((await fetch(`http://127.0.0.1:${d.port}/elsewhere`)).status).toBe(404)
    } finally {
      d.stop()
    }
  })

  test("a release build, or no address, has none", () => {
    expect(startLabDebug("127.0.0.1:0", true)).toBeUndefined()
    expect(startLabDebug(undefined, false)).toBeUndefined()
    expect(startLabDebug("", false)).toBeUndefined()
  })

  test("an address it can't use is said and the command carries on", () => {
    const said: Array<string> = []
    expect(startLabDebug("nowhere", false, (l) => said.push(l))).toBeUndefined()
    expect(said).toEqual(["lab debug listener: listen tcp: address nowhere: missing port in address"])
  })

  // Unlike Go's lab-only build, any unstamped build has the listener, so it stays on loopback.
  test("an address off loopback is refused", () => {
    const said: Array<string> = []
    expect(startLabDebug(":0", false, (l) => said.push(l))).toBeUndefined()
    expect(startLabDebug("0.0.0.0:0", false, (l) => said.push(l))).toBeUndefined()
    expect(said).toEqual([
      "lab debug listener: address :0: only a loopback address is allowed, such as 127.0.0.1:0",
      "lab debug listener: address 0.0.0.0:0: only a loopback address is allowed, such as 127.0.0.1:0"
    ])
  })

  // Go's listener is a goroutine: a command that finishes isn't held open by it.
  test("the listener doesn't keep a command running", () => {
    const main = resolve(import.meta.dir, "../../src/main.ts")
    const p = Bun.spawnSync(["bun", main, "--version"], {
      env: { ...process.env, LOCALBASE_LAB_DEBUG_ADDR: "127.0.0.1:0" },
      timeout: 30_000
    })
    expect(p.exitCode).toBe(0)
  })

  // The lab's goroutines: test/lab checks there are some, and test/chaos that a held request holds one.
  test("goroutines are the fibers the supervised program has running", async () => {
    const before = labStats()["goroutines"] ?? 0
    const during = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const held = yield* Effect.forEach([1, 2, 3], () => Effect.forkChild(Deferred.await(gate)))
        const n = labStats()["goroutines"] ?? 0
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.joinAll(held)
        return n
      }).pipe(Effect.withSupervisor(liveFibers))
    )
    expect(during - before).toBe(4) // the region's own fiber and the three it forked
    expect(labStats()["goroutines"]).toBe(before)
  })
})
