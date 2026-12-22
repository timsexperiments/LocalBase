// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What tests leave behind, removed for them: this file is preloaded by bunfig.toml. */
import { afterAll, afterEach } from "bun:test"
import { Config, Effect } from "effect"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Effect's default configuration is a copy of the environment from its first use, which must not be
// in the middle of a test that changes the environment.
Effect.runSync(Effect.exit(Config.String("PATH")))

const made: Array<string> = []
const undos: Array<() => unknown> = []

/** A new canonical directory under the system's temporary one, removed when the test run ends. */
export const tempDir = (prefix = "lb-test-"): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  made.push(dir)
  return dir
}

export const removeDir = (dir: string) => rmSync(dir, { recursive: true, force: true })

/** Undoes something when the current test ends, the last added first. */
export const afterTest = (undo: () => unknown) => void undos.push(undo)

afterEach(async () => {
  for (const undo of undos.splice(0).reverse()) await undo()
})

afterAll(() => {
  for (const dir of made.splice(0)) removeDir(dir)
})
