// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installing by id, the token it uses, and the model and checksum locks. */
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import type { Spec } from "../../src/catalog/spec.ts"
import { ByIdRefusal, byId, currentHfToken } from "../../src/install/byid.ts"
import { withCacheLock, withModelLock } from "../../src/install/install.ts"
import { reason } from "../../src/install/reason.ts"
import { Root } from "../../src/root/root.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { failureOf, openStore, run, sleep } from "../effects.ts"
import { afterTest, tempDir } from "../tempDirs.ts"
import { BODY, newInstall } from "./helpers.ts"

test("installing by id refuses an unknown model, then one its caller finds ineligible", async () => {
  const catalog = builtInCatalog()
  const judged: Array<Spec> = []
  const ineligible = (spec: Spec) => (judged.push(spec), "it isn't allowed here")
  const deps = { catalog, root: new Root(tempDir()), store: await openStore(), started: emptyConfig(), ineligible }
  const spec = catalog.all()[0]!
  for (const [id, message] of [
    ["no-such-model", "Unknown model id: no-such-model"],
    [spec.modelId, `${spec.modelId}: it isn't allowed here`]
  ] as const) {
    const refused = await failureOf(byId(deps, id))
    expect(refused).toBeInstanceOf(ByIdRefusal)
    expect(refused?.message).toBe(message)
  }
  expect(judged).toEqual([spec])
})

test("the saved token is used, or the one it started with when none can be read", async () => {
  const store = await openStore()
  const token = () => run(currentHfToken(store, { ...emptyConfig(), hfToken: "started" }))
  expect(await token()).toBe("started")
  await run(store.saveConfig({ ...emptyConfig(), selected: { llm: ["m"] }, active: { llm: "m" }, hfToken: "saved" }))
  expect(await token()).toBe("saved")
})

test.each(["plain", "a?b", "a#b", "a%41b"])("the checksum lock stays in a directory called %s", async (name) => {
  const parent = tempDir()
  const dir = join(parent, name)
  fs.mkdirSync(dir, { mode: 0o700 })
  await run(withCacheLock(dir, Effect.void))
  expect(fs.existsSync(join(dir, ".checksums.json.lock.db"))).toBe(true)
  expect(fs.readdirSync(parent)).toEqual([name])
})

test("the checksum lock is held by one at a time", async () => {
  const dir = tempDir()
  const order: Array<string> = []
  const hold = (name: string, ms: number) =>
    run(
      withCacheLock(
        dir,
        Effect.gen(function* () {
          order.push(`${name} in`)
          yield* Effect.sleep(ms)
          order.push(`${name} out`)
        })
      )
    )
  const first = hold("first", 100)
  await sleep(20)
  await Promise.all([first, hold("second", 0)])
  expect(order).toEqual(["first in", "first out", "second in", "second out"])
})

test("a model's lock holds up only that model, until its install is cancelled", async () => {
  const held = Effect.runFork(withModelLock("one", Effect.never))
  const waits = async (key: string) =>
    (await failureOf(withModelLock(key, Effect.void).pipe(Effect.timeout(50)))) !== undefined
  expect([await waits("one"), await waits("another")]).toEqual([true, false])
  held.interruptUnsafe()
  expect(await waits("one")).toBe(false)
})

test("only a lock that another process holds is blamed on one", async () => {
  const f = newInstall()
  f.write("m.bin", BODY)
  const other = new Database(f.path(".checksums.json.lock.db"), { create: true })
  other.run("BEGIN EXCLUSIVE")
  afterTest(() => other.close())
  const failure = await f.install()
  expect(failure?.message).toContain("another LocalBase process is using the record of checked files")
  expect([reason(failure), f.read("m.bin")]).toEqual(["check_failed", BODY])
}, 20_000)
