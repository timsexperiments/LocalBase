// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Temporary directories, all removed when the test run ends (this file is preloaded by bunfig.toml). */
import { afterAll } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const made: Array<string> = []

/** A new canonical directory under the system's temporary one. */
export const tempDir = (prefix = "lb-test-"): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  made.push(dir)
  return dir
}

export const removeDir = (dir: string) => rmSync(dir, { recursive: true, force: true })

afterAll(() => {
  for (const dir of made.splice(0)) removeDir(dir)
})
