// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Changing the root: the commit of a staged backup, its undo, and the journal that says what a restore in
 * progress is doing.
 */
import { Effect, Schema, type Types, Result } from "effect"
import * as fs from "node:fs"
import { basename, dirname, join } from "node:path"
import * as lease from "../lease/lease.ts"
import { checkRootFiles } from "../obs/rootfiles.ts"
import { RESTORE_JOURNAL_NAME } from "../root/files.ts"
import { clearStale, gatewayPaths, lock, ownerState } from "../root/lock.ts"
import { init as initRoot, openForUndo } from "../root/root.ts"
import { readOwnedRegular, removeAbandonedWrites, writePrivateAtomic } from "../safefile/safefile.ts"
import { encryptFiles } from "../secrets/files.ts"
import { vaultOf } from "../secrets/vault.ts"
import { RECORD_NAME } from "../secrets/record.ts"
import * as Store from "../store/store.ts"
import { BackupError, failure, messageOf, Refused, refuse } from "./errors.ts"
import { BEFORE_PREFIX, stampOf, TEMPORARY_RE } from "./layout.ts"
import { atStep, type Options, syncDir, syncDirSync } from "./options.ts"
import { checkTarget, REPLACEABLE } from "./restoreTarget.ts"
import { holdRoot } from "./commit.ts"
import { ownedByMe } from "./secrets.ts"
import type { Staged } from "./restore.ts"
import { whole, text, texts, flag, jsonReader } from "../shared/schema.ts"
import { marshal } from "../shared/json.ts"

/**
 * Says what a restore in progress is doing. It is read back by --undo, as input: every path is built from a
 * constant list and these validated names.
 */
const JournalSchema = Schema.Struct({ version: whole, before: text, staging: text, had: texts, newRoot: flag })
export type Journal = Types.Mutable<typeof JournalSchema.Type>

const parseJournal = jsonReader(JournalSchema, { unknownKeys: "refuse" })

const BEFORE_RE = /^\.before-restore-[0-9]{8}-[0-9]{6}(-[0-9]+)?$/

export const journalPath = (dir: string): string => join(dir, RESTORE_JOURNAL_NAME)

