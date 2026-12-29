// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What runs around every test, preloaded by bunfig.toml. */
import { afterAll, afterEach, beforeEach } from "bun:test"
import { Config, Effect } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { endRun, endTest, startTest, tempDir } from "./tempDirs.ts"

// Chrome's archive is kept between runs, so its cache stays where it is.
process.env["LOCALBASE_E2E_CACHE"] ??= join(process.env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache"), "localbase-e2e")

// What LocalBase keeps outside a root, above all the keys to stored secrets, goes to a home of the run's own. So no test
// or process it starts can reach this user's keys, whatever else runs on this computer.
const home = tempDir("lb-home-")
Object.assign(process.env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") })
process.env["LOCALBASE_SECRETS_KEY_FILE"] = join(tempDir("lb-key-"), "secrets.key")

// Effect's default configuration is a copy of the environment from its first use, which must not be
// in the middle of a test that changes the environment.
Effect.runSync(Effect.exit(Config.String("PATH")))

/** Many directories are removed at once, on a computer that may be busy. */
const REMOVAL_LIMIT_MS = 60_000

beforeEach(startTest)
afterEach(endTest, REMOVAL_LIMIT_MS)
afterAll(endRun, REMOVAL_LIMIT_MS)
