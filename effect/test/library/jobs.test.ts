// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/library: jobs_test.go and publish_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { CODE_CANCELLED, CODE_TIMED_OUT, IMPORT_DEADLINE_MS, importedDir } from "../../src/acquire/acquire.ts"
import {
  ImportRunningError,
  ImportsBusyError,
  KEPT_FINISHED_IMPORTS,
  MAX_ACTIVE_IMPORTS
} from "../../src/library/jobs.ts"
import type { Library } from "../../src/library/library.ts"
import { plan, progress } from "../../src/acquire/plan.ts"
import { LeaseError, OperationBusyError, withOperation } from "../../src/lease/lease.ts"
import { FileSystemError } from "../../src/safefile/safefile.ts"
import { IMPORT_DEADLINE_KEY, IMPORT_MAX_UNKNOWN_KEY } from "../../src/store/localSchema.ts"
import { open as openStore } from "../../src/store/handle.ts"
import {
  downloading,
  ended,
  failure,
  Gate,
  gatedSource,
  logs,
  newTestLibrary,
  planFor,
  run,
  sleep,
  slowSource,
  stagedFiles,
  tempDir,
  waitJob
} from "./helpers.ts"

const start = async (l: Library, source: string, id: string): Promise<string> =>
  run(l.startImport(await planFor(l, source, id), ""))

const listed = async (l: Library, id: string): Promise<boolean> =>
  (await run(l.store.importedModels())).some((r) => r.id === id)

const importedFiles = (l: Library, id: string): number => {
  try {
    return fs.readdirSync(importedDir(l.root.dir, id)).length
  } catch {
    return 0
  }
}

const busy = () => new OperationBusyError({ message: "held" })

