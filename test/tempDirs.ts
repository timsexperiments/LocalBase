// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What tests leave behind, removed for them by preload.ts. The browser suite uses it outside `bun test`. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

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

/** Whether a test is running, rather than a file being set up. */
export const inTest = () => testRuns

export const startTest = () => {
  testRuns = true
}

export const endTest = async () => {
  testRuns = false
  for (const undo of undos.splice(0).reverse()) await undo()
  for (const dir of perTest.splice(0)) removeDir(dir)
}

export const endRun = () => {
  for (const dir of perRun.splice(0)) removeDir(dir)
}
