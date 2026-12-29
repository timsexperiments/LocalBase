// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The second process the backup tests need. SQLite shares its locks within a process, and POSIX ones belong to
 * the process, so only another process shows what a restore meets.
 *
 * bun process.ts <action> <args…>
 *
 * crash-writer <db> <unfinished> <statements>  commit statements (split on x1f), maybe start a large write, and be killed
 * idle-store <db> <commands> <replies>         Store.open and read, then write as told, over two FIFOs,
 * until the commands end
 * try-lock <db>                                ask for the lock a restore takes, without waiting
 * kill-commit <file> <root> <step>             stage a restore and be killed at a step of its commit
 * encrypted-backup <root> <file> <password>    say it starts, and write an encrypted backup
 * open-root <dir>                              root.open, as every command does first
 * late-writer <db> <go> <trying>               open and read, then on <go> say <trying> and write
 * busy-writer <db>                            Store.open and write as fast as it can, until killed
 */
import { Database } from "bun:sqlite"
import { Effect, Redacted } from "effect"
import * as fs from "node:fs"
import { create, stage } from "../../src/backup/backup.ts"
import { open as openRoot } from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import { readLine } from "./lines.ts"

const [action = "", ...args] = process.argv.slice(2)

const show = (e: unknown) => (e instanceof Error ? e.message : String(e))

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(e))

const killed = (): never => {
  process.kill(process.pid, "SIGKILL")
  // The signal is on its way; nothing after this runs.
  for (;;) Bun.sleepSync(1000)
}

const main = async () => {
  switch (action) {
    case "crash-writer": {
      const [path = "", unfinished = "", statements = ""] = args
      const r = await run(
        Effect.gen(function* () {
          const st = yield* Store.open(path)
          for (const s of ["PRAGMA wal_autocheckpoint=0", "PRAGMA cache_size=8"]) yield* st.sql.unsafe(s).raw
          for (const s of statements.split("\x1f")) if (s !== "") yield* st.sql.unsafe(s).raw
          if (unfinished !== "") {
            yield* st.sql.unsafe("BEGIN").raw
            // Larger than the page cache, so these pages are written to the -wal before any commit.
            yield* st.sql.unsafe("CREATE TABLE crash_mid_write (x)").raw
            for (let i = 0; i < 64; i++)
              yield* st.sql.unsafe("INSERT INTO crash_mid_write VALUES (randomblob(65536))").raw
          }
        })
      )
      if (r._tag === "Failure") {
        console.log("FAILED", show(r.failure))
        return
      }
      return killed()
    }
    case "idle-store": {
      const [path = "", commands = "", replies = ""] = args
      // The same order as the parent opens them, so that neither waits on the other.
      const input = fs.openSync(commands, "r")
      const output = fs.openSync(replies, "w")
      const say = (line: string) => fs.writeSync(output, line + "\n")
      const opened = await run(
        Effect.gen(function* () {
          const st = yield* Store.open(path)
          yield* st.sql.unsafe("SELECT COUNT(*) FROM api_keys").values
          return st
        })
      )
      if (opened._tag === "Failure") return say("failed: " + show(opened.failure))
      const st = opened.success
      say("ready")
      for (let line = readLine(input); line !== undefined; line = readLine(input)) {
        const space = line.indexOf(" ")
        const kind = space < 0 ? line : line.slice(0, space)
        const value = space < 0 ? "" : line.slice(space + 1)
        const wrote = await run(
          kind === "key"
            ? st.sql.unsafe("UPDATE api_keys SET name = ?", [value]).raw
            : Effect.andThen(
                st.sql.unsafe("CREATE TABLE IF NOT EXISTS written (value TEXT)").raw,
                st.sql.unsafe("INSERT INTO written VALUES (?)", [value]).raw
              )
        )
        say("wrote: " + (wrote._tag === "Success" ? "ok" : show(wrote.failure)))
      }
      await run(st.close)
      fs.closeSync(output)
      return
    }
    case "try-lock": {
      const [path = ""] = args
      try {
        const db = new Database(path, { readwrite: true, create: false })
        db.run("PRAGMA busy_timeout = 0")
        db.query("PRAGMA locking_mode=EXCLUSIVE").values()
        db.run("BEGIN EXCLUSIVE")
        console.log("result: ok")
      } catch (e) {
        console.log("result: " + show(e))
      }
      return
    }
    case "kill-commit": {
      const [file = "", root = "", step = ""] = args
      const r = await run(
        Effect.gen(function* () {
          const s = yield* stage(file, root, true)
          s.opts = { step: (at) => (at === step ? killed() : undefined) }
          return yield* s.commit()
        })
      )
      console.log("NOT KILLED", r._tag === "Failure" ? show(r.failure) : "")
      return
    }
    case "encrypted-backup": {
      const [dir = "", output = "", password = ""] = args
      const cost = { N: 1 << 10, r: 8, p: 1 }
      const r = await run(
        Effect.gen(function* () {
          const root = yield* openRoot(dir)
          console.log("starting")
          return yield* create({ root, output, password: Redacted.make(password), cost })
        })
      )
      console.log(r._tag === "Failure" ? "FAILED " + show(r.failure) : "WROTE")
      return
    }
    case "open-root": {
      const [dir = ""] = args
      const r = await run(openRoot(dir))
      console.log(r._tag === "Failure" ? "REFUSED " + show(r.failure) : "OPENED")
      return
    }
    case "busy-writer": {
      const [path = ""] = args
      const opened = await run(Store.open(path))
      if (opened._tag === "Failure") {
        console.log("FAILED", show(opened.failure))
        return
      }
      console.log("writing")
      // Until it is killed: every write, as fast as it goes, and a failure is only a lost race.
      for (let i = 0; ; i++) {
        await run(
          opened.success.sql.unsafe(
            `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('test.counter', ?, 'x')`,
            [String(i)]
          ).raw
        )
      }
    }
    case "late-writer": {
      const [path = "", go = "", trying = ""] = args
      const db = new Database(path)
      db.run("PRAGMA busy_timeout = 5000")
      db.query("SELECT COUNT(*) FROM api_keys").values()
      console.log("ready")
      while (!fs.existsSync(go)) Bun.sleepSync(2)
      fs.writeFileSync(trying, "")
      try {
        db.run("UPDATE api_keys SET name = 'written during the move'")
        console.log("wrote: ok")
      } catch (e) {
        console.log("wrote: " + show(e))
      }
      db.close()
      return
    }
  }
  console.log("FAILED no such action", action)
}

await main()
