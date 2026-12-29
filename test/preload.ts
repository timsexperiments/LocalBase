// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What runs around every test, preloaded by bunfig.toml. */
import { afterAll, afterEach, beforeEach } from "bun:test"
import { Config, Effect } from "effect"
import { join } from "node:path"
import { endRun, endTest, startTest, tempDir } from "./tempDirs.ts"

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
