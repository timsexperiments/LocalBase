// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What tests leave behind, removed for them: this file is preloaded by bunfig.toml. */
import { afterAll, afterEach, beforeEach } from "bun:test"
import { Config, Effect } from "effect"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Effect's default configuration is a copy of the environment from its first use, which must not be
// in the middle of a test that changes the environment.
Effect.runSync(Effect.exit(Config.String("PATH")))

/** Many directories are removed at once, on a computer that may be busy. */
const REMOVAL_LIMIT_MS = 60_000

const perRun: Array<string> = []
const perTest: Array<string> = []
const undos: Array<() => unknown> = []
let testRuns = false

/** A new canonical directory under the system's temporary one, removed with the test, or the run, it was made in. */
export const tempDir = (prefix = "lb-test-"): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  ;(testRuns ? perTest : perRun).push(dir)
  return dir
}

export const removeDir = (dir: string) => rmSync(dir, { recursive: true, force: true })

/** Undoes something when the current test ends, the last added first. */
export const afterTest = (undo: () => unknown) => void undos.push(undo)

beforeEach(() => {
  testRuns = true
})

afterEach(async () => {
  testRuns = false
  for (const undo of undos.splice(0).reverse()) await undo()
  for (const dir of perTest.splice(0)) removeDir(dir)
}, REMOVAL_LIMIT_MS)

afterAll(() => {
  for (const dir of perRun.splice(0)) removeDir(dir)
}, REMOVAL_LIMIT_MS)
