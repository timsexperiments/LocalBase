// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the report said about the root being replaced, read again once the root's database is held, so
 * that a restore never acts on an answer to a report that no longer holds (internal/backup/commit.go).
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import * as Store from "../store/store.ts"
import { dropWALOnClose } from "../store/sqlite.ts"
import { type Conn, isBusy, isUnfinishedWrite, openConn, retryBusy, rows, text, withReadOnly } from "./db.ts"
import { BackupError, failure, messageOf, Refused, refuse } from "./errors.ts"
import { type Grant, readGrants } from "./grants.ts"
import { atStep, leaveWALStatement, type Options, readBusyMillisFor } from "./options.ts"
import { type ComparedKey, type ComparedUser, readComparedKeys, readComparedUsers, sameKey } from "./restoreCompare.ts"
import { readableDatabase, unfinishedWriteMessage } from "./secrets.ts"
import { type Line, readSignIn } from "./signin.ts"

/**
 * Everything about the root being replaced that a report tells someone. They say yes to that, so a restore
 * reads it twice: before the report, and again after the answer. It is read the same way both times.
 */
export interface LiveFacts {
  readonly keys: ReadonlyMap<string, ComparedKey>
  readonly users: ReadonlyMap<string, ComparedUser>
  readonly grants: ReadonlyArray<Grant>
  readonly signIn: {
    readonly ways: ReadonlyArray<Line>
    readonly everyone: ReadonlyArray<string>
    readonly ifRemoved: ReadonlyArray<string>
    readonly origin: string
    readonly mail: string
    readonly unreadable: string
  }
}

/**
 * What a failed read comes to, as a fact to compare. The report has already said it couldn't read this.
 * Only a failure that may pass, which the caller retries, isn't a fact.
 */
const unreadableFact = (err: unknown): string => (err === undefined ? "" : messageOf(err))

export const readLiveFacts = (sql: SqlClient.SqlClient, rootDir: string) =>
  Effect.gen(function* () {
    const keys = yield* readComparedKeys(sql)
    const users = yield* readComparedUsers(sql)
    const g = yield* Effect.result(readGrants(sql))
    if (g._tag === "Failure" && isBusy(g.failure)) return yield* Effect.fail(g.failure)
    const v = yield* readSignIn(rootDir, sql)
    if (v.policyErr !== undefined && isBusy(v.policyErr)) return yield* Effect.fail(v.policyErr)
    const unreadable = [
      unreadableFact(g._tag === "Failure" ? g.failure : undefined),
      unreadableFact(v.policyErr),
      unreadableFact(v.accessErr),
      unreadableFact(v.mailErr)
    ].join(";")
    const facts: LiveFacts = {
      keys,
      users,
      grants: g._tag === "Success" ? g.success : [],
      signIn: { ways: v.ways, everyone: v.everyone, ifRemoved: v.ifRemoved, origin: v.origin, mail: v.mail, unreadable }
    }
    return facts
  })

const sameMap = <A>(a: ReadonlyMap<string, A>, b: ReadonlyMap<string, A>, eq: (x: A, y: A) => boolean): boolean => {
  if (a.size !== b.size) return false
  for (const [k, x] of a) {
    const y = b.get(k)
    if (y === undefined || !eq(x, y)) return false
  }
  return true
}

const sameJSON = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * changedFrom says in words what differs. A difference of any kind means the report someone answered no
 * longer holds, so this says what kind, and leaves the detail to the report they'll see next.
 */
export const changedFrom = (f: LiveFacts, now: LiveFacts): Array<string> => {
  const changed: Array<string> = []
  if (!sameMap(f.keys, now.keys, sameKey)) changed.push("API keys")
  if (!sameMap(f.users, now.users, (x, y) => x.status === y.status && x.email === y.email)) changed.push("users")
  if (!sameJSON(f.grants, now.grants)) changed.push("roles")
  if (!sameJSON(f.signIn, now.signIn)) changed.push("sign-in settings")
  return changed
}

/**
 * readRootFacts reads the root being replaced, for a report. A database that's only busy says so, and a
 * failure of any other kind comes back as it is, for the caller: such a root has nothing to hold it to.
 */
export const readRootFacts = (dbPath: string, rootDir: string, o: Options) =>
  retryBusy(
    withReadOnly(dbPath, o, ({ sql }) => readLiveFacts(sql, rootDir)),
    o
  )

/** What a restore says when another process has the database open, or is using it. */
export const SOMEONE_ELSE_HOLDS_IT =
  "Something else is using this root's database, so nothing was changed. Stop it or wait, then run this again."

const CANT_READ_NOW =
  "This root's database can't be read now, so what the report said can't be checked. Nothing was changed: %v"

/**
 * holdRoot takes the root's database for this process and compares it with what the report said. A
 * transaction can't span the move, which is a rename of a separate file, so the lock is what does: from the
 * comparison until the database has moved, a command already past root.open can't write. Its write waits,
 * and then fails, because SQLite sees the file has moved, so nothing is lost without anyone being told.
 * Commands that start now are stopped earlier, by the journal. The caller has written that, and calls
 * release once the database has moved.
 *
 * It runs in both journal modes. locking_mode=EXCLUSIVE keeps the file as it is, for a clean root that
 * stops here. journal_mode=DELETE then takes it out of write-ahead logging for the move, and does nothing to
 * a file already out of it: without that, a process that had opened the file but not read it would wait out
 * the lock and then write a -wal beside the restored database.
 *
 * With nothing to compare, as on a new root, or one that couldn't be read for the report, there's nothing
 * to hold, and that file is never opened for writing.
 */