describe("imports", () => {
  // A person can stop an import, and what it downloaded goes with it.
  test("TestCancelStopsAnImportAndRemovesItsFiles", async () => {
    const l = await newTestLibrary()
    const id = await start(l, slowSource(), "c1")
    await waitJob(l, id, downloading)
    expect(l.cancelImport(id)).toBe(true)
    const j = await waitJob(l, id, ended)
    expect([j.state, j.errorCode, j.error, j.detail]).toEqual([
      "cancelled",
      CODE_CANCELLED,
      "",
      "The import was cancelled, and what it downloaded was removed."
    ])
    expect(stagedFiles(l)).toBe(0)
    expect(l.cancelImport("imp_none")).toBe(false)
    // Cancelling a finished job changes nothing.
    expect(l.cancelImport(id)).toBe(true)
    expect(l.job(id)?.errorCode).toBe(CODE_CANCELLED)
  })

  // A cancel that could not remove the download says so, instead of saying it did.
  test.skipIf(process.getuid?.() === 0)("TestCancelSaysWhenItCouldNotRemoveTheFiles", async () => {
    const l = await newTestLibrary()
    logs.length = 0
    const id = await start(l, slowSource(), "c3")
    await waitJob(l, id, downloading)
    const staging = join(l.root.dir, "models", ".staging")
    fs.chmodSync(staging, 0o500)
    try {
      expect(l.cancelImport(id)).toBe(true)
      const j = await waitJob(l, id, ended)
      expect([j.state, j.errorCode, j.error]).toEqual(["cancelled", CODE_CANCELLED, ""])
      expect(j.detail).toContain("could not be removed")
      expect(j.detail).not.toContain("was removed")
      const events = logs.map((x) => [x.annotations["event"], x.level])
      expect(events).toContainEqual(["model.import-cleanup-failed", "Warn"])
      expect(events).toContainEqual(["model.import-cancelled", "Info"])
    } finally {
      fs.chmodSync(staging, 0o700)
    }
  })

  // A person cancelling a job whose log goes nowhere still gets the same answer. (Go's library may have
  // no log; here every line goes to the Effect logger, so this runs with the test logger cleared.)
  test.skipIf(process.getuid?.() === 0)("TestCancelWithNoLogWhenItCouldNotRemoveTheFiles", async () => {
    const l = await newTestLibrary()
    const id = await start(l, slowSource(), "c4")
    await waitJob(l, id, downloading)
    const staging = join(l.root.dir, "models", ".staging")
    fs.chmodSync(staging, 0o500)
    try {
      l.cancelImport(id)
      expect((await waitJob(l, id, ended)).detail).toContain("could not be removed")
    } finally {
      fs.chmodSync(staging, 0o700)
    }
  })

  // A download does not hold the root: a configuration change can happen meanwhile.
  test("TestADownloadDoesNotHoldTheRoot", async () => {
    const l = await newTestLibrary()
    const id = await start(l, slowSource(), "c2")
    await waitJob(l, id, downloading)
    const t0 = Date.now()
    await run(withOperation(l.root.dir, "update runtime configuration", Effect.void))
    expect(Date.now() - t0).toBeLessThan(2000)
    l.cancelImport(id)
    await waitJob(l, id, ended)
  })

  test("TestImportsAreCapped", async () => {
    const l = await newTestLibrary()
    const src = slowSource()
    const ids: Array<string> = []
    for (let i = 0; i < MAX_ACTIVE_IMPORTS; i++) ids.push(await start(l, src, "cap" + String.fromCharCode(97 + i)))
    expect(await failure(l.startImport(await planFor(l, src, "capz"), ""))).toBeInstanceOf(ImportsBusyError)
    expect(await failure(l.startImport(await planFor(l, src, "capa"), ""))).toBeInstanceOf(ImportRunningError)
    for (const id of ids) {
      l.cancelImport(id)
      await waitJob(l, id, ended)
    }
    const id = await start(l, src, "capz")
    l.cancelImport(id)
    await waitJob(l, id, ended)
  })

  // An import that keeps moving but never finishes ends at the deadline, and can resume.
  test("TestImportsHaveADeadline", async () => {
    const l = await newTestLibrary()
    l.jobs.hooks = { deadlineMs: 300 }
    const id = await start(l, slowSource(), "d1")
    const j = await waitJob(l, id, ended)
    expect(j.errorCode).toBe(CODE_TIMED_OUT)
    expect(stagedFiles(l)).toBe(1)
  })

  // A shutdown ends imports and keeps what they downloaded, to resume after a restart.
  test("TestStopImportsKeepsThePartial", async () => {
    const l = await newTestLibrary()
    const id = await start(l, slowSource(), "s1")
    await waitJob(l, id, downloading)
    await run(l.stopImports(5000))
    const j = l.job(id)
    expect(j?.state).toBe("failed")
    expect(j?.errorCode).not.toBe(CODE_CANCELLED)
    expect(stagedFiles(l)).toBe(1)
  })

  // Finished jobs do not pile up.
  test("TestFinishedJobsAreForgotten", async () => {
    const l = await newTestLibrary()
    const base = Date.now()
    for (let i = 0; i < KEPT_FINISHED_IMPORTS + 10; i++) {
      const id = String.fromCharCode(97 + i)
      l.jobs.remember({
        id,
        state: "done",
        progress: progress({ phase: "" }),
        error: "",
        detail: "",
        errorCode: "",
        model: undefined,
        selection: undefined,
        started: base + i * 1000,
        plan: plan()
      })
      l.jobs.trim()
    }
    expect(l.jobs.ids().length).toBe(KEPT_FINISHED_IMPORTS)
    expect(l.job("a")).toBeUndefined()
  })
})

