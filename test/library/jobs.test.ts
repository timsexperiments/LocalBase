// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Imports: running, cancelled, stopped, limited, and published in one step. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { CODE_CANCELLED, CODE_TIMED_OUT, IMPORT_DEADLINE_MS, importedDir } from "../../src/acquire/acquire.ts"
import { plan, progress } from "../../src/acquire/plan.ts"
import { LeaseError, OperationBusyError, withOperation } from "../../src/lease/lease.ts"
import {
  type Hooks,
  ImportRunningError,
  ImportsBusyError,
  KEPT_FINISHED_IMPORTS,
  MAX_ACTIVE_IMPORTS
} from "../../src/library/jobs.ts"
import { FileSystemError } from "../../src/safefile/safefile.ts"
import { IMPORT_DEADLINE_KEY, IMPORT_MAX_UNKNOWN_KEY } from "../../src/store/settings.ts"
import { failureOf, openStore, run, sleep, waitFor } from "../effects.ts"
import { capture } from "../runtime/logs.ts"
import { afterTest } from "../tempDirs.ts"
import {
  fileSource,
  importing,
  newTestLibrary,
  placeImport,
  planFor,
  published,
  slowSource,
  stagedFiles,
  stagingDir,
  startImport
} from "./helpers.ts"

const asRoot = process.getuid?.() === 0

/** Makes dir unwritable until the test ends. */
const lock = (dir: string) => {
  fs.chmodSync(dir, 0o500)
  afterTest(() => fs.chmodSync(dir, 0o700))
}

describe("an import", () => {
  test("that is cancelled ends, with what it downloaded removed", async () => {
    const i = await importing(slowSource(), "m")
    await i.downloading()
    expect(i.cancel()).toBe(true)
    expect(await i.ended()).toMatchObject({
      ...{ state: "cancelled", errorCode: CODE_CANCELLED, error: "" },
      detail: "The import was cancelled, and what it downloaded was removed."
    })
    expect(stagedFiles(i.l)).toBe(0)
    expect([i.l.cancelImport("imp_none"), i.cancel(), i.now().errorCode]).toEqual([false, true, CODE_CANCELLED])
  })

  test.skipIf(asRoot)("whose download cannot be removed on a cancel says so, and logs it", async () => {
    const l = await newTestLibrary()
    const logs = capture()
    const p = await run(planFor(l.root.dir, slowSource(), "m"))
    const id = await run(l.startImport(p, "").pipe(Effect.provide(logs.layer)))
    await waitFor("the download", () => l.job(id)!.progress.done > 0)
    lock(stagingDir(l))
    l.cancelImport(id)
    await waitFor("the end", () => l.job(id)!.state !== "running")
    const { state, detail } = l.job(id)!
    expect(state).toBe("cancelled")
    expect(detail).toContain("could not be removed")
    expect(logs.events("model.import-cleanup-failed", "model.import-cancelled").map((e) => e.level)).toEqual([
      ...["Info", "Warn"]
    ])
  })

  test("that passes its deadline keeps what it has, to go on from", async () => {
    const i = await importing(slowSource(), "m", { deadlineMs: 300 })
    expect((await i.ended()).errorCode).toBe(CODE_TIMED_OUT)
    expect(stagedFiles(i.l)).toBe(1)
  })

  test("that a shutdown ends keeps what it has, to go on from", async () => {
    const i = await importing(slowSource(), "m")
    await i.downloading()
    await run(i.l.stopImports(5000))
    expect(i.now().state).toBe("failed")
    expect(i.now().errorCode).not.toBe(CODE_CANCELLED)
    expect(stagedFiles(i.l)).toBe(1)
  })
})

test("a few imports run at once, and each model once", async () => {
  const l = await newTestLibrary()
  const source = slowSource()
  const running = []
  for (let n = 0; n < MAX_ACTIVE_IMPORTS; n++) running.push(await startImport(l, source, `m${n}`))
  const refusal = async (id: string) => failureOf(l.startImport(await run(planFor(l.root.dir, source, id)), ""))
  expect(await refusal("another")).toBeInstanceOf(ImportsBusyError)
  expect(await refusal("m0")).toBeInstanceOf(ImportRunningError)
  running[0]!.cancel()
  await running[0]!.ended()
  expect(await refusal("another")).toBeUndefined()
})