export const exists = (p: string): boolean => {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** What a finished restore left. */
export interface Done {
  /** Holds the old files, which hold secrets too. "" for a new root. */
  readonly beforeDir: string
  /** Why the restored secrets are still stored as text, if they are. */
  readonly notEncrypted?: string
}

const sys = <A>(f: () => A): Effect.Effect<A, BackupError> =>
  Effect.try({ try: f, catch: (e) => failure(messageOf(e), e) })

/** Runs f and ignores what it throws. */
const quietly = (f: () => void): void => {
  try {
    f()
  } catch {
    // left as it is
  }
}

const errnoOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : ""

const writeJournal = (dir: string, j: Journal) =>
  writePrivateAtomic(journalPath(dir), marshal(j)).pipe(Effect.mapError((e) => failure(messageOf(e), e)))

/**
 * Commit makes the staged backup the root's. It holds the operation lease and the gateway lock throughout,
 * so no gateway can start midway. A failure puts everything back; a crash leaves the journal, and root.open
 * refuses until --undo.
 */
export const commitStaged = (s: Staged) =>
  Effect.gen(function* () {
    s.release = () => {}
    yield* Effect.addFinalizer(() => Effect.sync(() => s.discard()))
    yield* Effect.acquireRelease(lease.acquireOperation(s.target, "restore"), (l) => l.release)
    const state = yield* checkTarget(s.target, s.replace)
    if (state.hasData && !s.hadData) {
      return yield* refuse(
        "This root changed while this waited: it holds settings now, and the report said it had none. Nothing was changed. Run this again to see what it would do now."
      )
    }
    const r = yield* initRoot(s.target)
    if (ownerState(r).state === "stale") yield* clearStale(r)
    yield* Effect.acquireRelease(lock(r, "", 0), (unlock) => unlock)
    quietly(() => removeAbandonedWrites(journalPath(r.dir)))

    const stamp = BEFORE_PREFIX + stampOf(new Date())
    const j: Journal = { version: 1, before: stamp, staging: "", had: [], newRoot: state.newRoot }
    if (dirname(s.dir) === dirname(r.dir)) j.staging = basename(s.dir)
    for (let n = 1; exists(join(r.dir, j.before)); n++) j.before = `${stamp}-${n}`
    const had = () => {
      return REPLACEABLE.filter((name) => exists(join(r.dir, name)))
    }
    j.had = had()
    yield* writeJournal(r.dir, j)
    yield* syncDir(s.opts, r.dir).pipe(Effect.catch((e) => failed(s, r.dir, j, e)))

    const release = yield* holdRoot(s.live, r.dir, r.db, s.opts).pipe(Effect.catch((e) => stopped(s, r.dir, j, e)))
    s.release = release
    yield* Effect.addFinalizer(() => Effect.sync(release))
    const steps = Effect.gen(function* () {
      // Taking the lock can change which working files there are, and the journal has to say what's here.
      j.had = had()
      yield* writeJournal(r.dir, j)
      yield* syncDir(s.opts, r.dir)
      yield* apply(s, r.dir, j)
      yield* verify(r.dir)
      yield* atStep(s.opts, "finish")
      // Closing it deletes whatever journal is at its path, even with its own database moved away, so that
      // happens while this restore's journal still keeps every command out.
      release()
      yield* atStep(s.opts, "released")
      yield* sys(() => fs.rmSync(journalPath(r.dir)))
    })
    yield* steps.pipe(Effect.catch((e) => failed(s, r.dir, j, e)))
    // It has finished. If this removal is lost in a power cut the journal comes back, the root refuses to
    // open, and the person is told to run the undo. Nothing is damaged.
    syncDirSync(s.opts, r.dir)
    // The database's secrets were encrypted when it was opened, if there is a key for them.
    const files = yield* Effect.result(encryptFiles(r.dir))
    const why =
      files._tag === "Failure" ? files.failure : s.report.secrets.length > 0 ? yield* vaultOf(r.dir).check : undefined
    const left = why === undefined ? {} : { notEncrypted: messageOf(why) }
    const before = join(r.dir, j.before)
    try {
      fs.rmdirSync(before)
      return { beforeDir: "", ...left } as Done
    } catch {
      // it holds the old files, or removing an empty one failed
      return { beforeDir: before, ...left } as Done
    }
  }).pipe(Effect.scoped)

/**
 * Ends a restore that hasn't moved anything. A refusal says why, in its own words, and anything else is a
 * failure like any other.
 */
const stopped = (s: Staged, dir: string, j: Journal, cause: unknown) =>
  Effect.gen(function* () {
    if (!(cause instanceof Refused)) return yield* failed(s, dir, j, cause)
    // Only the journal: nothing moved, and whatever else is here may be another process's working files.
    try {
      fs.rmSync(journalPath(dir))
    } catch (e) {
      if (errnoOf(e) !== "ENOENT") {
        return yield* failure(
          `${cause.message} And its journal couldn't be removed (${messageOf(e)}). Run: local-base --root '${dir}' restore --undo`,
          e
        )
      }
    }
    syncDirSync(s.opts, dir) // If this removal is lost in a power cut the journal returns, and the undo is safe.
    return yield* Effect.fail(cause)
  })

const failed = (s: Staged, dir: string, j: Journal, cause: unknown) =>
  Effect.gen(function* () {
    const r = yield* Effect.result(undo(dir, j, s.release, s.opts))
    if (r._tag === "Failure") {
      return yield* failure(
        `the restore failed (${messageOf(cause)}), and so did putting things back (${messageOf(r.failure)}). Run: local-base --root '${dir}' restore --undo`,
        r.failure
      )
    }
    return yield* failure(`the restore failed, and everything was put back: ${messageOf(cause)}`, cause)
  })

const apply = (s: Staged, dir: string, j: Journal) =>
  Effect.gen(function* () {
    const before = join(dir, j.before)
    yield* atStep(s.opts, "before")
    yield* sys(() => {
      fs.mkdirSync(before, 0o700)
      fs.chmodSync(before, 0o700)
    })
    for (const name of j.had) {
      yield* atStep(s.opts, "aside " + name)
      yield* sys(() => fs.renameSync(join(dir, name), join(before, name)))
    }
    // The database last: until it is here, nothing looks like a restored root.
    for (const name of [...REPLACEABLE.slice(1), REPLACEABLE[0] ?? ""]) {
      const from = join(s.dir, name)
      if (!exists(from)) continue
      yield* atStep(s.opts, "in " + name)
      yield* sys(() => fs.renameSync(from, join(dir, name)))
    }
    yield* syncDir(s.opts, dir)
  })

/** Gives the restored root the checks a gateway gets. */
const verify = (dir: string) =>
  Effect.gen(function* () {
    yield* openForUndo(dir)
    const bad = yield* checkRootFiles(dir)
    if (bad[0] !== undefined) return yield* bad[0]
    const st = yield* Effect.acquireRelease(Store.open(join(dir, "local-base.db")), (st) => Effect.ignore(st.close))
    const cfg = yield* Effect.result(Store.loadConfig(st))
    if (cfg._tag === "Failure") {
      if (cfg.failure instanceof Store.NotConfiguredError) return
      return yield* cfg.failure
    }
    if (cfg.success.root !== dir) {
      return yield* failure(`the restored settings name ${marshal(cfg.success.root)} as their root`)
    }
  }).pipe(
    Effect.scoped,
    Effect.mapError((e) => (e instanceof BackupError ? e : failure(messageOf(e), e)))
  )

const removeAll = (p: string) => sys(() => fs.rmSync(p, { recursive: true, force: true }))

/**
 * Puts a root back. It only ever moves names on the constant list, and is safe to run again. release lets go
 * of the root's database, for a restore that still holds it.
 */
export const undo = (dir: string, j: Journal, release: () => void, o: Options) =>
  Effect.gen(function* () {
    const before = join(dir, j.before)
    // Nothing new goes in until everything old is aside, so before that, whatever is at a name the journal
    // doesn't list isn't this restore's. It may be another process's working files, or a settings file a
    // command just made, and it stays. This has to be worked out before anything goes back, and it's the
    // same on a second run that had finished removing what was new.
    let allAside = exists(before)
    for (const name of j.had) allAside = allAside && exists(join(before, name))
    if (allAside) {
      for (const name of REPLACEABLE) {
        if (j.had.includes(name)) continue
        yield* atStep(o, "undo remove " + name)
        // It was never there, so anything at its name now is new.
        yield* removeAll(join(dir, name))
      }
    }
    // The database goes back last, as it goes in last: if this stops partway, a later run finds it still
    // aside, along with whatever else hasn't gone back yet.
    for (const name of [...REPLACEABLE.slice(1), REPLACEABLE[0] ?? ""]) {
      const old = join(before, name)
      const here = join(dir, name)
      if (!exists(old)) continue // It hasn't moved, or it's already back.
      yield* atStep(o, "undo back " + name)
      // It was moved aside, so anything at its name now is new.
      yield* removeAll(here)
      yield* sys(() => fs.renameSync(old, here))
    }
    yield* sys(() => {
      try {
        fs.rmdirSync(before)
      } catch (e) {
        if (errnoOf(e) !== "ENOENT") throw e
      }
    })
    // A staging directory left behind is only untidy, and stopping here would leave the journal, so the root
    // stays refused and every later undo stops here too.
    if (j.staging !== "") quietly(() => fs.rmSync(join(dirname(dir), j.staging), { recursive: true, force: true }))
    // The moves reach the disk while the journal still exists, so a failure here can be run again.
    yield* syncDir(o, dir)
    // As in Commit: closing it deletes whatever journal is at its path, so that comes before anyone can start.
    release()
    yield* atStep(o, "undo released")
    yield* sys(() => fs.rmSync(journalPath(dir), { force: true }))
    // Everything is back. If this removal is lost in a power cut the journal returns, and running the undo
    // again is safe.
    syncDirSync(o, dir)
    if (j.newRoot) {
      // This made the root, so it goes too, if that leaves nothing. It is never removed with its contents: a
      // journal must not be able to delete a root.
      quietly(() => fs.rmSync(join(dir, ".localbase-root.json")))
      quietly(() => fs.rmSync(join(dir, RECORD_NAME)))
      for (const path of [gatewayPaths(dir).lock, gatewayPaths(dir).record])
        quietly(() => fs.rmSync(path, { force: true }))
      quietly(() => fs.rmdirSync(join(dir, "runtime")))
      quietly(() => fs.rmdirSync(dir))
    }
  })

/** Treats the journal as input: it may have been left by a crash, or by someone else. */
export const readJournal = (dir: string) =>
  Effect.gen(function* () {
    const raw = yield* readOwnedRegular(journalPath(dir))
    const read = parseJournal(raw)
    if (Result.isFailure(read)) return yield* refuse("The restore journal can't be read: %v", read.failure)
    const j = { ...read.success }
    if (j.version !== 1 || !BEFORE_RE.test(j.before)) {
      return yield* refuse("The restore journal names something a restore doesn't make: %q.", j.before)
    }
    if (j.staging !== "" && !TEMPORARY_RE.test(j.staging)) {
      return yield* refuse("The restore journal names something a restore doesn't make: %q.", j.staging)
    }
    for (const name of j.had) {
      if (!REPLACEABLE.includes(name)) {
        return yield* refuse("The restore journal names something a restore doesn't touch: %q.", name)
      }
    }
    const before = join(dir, j.before)
    let info: fs.Stats | undefined
    try {
      info = fs.lstatSync(before)
    } catch (e) {
      if (errnoOf(e) !== "ENOENT") return yield* failure(messageOf(e), e)
    }
    if (info !== undefined) {
      if (!info.isDirectory() || !ownedByMe(info) || (info.mode & 0o777) !== 0o700) {
        return yield* refuse("%s is not a private directory of yours, so it won't be moved back.", before)
      }
      for (const name of REPLACEABLE) {
        let inner: fs.Stats | undefined
        try {
          inner = fs.lstatSync(join(before, name))
        } catch {
          continue
        }
        if (inner.isSymbolicLink() || !ownedByMe(inner)) {
          return yield* refuse(
            "%s is a link or belongs to someone else, so it won't be moved back.",
            join(before, name)
          )
        }
      }
    }
    if (j.staging !== "") {
      try {
        const st = fs.lstatSync(join(dirname(dir), j.staging))
        if (!st.isDirectory() || !ownedByMe(st)) j.staging = "" // not ours to remove
      } catch {
        // gone
      }
    }
    return j
  })

/** Undo puts back a root that a crash left half restored. */
export const undoRestore = (targetDir: string) =>
  Effect.gen(function* () {
    if (process.getuid?.() === 0) {
      return yield* refuse("Refusing to undo a restore as root. Run this as the user who owns the root.")
    }
    const r = yield* openForUndo(targetDir)
    if (!exists(journalPath(r.dir))) return yield* refuse("There is no unfinished restore on %s.", r.dir)
    yield* Effect.acquireRelease(lease.acquireOperation(r.dir, "undo restore"), (l) => l.release)
    const j = yield* readJournal(r.dir)
    const { state, detail } = ownerState(r)
    switch (state) {
      case "active":
        return yield* refuse("A process still holds the gateway lock on %s. Stop it first.", r.dir)
      case "stale":
        yield* clearStale(r)
        break
      case "missing":
        break
      default:
        return yield* refuse("The gateway lock on %s can't be read: %s", r.dir, detail)
    }
    quietly(() => removeAbandonedWrites(journalPath(r.dir)))
    yield* undo(r.dir, j, () => {}, {})
  }).pipe(Effect.scoped)
