// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Installing by id, the saved token, and the model and checksum locks. */
import { describe, expect, test } from "bun:test"
import { Duration, Effect, Fiber, Option } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadLayers } from "../../src/catalog/catalog.ts"
import type { Spec } from "../../src/catalog/spec.ts"
import { ByIdRefusal, byId, currentHfToken, InstallFailed } from "../../src/install/byid.ts"
import { withCacheLock, withModelLock } from "../../src/install/install.ts"
import { HTTPStatusError, reason, REASON_GATED } from "../../src/install/reason.ts"
import { Root } from "../../src/root/root.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { env, failure, result, tempDir } from "./helpers.ts"

Object.assign(env, { HOME: tempDir(), XDG_CACHE_HOME: tempDir(), XDG_RUNTIME_DIR: tempDir(), TMPDIR: tempDir() })

const openStore = async () => {
  const r = await result(Store.open(join(tempDir(), "local-base.db")))
  if (r._tag === "Failure") throw new Error(String(r.failure))
  return r.success
}

// byId refuses an unknown id and an ineligible model in their own words, before anything is
// downloaded, and never as an InstallFailed (which is for what model says). The eligibility
// judgement is the caller's.
test("installing by id refuses unknown and ineligible models", async () => {
  const cat = Effect.runSync(loadLayers(""))
  const store = await openStore()
  let judged: Spec | undefined
  const d = {
    catalog: cat,
    root: new Root(tempDir()),
    store,
    started: emptyConfig(),
    ineligible: (s: Spec) => {
      judged = s
      return "it isn't allowed here"
    }
  }
  const unknown = await failure(byId(d, "no-such-model"))
  expect(unknown).toBeInstanceOf(ByIdRefusal)
  expect(unknown?.message).toBe("Unknown model id: no-such-model")
  expect(judged).toBeUndefined()
  const some = cat.all()[0]!
  const refused = await failure(byId(d, some.modelId))
  expect(refused).toBeInstanceOf(ByIdRefusal)
  expect(refused?.message).toBe(`${some.modelId}: it isn't allowed here`)
  expect(judged).toBe(some)
  await result(store.close)
})

test("install failed unwraps", () => {
  const inner = new HTTPStatusError({ code: 403, status: "Forbidden" })
  const err = new InstallFailed({ error: inner })
  expect(err.message).toBe("HTTP 403 Forbidden")
  expect(reason(err)).toBe(REASON_GATED)
})

test("currentHfToken: the saved token, else the one it started with", async () => {
  const store = await openStore()
  const started = { ...emptyConfig(), hfToken: "started" }
  // Nothing saved yet: the read fails, so the start's token is the best left.
  expect(await result(currentHfToken(store, started))).toMatchObject({ success: "started" })
  const saved = { ...emptyConfig(), selected: { llm: ["m"] }, active: { llm: "m" }, hfToken: "saved" }
  expect(await result(store.saveConfig(saved))).toMatchObject({ _tag: "Success" })
  expect(await result(currentHfToken(store, started))).toMatchObject({ success: "saved" })
  await result(store.close)
})

// The checksum cache's lock database is the file its directory names, whatever the root's path
// holds: SQLite reads a "file:" name as a URI, and an unescaped "?" or "#" would put it elsewhere.
describe("the checksum lock is in its directory whatever the path holds", () => {
  for (const name of ["plain", "a?b", "a#b", "a%41b"]) {
    test(name, async () => {
      const parent = tempDir()
      const dir = join(parent, name)
      fs.mkdirSync(dir, { mode: 0o700 })
      expect(await failure(withCacheLock(dir, Effect.void))).toBeUndefined()
      expect(fs.existsSync(join(dir, ".checksums.json.lock.db"))).toBe(true)
      expect(fs.readdirSync(parent)).toEqual([name])
    })
  }
})

test("the cache lock is exclusive and waits", async () => {
  const dir = tempDir()
  const order: Array<string> = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(
        withCacheLock(
          dir,
          Effect.gen(function* () {
            order.push("first in")
            yield* Effect.sleep(Duration.millis(100))
            order.push("first out")
          })
        )
      )
      yield* Effect.sleep(Duration.millis(20))
      yield* withCacheLock(
        dir,
        Effect.sync(() => order.push("second"))
      )
      yield* Fiber.join(first)
    })
  )
  expect(order).toEqual(["first in", "first out", "second"])
})

test("the model lock is per model and released on interruption", async () => {
  const key = "model-lock"
  await Effect.runPromise(
    Effect.gen(function* () {
      const held = yield* Effect.forkChild(withModelLock(key, Effect.never))
      yield* Effect.yieldNow
      // While held, a second waits until it gives up.
      const waited = yield* withModelLock(key, Effect.void).pipe(Effect.timeoutOption(Duration.millis(50)))
      expect(Option.isNone(waited)).toBe(true)
      // Another model is not held up.
      const other = yield* withModelLock(key + "-other", Effect.succeed(1)).pipe(
        Effect.timeoutOption(Duration.millis(50))
      )
      expect(Option.isSome(other)).toBe(true)
      yield* Fiber.interrupt(held)
      const again = yield* withModelLock(key, Effect.succeed(1)).pipe(Effect.timeoutOption(Duration.millis(50)))
      expect(Option.isSome(again)).toBe(true)
    })
  )
})