test("only the latest finished imports are remembered", async () => {
  const l = await newTestLibrary()
  for (let n = 0; n < KEPT_FINISHED_IMPORTS + 10; n++) {
    l.jobs.remember({
      ...{ id: `job${n}`, state: "done", started: n, progress: progress({ phase: "" }), plan: plan() },
      ...{ error: "", detail: "", errorCode: "", model: undefined, selection: undefined }
    })
    l.jobs.trim()
  }
  expect(l.jobs.ids()).toHaveLength(KEPT_FINISHED_IMPORTS)
  expect(l.job("job0")).toBeUndefined()
})

test("the root's settings limit an import, and unreadable ones leave the defaults", async () => {
  const limits = async (deadlineHours?: string, unknownGiB?: string) => {
    const l = await newTestLibrary()
    if (deadlineHours !== undefined) await run(l.store.setSetting(IMPORT_DEADLINE_KEY, deadlineHours))
    if (unknownGiB !== undefined) await run(l.store.setSetting(IMPORT_MAX_UNKNOWN_KEY, unknownGiB))
    const p = plan()
    return [await run(l.importLimits(p)), p.maxUnknownBytes]
  }
  expect(await limits("12", "512")).toEqual([12 * 3_600_000, 512 * 2 ** 30])
  for (const bad of [undefined, "0", "-1", "lots", ""]) {
    expect(await limits(bad, bad), bad).toEqual([IMPORT_DEADLINE_MS, 0])
  }
})

test("a running import keeps to the root's settings", async () => {
  const l = await newTestLibrary()
  l.jobs.hooks = { deadlineMs: 50 }
  await run(l.store.setSetting(IMPORT_DEADLINE_KEY, "1"))
  await run(l.store.setSetting(IMPORT_MAX_UNKNOWN_KEY, "7"))
  const i = await startImport(l, slowSource(), "m")
  await sleep(300)
  expect(i.now()).toMatchObject({ state: "running", plan: { maxUnknownBytes: 7 * 2 ** 30 } })
})

describe("publishing", () => {
  test("waits while a change holds the root, which a download never does", async () => {
    const l = await newTestLibrary()
    const rest = Promise.withResolvers<void>()
    const source = fileSource(rest.promise)
    const imports = [await startImport(l, source, "first"), await startImport(l, source, "second")]
    for (const i of imports) await i.downloading()
    const asked = Date.now()
    const change = Effect.promise(async () => {
      expect(Date.now() - asked).toBeLessThan(2000)
      rest.resolve()
      await sleep(300)
      return imports.map((i) => i.now().state)
    })
    expect(await run(withOperation(l.root.dir, "update runtime configuration", change))).toEqual(["running", "running"])
    for (const i of imports) {
      expect(await i.ended()).toMatchObject({ state: "done", error: "", model: { id: i.id } })
      expect(await published(l, i.id)).toEqual({ listed: true, files: 1 })
    }
    expect(stagedFiles(l)).toBe(0)
  })

  const busy = Effect.fail(new OperationBusyError({ message: "held" }))

  test("tries again until the root is free", async () => {
    let tries = 0
    const withLease: Hooks["withLease"] = (dir, op, fn) => (++tries <= 3 ? busy : withOperation(dir, op, fn))
    const i = await importing(fileSource(), "m", { retryEveryMs: 5, withLease })
    expect((await i.ended()).state).toBe("done")
    expect(tries).toBeGreaterThanOrEqual(4)
  })

  test("can be cancelled while it waits", async () => {
    let waiting = false
    const i = await importing(fileSource(), "m", { retryEveryMs: 5, withLease: () => ((waiting = true), busy) })
    await waitFor("the wait", () => waiting)
    i.cancel()
    expect(await i.ended()).toMatchObject({ state: "cancelled", errorCode: CODE_CANCELLED, error: "" })
    expect([await published(i.l, "m"), stagedFiles(i.l)]).toEqual([{ listed: false, files: 0 }, 0])
  })

  test.each([
    ["failure", Effect.fail(new LeaseError({ message: "the disk is on fire" }))],
    ["defect", Effect.die(new Error("the disk is on fire"))]
  ])("is not tried again after another %s, which it tells", async (_, failing) => {
    let tries = 0
    const i = await importing(fileSource(), "m", { retryEveryMs: 5, withLease: () => (tries++, failing) })
    expect(await i.ended()).toMatchObject({ state: "failed", error: "the disk is on fire" })
    expect(tries).toBe(1)
  })

  test("moves and records under one hold of the root, whatever is cancelled between", async () => {
    const rest = Promise.withResolvers<void>()
    let inside = false
    const steps: Array<[string, boolean]> = []
    const i = await importing(fileSource(rest.promise), "m", {
      withLease: (dir, op, fn) => {
        const held = Effect.suspend(() => ((inside = true), fn))
        return withOperation(dir, op, held.pipe(Effect.ensuring(Effect.sync(() => (inside = false)))))
      },
      publish: (step) => {
        steps.push([step, inside])
        if (step === "after-publish") i.cancel()
      }
    })
    rest.resolve()
    expect((await i.ended()).state).toBe("done")
    expect(steps).toEqual(["before-publish", "after-publish", "after-record"].map((step) => [step, true]))
    expect(await published(i.l, "m")).toEqual({ listed: true, files: 1 })
  })

  test("clears what another process left while this one downloaded", async () => {
    const rest = Promise.withResolvers<void>()
    const i = await importing(fileSource(rest.promise), "m")
    await i.downloading()
    placeImport(i.l, "m", "left-behind")
    rest.resolve()
    expect((await i.ended()).state).toBe("done")
    expect(fs.readdirSync(importedDir(i.l.root.dir, "m"))).toEqual(["m.gguf"])
  })
})

