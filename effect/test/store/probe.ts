// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The second process the store tests need (Go re-runs its test binary for these). A lock in this
 * process can only be seen from another: within a process SQLite answers from its own records.
 *
 *   bun probe.ts <action> <path>
 *
 * exclusive            what a restore asks for: RESULT granted, or RESULT refused: …
 * open and close       Store.open and close: RESULT close: <nil>
 * read only and close  Store.openReadOnly and close
 * read the setting     Store.open and read the setting "after"
 * older                an older LocalBase's write, with no owner record, then wait to be killed
 * hold-root            hold a root as a gateway (HOLD_KIND=gateway) or a lease, until stdin closes
 * read-copy            Store.openReadOnly, print HOLDING <stage>, wait on stdin
 */
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import * as lease from "../../src/lease/lease.ts"
import * as Root from "../../src/root/root.ts"
import { lock } from "../../src/root/lock.ts"
import * as Store from "../../src/store/store.ts"

const [action = "", path = ""] = process.argv.slice(2)

const show = (e: unknown) => (e instanceof Error ? e.message : String(e))

const result = (text: string) => console.log("RESULT " + text)

const waitForStdin = async () => {
  for await (const _ of Bun.stdin.stream()) {
    // until the parent closes it
  }
}

const main = async () => {
  switch (action) {
    case "open and close":
    case "read only and close": {
      const r = await Effect.runPromise(
        Effect.result(action === "open and close" ? Store.open(path) : Store.openReadOnly(path))
      )
      if (r._tag === "Failure") return result("open: " + show(r.failure))
      const c = await Effect.runPromise(Effect.result(r.success.close))
      return result("close: " + (c._tag === "Success" ? "<nil>" : show(c.failure)))
    }
    case "read the setting": {
      const r = await Effect.runPromise(Effect.result(Store.open(path)))
      if (r._tag === "Failure") return result("open: " + show(r.failure))
      const v = await Effect.runPromise(Effect.result(r.success.setting("after")))
      await Effect.runPromise(Effect.ignore(r.success.close))
      if (v._tag === "Failure") return result("setting: " + show(v.failure))
      return result(`setting: ${v.success ?? ""} ${v.success !== undefined} <nil>`)
    }
    case "older": {
      try {
        const db = new Database(path)
        db.run("PRAGMA busy_timeout = 5000")
        db.run(`INSERT INTO go_settings (key, value, updated_at) VALUES ('older', 'kept', '2026-11-05T00:00:00.000Z')`)
      } catch (e) {
        console.log("FAILED", show(e))
        return
      }
      console.log("WROTE")
      await waitForStdin() // killed while it waits
      return
    }
    case "hold-root": {
      const r = await Effect.runPromise(
        Effect.gen(function* () {
          const root = yield* Root.open(path)
          if (process.env["HOLD_KIND"] === "gateway") return yield* lock(root, "127.0.0.1", 1)
          const l = yield* lease.acquireOperation(root.dir, "restore")
          return l.release
        }).pipe(Effect.result)
      )
      if (r._tag === "Failure") {
        console.log("FAILED", show(r.failure))
        return
      }
      console.log("HOLDING")
      await waitForStdin()
      await Effect.runPromise(r.success)
      return
    }
    case "read-copy": {
      const r = await Effect.runPromise(Effect.result(Store.openReadOnly(path)))
      if (r._tag === "Failure") {
        console.log("FAILED", show(r.failure))
        return
      }
      console.log("HOLDING " + r.success.stage)
      await waitForStdin()
      return
    }
    default: {
      try {
        const db = new Database(path)
        db.run("PRAGMA busy_timeout = 0")
        db.run("PRAGMA locking_mode=EXCLUSIVE")
        try {
          db.run("BEGIN EXCLUSIVE")
        } catch (e) {
          return result("refused: " + show(e))
        }
        return result("granted")
      } catch (e) {
        return result("open: " + show(e))
      }
    }
  }
}

await main()
process.exit(0)