describe("publishing", () => {
  // Two downloads and a configuration change don't get in each other's way, and each ends up whole.
  // Publishing waits for the root while something else holds it.
  test("TestTwoDownloadsAndAConfigureInterleave", async () => {
    const l = await newTestLibrary()
    const gate = new Gate()
    const src = gatedSource(gate)
    const a = await start(l, src, "first")
    const b = await start(l, src, "second")
    await waitJob(l, a, downloading)
    await waitJob(l, b, downloading)
    // Mid-download, a change takes the root at once.
    const t0 = Date.now()
    const states = await run(
      withOperation(
        l.root.dir,
        "update runtime configuration",
        Effect.promise(async () => {
          const took = Date.now() - t0
          // With the root held, let both finish. They must wait, not fail.
          gate.open()
          await sleep(300)
          return { took, states: [l.job(a)?.state, l.job(b)?.state] }
        })
      )
    )
    expect(states.took).toBeLessThan(2000)
    expect(states.states).toEqual(["running", "running"])
    for (const [id, job] of [
      ["first", a],
      ["second", b]
    ] as const) {
      const j = await waitJob(l, job, ended)
      expect([j.state, j.error, j.model?.id]).toEqual(["done", "", id])
      expect([await listed(l, id), importedFiles(l, id)]).toEqual([true, 1])
    }
    expect(stagedFiles(l)).toBe(0)
  })

  // A finished download isn't thrown away because the root is busy. A person can still stop it while it waits.
  test("TestPublishWaitsForABusyRoot: it waits", async () => {
    const l = await newTestLibrary()
    let tries = 0
    l.jobs.hooks = {
      retryEveryMs: 5,
      withLease: (dir, op, fn) => (++tries <= 3 ? Effect.fail(busy()) : withOperation(dir, op, fn))
    }
    const gate = new Gate()
    gate.open()
    const id = await start(l, gatedSource(gate), "patient")
    const j = await waitJob(l, id, ended)
    expect([j.state, j.error]).toEqual(["done", ""])
    expect(tries).toBeGreaterThanOrEqual(4)
  })

  test("TestPublishWaitsForABusyRoot: a cancel still works", async () => {
    const l = await newTestLibrary()
    let held = false
    l.jobs.hooks = {
      retryEveryMs: 5,
      withLease: () => {
        held = true
        return Effect.fail(busy())
      }
    }
    const gate = new Gate()
    gate.open()
    const id = await start(l, gatedSource(gate), "stopped")
    const deadline = Date.now() + 5000
    while (!held && Date.now() < deadline) await sleep(5)
    l.cancelImport(id)
    const j = await waitJob(l, id, ended)
    expect([j.state, j.errorCode, j.error]).toEqual(["cancelled", CODE_CANCELLED, ""])
    expect([await listed(l, "stopped"), stagedFiles(l)]).toEqual([false, 0])
  })

  test("TestPublishWaitsForABusyRoot: any other failure is not retried", async () => {
    const l = await newTestLibrary()
    let tries = 0
    l.jobs.hooks = {
      retryEveryMs: 5,
      withLease: () => {
        tries++
        return Effect.fail(new LeaseError({ message: "the disk is on fire" }))
      }
    }
    const gate = new Gate()
    gate.open()
    const id = await start(l, gatedSource(gate), "broken")
    const j = await waitJob(l, id, ended)
    expect(j.state).toBe("failed")
    expect(j.error).toContain("on fire")
    expect(tries).toBe(1)
  })

  // A defect is the job's failure as it is, not a shutdown's "context canceled".
  test("a defect fails the job with what went wrong", async () => {
    const l = await newTestLibrary()
    l.jobs.hooks = { withLease: () => Effect.die(new Error("the disk is on fire")) }
    const gate = new Gate()
    gate.open()
    const id = await start(l, gatedSource(gate), "defect")
    const j = await waitJob(l, id, ended)
    expect([j.state, j.error]).toEqual(["failed", "the disk is on fire"])
  })

  // The move and the record happen under one hold of the root, and a cancel that comes after the move
  // doesn't stop the record: that would leave the files with nothing listing them.
  test("TestPublishIsOneStepUnderTheRoot", async () => {
    const l = await newTestLibrary()
    let inside = false
    let steps = 0
    const outside: Array<string> = []
    let job = ""
    l.jobs.hooks = {
      withLease: (dir, op, fn) =>
        withOperation(
          dir,
          op,
          Effect.acquireUseRelease(
            Effect.sync(() => {
              inside = true
            }),
            () => fn,
            () =>
              Effect.sync(() => {
                inside = false
              })
          )
        ),
      publish: (step) => {
        if (!inside) outside.push(step)
        steps++
        if (step === "after-publish" && job !== "") l.cancelImport(job)
      }
    }
    const gate = new Gate()
    job = await start(l, gatedSource(gate), "both")
    gate.open()
    const j = await waitJob(l, job, ended)
    expect(outside).toEqual([])
    expect(steps).toBe(3)
    expect([j.state, await listed(l, "both"), importedFiles(l, "both")]).toEqual(["done", true, 1])
  })

  // Files can appear after the import started, from another process's crash: publishing clears them
  // too, under the lease that makes checking them safe.
  test("TestPublishClearsWhatAppearedDuringTheDownload", async () => {
    const l = await newTestLibrary()
    const gate = new Gate()
    const id = await start(l, gatedSource(gate), "late")
    await waitJob(l, id, downloading)
    const dest = importedDir(l.root.dir, "late")
    fs.mkdirSync(dest, { recursive: true })
    fs.writeFileSync(join(dest, "left-behind"), "x")
    gate.open()
    const j = await waitJob(l, id, ended)
    expect([j.state, j.error]).toEqual(["done", ""])
    expect(fs.existsSync(join(dest, "left-behind"))).toBe(false)
  })

  // Clearing what a crash left only ever touches files nothing records.
  test("TestReclaimLeavesRecordedModelsAlone", async () => {
    const l = await newTestLibrary()
    const dest = importedDir(l.root.dir, "kept")
    fs.mkdirSync(dest, { recursive: true })
    fs.writeFileSync(join(dest, "m.gguf"), "x")
    await run(l.store.saveImportedModel("kept", `{"id":"kept"}`))
    await run(l.jobs.reclaim("kept"))
    expect(importedFiles(l, "kept")).toBe(1)
    // If the record can't be read, nothing is removed: not knowing isn't the same as no.
    const orphan = importedDir(l.root.dir, "orphan")
    fs.mkdirSync(orphan, { recursive: true })
    const broken = await run(openStore(join(tempDir(), "other.db")))
    await run(broken.close)
    const good = l.store
    l.store = broken
    const err = await failure(l.jobs.reclaim("orphan"))
    l.store = good
    expect(err).toBeDefined()
    expect(fs.existsSync(orphan)).toBe(true)
    // Otherwise they go.
    await run(l.jobs.reclaim("orphan"))
    expect(fs.existsSync(orphan)).toBe(false)
    // No directory is nothing to do.
    await run(l.jobs.reclaim("absent"))
  })

  // The limits come from this root's settings, and the defaults hold without them.
  test("TestImportLimitsFromSettings", async () => {
    const l = await newTestLibrary()
    let p = plan()
    expect([await run(l.importLimits(p)), p.maxUnknownBytes]).toEqual([IMPORT_DEADLINE_MS, 0])
    await run(l.store.setSetting(IMPORT_DEADLINE_KEY, "12"))
    await run(l.store.setSetting(IMPORT_MAX_UNKNOWN_KEY, "512"))
    expect([await run(l.importLimits(p)), p.maxUnknownBytes]).toEqual([12 * 3_600_000, 512 * 2 ** 30])
    // Something unreadable leaves the defaults in place, never no limit.
    for (const bad of ["0", "-1", "lots", ""]) {
      await run(l.store.setSetting(IMPORT_DEADLINE_KEY, bad))
      await run(l.store.setSetting(IMPORT_MAX_UNKNOWN_KEY, bad))
      p = plan()
      expect([await run(l.importLimits(p)), p.maxUnknownBytes], bad).toEqual([IMPORT_DEADLINE_MS, 0])
    }
  })

  // A running import keeps to what the root sets.
  test("TestStartedImportUsesTheRootsLimits", async () => {
    const l = await newTestLibrary()
    l.jobs.hooks = { deadlineMs: 50 } // the root's hour must win over this
    await run(l.store.setSetting(IMPORT_DEADLINE_KEY, "1"))
    await run(l.store.setSetting(IMPORT_MAX_UNKNOWN_KEY, "7"))
    const id = await start(l, slowSource(), "limited")
    // Past the default deadline, it is still running: an hour was set.
    await sleep(300)
    const j = l.job(id)
    expect(j?.state).toBe("running")
    expect(j?.plan.maxUnknownBytes).toBe(7 * 2 ** 30)
    l.cancelImport(id)
    await waitJob(l, id, ended)
  })

  // Clearing what a crash left takes the root first: without it, this could remove files another
  // process has moved into place and is about to record.
  test("TestPrepareTakesTheRootBeforeClearing", async () => {
    const l = await newTestLibrary()
    const dest = importedDir(l.root.dir, "left")
    fs.mkdirSync(dest, { recursive: true })
    let inside = 0
    const early: Array<string> = []
    l.jobs.hooks = {
      withLease: (dir, op, fn) => {
        inside++
        if (!fs.existsSync(dest)) early.push("cleared before taking the root")
        return withOperation(dir, op, fn)
      }
    }
    await run(l.prepareImport(plan({ id: "left" })))
    expect([inside, early, fs.existsSync(dest)]).toEqual([1, [], false])
    // With nothing to clear, it doesn't take the root at all.
    await run(l.prepareImport(plan({ id: "nothing" })))
    expect(inside).toBe(1)
  })

  // reclaim returns os.RemoveAll's error: a typed failure that says what went wrong, not a defect.
  test("a leftover that cannot be removed is a typed failure", async () => {
    if (process.getuid?.() === 0) return
    const l = await newTestLibrary()
    const dest = importedDir(l.root.dir, "stuck")
    const locked = join(dest, "locked")
    fs.mkdirSync(locked, { recursive: true })
    fs.writeFileSync(join(locked, "weights.gguf"), "x")
    fs.chmodSync(locked, 0o500)
    try {
      const r = await run(Effect.result(l.prepareImport(plan({ id: "stuck" }))))
      expect(r._tag).toBe("Failure")
      if (r._tag === "Failure") {
        expect(r.failure).toBeInstanceOf(FileSystemError)
        expect(r.failure.message).toContain("stuck")
      }
    } finally {
      fs.chmodSync(locked, 0o700)
    }
  })
})

