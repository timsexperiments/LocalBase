// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What runs around every test, preloaded by bunfig.toml. */
import { afterAll, afterEach, beforeEach } from "bun:test"
import { Config, Effect } from "effect"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { endRun, endTest, startTest, tempDir } from "./tempDirs.ts"

// Homes and keys are redirected in tests. This fails the run if one still reached this user's own keys.
const OWN_KEYS = {
  darwin: "Library/Application Support/LocalBase/keys",
  win32: "AppData/Local/LocalBase/keys"
}
const ownKeys = join(homedir(), OWN_KEYS[process.platform as keyof typeof OWN_KEYS] ?? ".local/state/local-base/keys")
const listed = () => (existsSync(ownKeys) ? readdirSync(ownKeys).sort().join() : "none")
const before = listed()
afterAll(() => {
  if (listed() !== before) throw new Error(`a test changed this user's own ${ownKeys}`)
})

// The key to stored secrets is kept outside a root, so without this a test would leave one in this user's own folder.
process.env["LOCALBASE_SECRETS_KEY_FILE"] = join(tempDir("lb-key-"), "secrets.key")

// Effect's default configuration is a copy of the environment from its first use, which must not be
// in the middle of a test that changes the environment.
Effect.runSync(Effect.exit(Config.String("PATH")))

/** Many directories are removed at once, on a computer that may be busy. */
const REMOVAL_LIMIT_MS = 60_000

beforeEach(startTest)
afterEach(endTest, REMOVAL_LIMIT_MS)
afterAll(endRun, REMOVAL_LIMIT_MS)
