// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/testutil/busyread for the command tests: a read-only store reading in place beside an
 * attached store, and another process holding the WAL index's locks so that reader turns busy.
 *
 * The other process is Go's own helper (busyread.RecoveringHelper), run from internal/diagnostics's
 * test binary as Go's tests run it: it takes fcntl byte-range locks on the -shm, which Bun has no call
 * for (and a variadic fcntl can't be reached through bun:ffi on arm64).
 */
import { afterEach } from "bun:test"
import { Effect } from "effect"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import * as root from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import { REPO } from "../fixture.ts"
import { run } from "./harness.ts"

const HELPER = join(REPO, ".scratch/bin/busyread.test")

/** Builds internal/diagnostics's test binary, which carries TestRecoveringHelper, if it is missing. */
const ensureHelper = () => {
  if (existsSync(HELPER)) return HELPER
  mkdirSync(join(REPO, ".scratch/bin"), { recursive: true })
  const r = Bun.spawnSync(["go", "test", "-c", "-o", HELPER, "./internal/diagnostics"], { cwd: REPO })
  if (r.exitCode !== 0) throw new Error(`go test -c internal/diagnostics failed: ${r.stderr.toString()}`)
  return HELPER
}

/** What each test opened or started, undone after it. */
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/**
 * RecoveringElsewhere: starts the helper on path and returns once it holds the locks. release ends it;
 * the next read rebuilds the index from the -wal.
 */
export const recoveringElsewhere = async (path: string): Promise<() => Promise<void>> => {
  const proc = Bun.spawn([ensureHelper(), "-test.run=^TestRecoveringHelper$", "-test.count=1"], {
    env: { ...process.env, LOCALBASE_TEST_RECOVERING: path },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe"
  })
  let released = false
  const release = async () => {
    if (released) return
    released = true
    try {
      await proc.stdin.end()
    } catch {
      // already gone
    }
    await proc.exited
  }
  cleanups.push(release)
  const reader = proc.stdout.getReader()
  let text = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`the helper process ended without taking the locks: ${text}`)
    text += new TextDecoder().decode(value)
    const lines = text.split("\n")
    if (lines.includes("RECOVERING")) {
      reader.releaseLock()
      return release
    }
    const failed = lines.find((l) => l.startsWith("FAILED"))
    if (failed !== undefined) throw new Error(failed)
  }
}

/** AttachedRoot: a root with a writable store attached, so its -shm exists and a reader reads in place. */
export const attachedRoot = async (dir: string): Promise<string> => {
  const r = await run(root.init(dir))
  const attached = await run(Store.open(r.db))
  cleanups.push(() => run(Effect.ignore(attached.close)))
  return r.dir
}

/** Read: a database read in place, beside an attached store; hold makes its next reads busy. */
export const read = async (parent: string): Promise<{ dir: string; st: Store.Store; hold: () => Promise<unknown> }> => {
  const dir = await attachedRoot(parent)
  const path = join(dir, "local-base.db")
  const st = await run(Store.openReadOnly(path))
  cleanups.push(() => run(Effect.ignore(st.close)))
  // This helper tests how the CLI describes a lock, not the production retry interval.
  // The holder cannot release until the read returns. Fail immediately on this reader only.
  await run(st.sql`PRAGMA busy_timeout = 0`)
  return { dir, st, hold: () => recoveringElsewhere(path) }
}