export const holdRoot = (
  live: LiveFacts | undefined,
  dir: string,
  dbPath: string,
  o: Options
): Effect.Effect<() => void, Refused | BackupError> =>
  Effect.gen(function* () {
    const none = () => {}
    yield* atStep(o, "hold")
    if (live === undefined) return none
    // POSIX drops all of a process's locks on a file when any descriptor on it closes. Raw reads of this file
    // share this one from now on, so none of them can cost the lock below.
    const letGo = Store.holdFile(dbPath)
    // A -wal that appeared while it waited and isn't this database's would be replayed by opening it, and
    // closing would then write it in, so this stops before that as every other open does.
    const walRefused = yield* Effect.flip(Store.checkWALBelongs(dbPath)).pipe(Effect.orElseSucceed(() => undefined))
    if (walRefused !== undefined) {
      letGo()
      return yield* refuse("%v", walRefused)
    }
    // What was left mid-write while it waited. A read-write open would undo that here, and the report
    // didn't say so. Write-ahead logging has no such state, and reading this way would leave files.
    if (!Store.inWAL(dbPath)) {
      const r = yield* Effect.result(readableDatabase(dbPath, o))
      if (r._tag === "Failure" && isUnfinishedWrite(r.failure)) {
        letGo()
        return yield* refuse("%s", unfinishedWriteMessage(dir))
      }
    }
    // mode=rw, so that a database deleted while it waited isn't created empty here.
    const opened = yield* Effect.result(
      openConn(dbPath, "mode=rw", false, [
        `PRAGMA busy_timeout = ${readBusyMillisFor(o)}`,
        "PRAGMA trusted_schema = OFF"
      ])
    )
    if (opened._tag === "Failure") {
      letGo()
      // Go opens lazily, so what fails here fails there at the first statement, and says so.
      return yield* refuse(CANT_READ_NOW, opened.failure)
    }
    const c: Conn = opened.success
    dropWALOnClose(c.db)
    let done = false
    const held = () => {
      if (done) return
      done = true
      try {
        c.db.run("ROLLBACK") // Nothing was written, and closing ends it anyway.
      } catch {
        // no transaction
      }
      try {
        c.db.close(false)
      } catch {
        // nothing a failed close could lose
      }
      letGo()
    }
    const stop = <E>(err: E) => Effect.andThen(Effect.sync(held), Effect.fail(err))
    const run = (statement: string) => Effect.map(rows(c.sql, statement), (r) => text(r[0]?.[0]))
    const locking = yield* Effect.result(run("PRAGMA locking_mode=EXCLUSIVE"))
    if (locking._tag === "Failure" || locking.success !== "exclusive") {
      return yield* stop(refuse(CANT_READ_NOW, locking._tag === "Failure" ? locking.failure : undefined))
    }
    const take = Effect.asVoid(rows(c.sql, "BEGIN EXCLUSIVE"))
    const taken = yield* Effect.result(retryBusy(take, o))
    if (taken._tag === "Failure") {
      return yield* stop(
        isBusy(taken.failure) ? refuse("%s", SOMEONE_ELSE_HOLDS_IT) : refuse(CANT_READ_NOW, taken.failure)
      )
    }
    const now = yield* Effect.result(readLiveFacts(c.sql, dir))
    if (now._tag === "Failure") return yield* stop(refuse(CANT_READ_NOW, now.failure))
    const step = yield* Effect.result(atStep(o, "compared"))
    if (step._tag === "Failure") return yield* stop(step.failure)
    const changed = changedFrom(live, now.success)
    if (changed.length > 0) {
      return yield* stop(
        refuse(
          "This root changed while this waited: %s. What the report said no longer holds, so nothing was changed. Run this again to see what it would do now.",
          changed.join(", ")
        )
      )
    }
    const rolledBack = yield* Effect.result(rows(c.sql, "ROLLBACK"))
    if (rolledBack._tag === "Failure") return yield* stop(refuse(CANT_READ_NOW, rolledBack.failure))
    // The lock stays: that's what locking_mode=EXCLUSIVE means, so nothing gets in between these.
    const mode = yield* Effect.result(run(leaveWALStatement(o)))
    if (mode._tag === "Failure") {
      return yield* stop(
        isBusy(mode.failure)
          ? refuse("%s", SOMEONE_ELSE_HOLDS_IT)
          : refuse("This root's database can't be changed for the move. Nothing was changed: %v", mode.failure)
      )
    }
    // SQLite answers with the mode it stayed in when it can't change it, and this would then move a database
    // still in write-ahead logging.
    if (mode.success !== "delete") return yield* stop(refuse("%s", SOMEONE_ELSE_HOLDS_IT))
    const switched = yield* Effect.result(atStep(o, "switched"))
    if (switched._tag === "Failure") return yield* stop(switched.failure)
    const again = yield* Effect.result(take)
    if (again._tag === "Failure") return yield* stop(refuse("%s", SOMEONE_ELSE_HOLDS_IT))
    return held
  }).pipe(
    Effect.mapError((e): Refused | BackupError =>
      e instanceof Refused || e instanceof BackupError ? e : failure(messageOf(e), e)
    )
  )