// A process killed at any step of publishing leaves a model that is listed and whole, or one that is
// not listed at all and can be imported again. Never half of one.
describe("TestKilledWhilePublishing", () => {
  const helper = join(import.meta.dir, "fixtures", "publishKill.ts")
  for (const tc of [
    { stage: "before-publish", listedAfter: false, filesAfter: 0, retryCompletes: true },
    { stage: "after-publish", listedAfter: false, filesAfter: 1, retryCompletes: true }, // moved, not recorded
    { stage: "after-record", listedAfter: true, filesAfter: 1, retryCompletes: false } // done
  ]) {
    test(tc.stage, async () => {
      const gate = new Gate()
      gate.open()
      const src = gatedSource(gate)
      const l = await newTestLibrary()
      const proc = Bun.spawn([process.execPath, helper], {
        env: {
          ...process.env,
          LB_PUBLISH_KILL_AT: tc.stage,
          LB_PUBLISH_ROOT: l.root.dir,
          LB_PUBLISH_SOURCE: src,
          XDG_RUNTIME_DIR: dirname(l.root.dir)
        },
        stdout: "pipe",
        stderr: "pipe"
      })
      await proc.exited
      expect(proc.signalCode, await new Response(proc.stderr).text()).toBe("SIGKILL")
      expect(await listed(l, "killed")).toBe(tc.listedAfter)
      expect(importedFiles(l, "killed")).toBe(tc.filesAfter)
      // Whatever the kill left, what is listed is whole.
      if (await listed(l, "killed")) expect(importedFiles(l, "killed")).toBeGreaterThan(0)
      // The killed process's lease doesn't stand in the way of what comes next.
      const id = await start(l, src, "killed")
      const j = await waitJob(l, id, ended)
      if (tc.retryCompletes) {
        expect([j.state, j.error]).toEqual(["done", ""])
        expect([await listed(l, "killed"), importedFiles(l, "killed")]).toEqual([true, 1])
      } else {
        expect(j.state).toBe("failed")
        expect(j.error).toContain("already imported")
      }
      if (await listed(l, "killed")) expect(fs.existsSync(importedDir(l.root.dir, "killed"))).toBe(true)
    })
  }
})
