// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: forget_peaks_test.go, video_refusal_test.go, read_copies_test.go
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { VIDEO_MODEL_REFUSAL, videoRunsAnywhere } from "../../src/catalog/spec.ts"
import { scopedStore } from "../../src/cmd/env.ts"
import { videoCatalogLine } from "../../src/cmd/models.ts"
import { ineligible } from "../../src/conf/conf.ts"
import { canonical } from "../../src/root/canonical.ts"
import { shellQuote } from "../../src/root/secure.ts"
import * as Store from "../../src/store/store.ts"
import { STAGE_LOCK_NAME, STAGE_PREFIX, stageParent, stageTag, tryLock } from "../../src/store/walFiles.ts"
import { configuredRoot, runApp, sandbox, run } from "./harness.ts"

const box = sandbox()

const withStore = <A, E>(db: string, f: (st: Store.Store) => Effect.Effect<A, E>) =>
  run(Effect.scoped(Effect.flatMap(scopedStore(Store.open(db)), f)))

describe("forget_peaks_test.go", () => {
  // The way out of a peak that over-refuses: it goes, for every backend and file of that model, and
  // no other model's.
  test("TestForgetPeaksClearsOneModel", async () => {
    const dir = await configuredRoot(box.path())
    const db = join(dir, "local-base.db")
    const record = (modelId: string, artifactSha256: string, launchShape: string) =>
      withStore(db, (st) =>
        st.recordObservedPeak({ modelId, artifactSha256, launchShape, peakBytes: 2 ** 30, method: "footprint" })
      )
    await record("a-model", "sha1", "default")
    await record("a-model", "sha1", "backend=x")
    await record("a-model", "sha2", "backend=y")
    await record("other", "sha1", "default")
    let r = await runApp(["--root", dir, "models", "forget-peaks", "a-model"])
    expect(r.code).toBe(0)
    expect(r.out).toContain("Forgot 3 memory peaks for a-model")
    for (const sha of ["sha1", "sha2"]) {
      expect(await withStore(db, (st) => st.observedPeaks("a-model", sha))).toEqual([])
    }
    expect((await withStore(db, (st) => st.observedPeaks("other", "sha1"))).length).toBe(1)
    r = await runApp(["--root", dir, "models", "forget-peaks", "a-model"])
    expect(r.code).toBe(0)
    expect(r.out).toContain("No memory peaks")
    r = await runApp(["--root", dir, "--json", "models", "forget-peaks", "other"])
    expect(r.code).toBe(0)
    expect(r.out).toContain(`"forgotten":1`)
  })
})

describe("video_refusal_test.go", () => {
  // The catalog's note and the eligibility check follow each model's targets.
  test("TestVideoCatalogLineAndIneligibleFollowTheTargets", () => {
    for (const s of builtInCatalog().all()) {
      if (s.videoRuntime === undefined) continue
      if (videoRunsAnywhere(s)) {
        expect({ id: s.modelId, note: videoCatalogLine(s) }).toEqual({ id: s.modelId, note: "" })
        continue
      }
      expect(videoCatalogLine(s)).toBe(VIDEO_MODEL_REFUSAL)
      expect(ineligible(s, true)).toBe(VIDEO_MODEL_REFUSAL)
    }
  })
})

describe("read_copies_test.go", () => {
  /** The lock files held open, as a live reader holds its copy's; closed after each test. */
  const held: Array<number> = []
  afterEach(() => {
    for (const fd of held.splice(0)) closeSync(fd)
  })

  /**
   * readCopyFixture: a copy in the cache folder. held keeps a lock on it, as a live reader does (flock is
   * per open file, so the command's own attempt on the same file fails in this process too). The pid is a
   * live one, so only the lock says whether its reader has gone.
   */
  const readCopy = async (rootDir: string, name: string, hold: boolean) => {
    const tag = await run(Effect.flatMap(canonical(rootDir), stageTag))
    const stage = join(await run(stageParent), `${STAGE_PREFIX}${process.ppid}-${tag}-${name}`)
    mkdirSync(stage, { recursive: true, mode: 0o700 })
    writeFileSync(join(stage, "local-base.db"), "0123456789", { mode: 0o600 })
    writeFileSync(join(stage, STAGE_LOCK_NAME), "", { mode: 0o600 })
    if (hold) {
      const fd = openSync(join(stage, STAGE_LOCK_NAME), "w")
      held.push(fd)
      if (!tryLock(fd)) throw new Error("could not lock " + stage)
    }
    return stage
  }
  const leftCopy = (rootDir: string, name: string) => readCopy(rootDir, name, false)

  test("TestDoctorNamesALeftReadCopyAndLeavesIt", async () => {
    const r = await configuredRoot(box.path())
    const left = await leftCopy(r, "left")
    const live = await readCopy(r, "held", true)
    const text = await runApp(["--root", r, "doctor"])
    expect(text.code).toBe(0)
    expect(text.out).not.toContain(live)
    const shown = shellQuote(left)
    expect(text.out).toContain(
      `An interrupted read left a private copy of this root's database at ${shown} (10 bytes). It may hold secrets. To delete it: rm -rf ${shown}`
    )
    expect(text.out).not.toContain("0123456789")
    expect(existsSync(left)).toBe(true)
    const js = await runApp(["--root", r, "--json", "doctor"])
    const env = JSON.parse(js.stdout.split("\n")[0] ?? "")
    expect(env.data.leftoverReadCopies).toEqual([{ path: left, bytes: 10 }])
  })

  test("TestUninstallRemovesThisRootsLeftReadCopiesOnly", async () => {
    const r = await configuredRoot(box.path())
    const one = await leftCopy(r, "one")
    const two = await leftCopy(r, "two")
    const live = await readCopy(r, "held", true)
    const elsewhere = await configuredRoot(box.path("another"))
    const other = await leftCopy(elsewhere, "other")
    const out = await runApp(["--root", r, "uninstall", "--yes"])
    expect(out.code).toBe(0)
    for (const gone of [one, two]) expect(existsSync(gone)).toBe(false)
    for (const stays of [live, other]) expect(existsSync(stays)).toBe(true)
    expect(out.out).toContain("Removed 2 private copies of this root's database left by interrupted reads.")
    expect(out.out).toContain(
      `A LocalBase command still reading this root has a private copy at ${shellQuote(live)}. It's left on purpose: that command removes it when it ends.`
    )
    expect(out.out).not.toContain(other)
  })

  test("TestUninstallSaysOneCopyInTheSingular", async () => {
    const r = await configuredRoot(box.path())
    await leftCopy(r, "one")
    const out = await runApp(["--root", r, "--json", "uninstall", "--yes"])
    expect(out.code).toBe(0)
    expect(out.out).toContain("Removed 1 private copy of this root's database left by an interrupted read.")
    expect(out.out).toContain(`"readCopiesRemoved":1`)
  })
})