describe("clearing what a crash left", () => {
  test("removes only what nothing records, and nothing while the record can't be read", async () => {
    const l = await newTestLibrary()
    for (const id of ["kept", "orphan"]) placeImport(l, id)
    await run(l.store.saveImportedModel("kept", `{"id":"kept"}`))
    const readable = l.store
    const closed = await openStore()
    await run(closed.close)
    l.store = closed
    expect(await failureOf(l.jobs.reclaim("orphan"))).toBeDefined()
    l.store = readable
    expect((await published(l, "orphan")).files).toBe(1)
    for (const id of ["kept", "orphan", "absent"]) await run(l.jobs.reclaim(id))
    expect([(await published(l, "kept")).files, (await published(l, "orphan")).files]).toEqual([1, 0])
  })

  test("takes the root first, and only when there is something to clear", async () => {
    const l = await newTestLibrary()
    placeImport(l, "left")
    const filesWhenTaken: Array<number> = []
    l.jobs.hooks = {
      withLease: (dir, op, fn) => {
        filesWhenTaken.push(fs.readdirSync(importedDir(dir, "left")).length)
        return withOperation(dir, op, fn)
      }
    }
    await run(l.prepareImport(plan({ id: "left" })))
    expect(fs.existsSync(importedDir(l.root.dir, "left"))).toBe(false)
    await run(l.prepareImport(plan({ id: "nothing" })))
    expect(filesWhenTaken).toEqual([1])
  })

  test.skipIf(asRoot)("says what it could not remove", async () => {
    const l = await newTestLibrary()
    placeImport(l, "stuck")
    lock(importedDir(l.root.dir, "stuck"))
    const failed = await failureOf(l.prepareImport(plan({ id: "stuck" })))
    expect(failed).toBeInstanceOf(FileSystemError)
    expect(failed?.message).toContain("stuck")
  })
})

test.each([
  ["before-publish", { listed: false, files: 0 }],
  ["after-publish", { listed: false, files: 1 }],
  ["after-record", { listed: true, files: 1 }]
])("a process killed %s leaves a whole model, or one that can be imported again", async (step, left) => {
  const source = fileSource()
  const l = await newTestLibrary()
  const script = join(import.meta.dir, "fixtures", "publishKill.ts")
  const child = Bun.spawn([process.execPath, script, l.root.dir, source, step], { stdout: "ignore", stderr: "pipe" })
  await child.exited
  expect(child.signalCode, await new Response(child.stderr).text()).toBe("SIGKILL")
  expect(await published(l, "killed")).toEqual(left)
  const again = await (await startImport(l, source, "killed")).ended()
  if (left.listed) expect(again.error).toContain("already imported")
  else expect(again).toMatchObject({ state: "done", error: "" })
  expect(await published(l, "killed")).toEqual({ listed: true, files: 1 })
})
