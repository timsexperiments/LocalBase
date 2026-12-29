// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading a backup into a private directory beside its target, and checking it. */
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { portListening } from "../runtime/ports.ts"
import { canonical } from "../root/canonical.ts"
import { shellQuote, writableByOthers } from "../root/secure.ts"
import { openOwnedRegular, UnsafeFileError } from "../safefile/safefile.ts"
import { InUseError } from "../store/errors.ts"
import { type LiveFacts, readRootFacts } from "./commit.ts"
import { isBusy, isUnfinishedWrite, retryBusy } from "./db.ts"
import { failure, messageOf, Refused, refuse } from "./errors.ts"
import { NO_PASSWORD, openArchive, type PasswordSource } from "./encryption.ts"
import { commitStaged, type Done } from "./journal.ts"
import { CHANGED_KEY_LINE, HELD_KEY_LINE, newTemporary, REVOKED_LINE, SIGN_OUT_LINE, sweep } from "./layout.ts"
import type { Options } from "./options.ts"
import type { Report } from "./report.ts"
import { extract } from "./restoreUnpack.ts"
import { checkTarget, existingAncestor } from "./restoreTarget.ts"
import { validate } from "./restoreValidate.ts"
import { busyMessage, readableDatabase, readRoot, unfinishedWriteMessage } from "./secrets.ts"

/** A backup read and checked, in a private directory beside its target. */
export class Staged {
  constructor(
    readonly report: Report,
    readonly dir: string,
    readonly target: string,
    readonly replace: boolean,
    /**
     * What the report said about the root being replaced, read before it was written. Undefined for a new
     * root, an empty one, or one that couldn't be read, which have nothing to hold it to. Tests set it
     * undefined to stand for a root that couldn't be read.
     */
    public live: LiveFacts | undefined,
    /** The report was about a root with something to replace. */
    readonly hadData: boolean,
    /** (tests) for commit and its undo */
    public opts: Options
  ) {}

  /** Lets go of the root's database, once commit holds it. */
  release: () => void = () => {}

  /** Removes the staging directory. Commit does too. */
  discard(): void {
    fs.rmSync(this.dir, { recursive: true, force: true })
  }

  /** Makes the staged backup the root's. */
  commit(): Effect.Effect<Done, Refused | Error> {
    return commitStaged(this)
  }
}

/**
 * Reads a backup into a private directory and checks all of it. It changes nothing else, so a dry run is
 * stage and discard. bringBack names keys to take the backup's version of, where the root being replaced has
 * its own. passwords opens an encrypted backup.
 */
export const stage = <E = never>(
  file: string,
  targetDir: string,
  replace: boolean,
  bringBack: ReadonlyArray<string> = [],
  o: Options = {},
  passwords: PasswordSource<E> | typeof NO_PASSWORD = NO_PASSWORD
): Effect.Effect<Staged, Refused | Error | E> =>
  stageRestore(file, targetDir, replace, bringBack, o, passwords).pipe(
    Effect.catchIf(
      (e) => isBusy(e),
      (e) => {
        let retry = "local-base --root " + shellQuote(targetDir) + " restore"
        if (replace) retry += " --replace"
        return refuse("%s", busyMessage(targetDir, retry + " " + shellQuote(file), e))
      }
    )
  )

const stageRestore = <E>(
  file: string,
  targetDir: string,
  replace: boolean,
  bringBack: ReadonlyArray<string>,
  o: Options,
  passwords: PasswordSource<E>
): Effect.Effect<Staged, Refused | Error | E> =>
  Effect.gen(function* () {
    if (process.getuid?.() === 0) {
      return yield* refuse(
        "Refusing to restore as root: the files would belong to root, and the owner could not read them. Run this as the user who will own the root."
      )
    }
    const target = yield* canonical(targetDir)
    const state = yield* checkTarget(target, replace)
    state.opts = o
    // Before opening, since opening a file this way also tightens it, which would hide this.
    const info = lstat(file)
    if (info !== undefined && info.isFile() && writableByOthers(info)) {
      return yield* refuse(
        "Refusing to use %s: other users can change it, and restoring it decides who can sign in and what runs as you. If you trust it, run: chmod go-w '%s'",
        file,
        file
      )
    }
    // A backup killed as it finished leaves the file its working name too, and a file with two is refused.
    const beside = info !== undefined && info.nlink > 1 ? sweep(dirname(file)) : []
    const fd = yield* Effect.acquireRelease(
      openOwnedRegular(file, fs.constants.O_RDONLY).pipe(
        Effect.mapError((e) => (e instanceof UnsafeFileError ? new Refused({ why: e.message }) : e))
      ),
      (fd) => Effect.sync(() => fs.closeSync(fd))
    )
    // The root is read after this, since a person can take their time over a password.
    const { archive, encrypted } = yield* openArchive(fd, passwords)
    if (!state.newRoot && state.hasData) {
      const r = yield* Effect.result(readRoot(join(target, "local-base.db"), o))
      if (r._tag === "Failure") {
        if (r.failure instanceof InUseError) return yield* r.failure
        state.liveErr = r.failure
      } else {
        yield* Effect.addFinalizer(() => Effect.sync(r.success.done))
        state.liveDB = r.success.read
        // A database that is only busy is left for the comparison, which refuses it.
        const read = yield* Effect.result(retryBusy(readableDatabase(r.success.read, o), o))
        if (read._tag === "Failure" && !isBusy(read.failure)) {
          if (isUnfinishedWrite(read.failure)) return yield* refuse("%s", unfinishedWriteMessage(target))
          state.liveErr = read.failure
        }
      }
    }
    const place = existingAncestor(dirname(target))
    const swept = [...beside, ...sweep(place)]
    const dir = yield* newTemporary(place, "restore")
    let ok = false
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (!ok) fs.rmSync(dir, { recursive: true, force: true })
      })
    )
    const m = yield* extract(archive, dir)
    // Before the report, so that a change made while it's written is seen as one, and never missed.
    let live: LiveFacts | undefined
    if (!state.newRoot && state.hasData && state.liveErr === undefined && state.liveDB !== undefined) {
      const facts = yield* Effect.result(readRootFacts(state.liveDB, target, o))
      if (facts._tag === "Failure") {
        if (isBusy(facts.failure)) {
          return yield* failure(`reading this root's database: ${messageOf(facts.failure)}`, facts.failure)
        }
        // Any other failure is for the report, which says the root can't be read.
      } else {
        live = facts.success
      }
    }
    const report = yield* validate(dir, target, m, state, bringBack)
    report.encrypted = encrypted
    report.cautions.push(...swept)
    report.rules = [SIGN_OUT_LINE, HELD_KEY_LINE]
    if (!report.newRoot) report.rules.push(REVOKED_LINE, CHANGED_KEY_LINE)
    try {
      const parent = fs.statSync(dirname(target))
      if ((parent.mode & 0o002) !== 0) {
        report.cautions.push(
          "Other users can write to " +
            dirname(target) +
            ", which can swap this root for another. Owner and mode checks don't protect against that."
        )
      }
    } catch {
      // no caution to give
    }
    ok = true
    return new Staged(report, dir, target, replace, live, state.hasData, o)
  }).pipe(Effect.scoped)

const lstat = (p: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(p)
  } catch {
    return undefined
  }
}

/** Warns about ports the restored settings name that something already uses, or that nothing looked at. */
export const cautionAboutPorts = (rep: Report, probe: boolean) =>
  Effect.gen(function* () {
    if (!probe) {
      rep.cautions.push(
        `Ports were not checked. These settings name [${rep.ports.join(" ")}], so make sure they are free before starting this root.`
      )
      return
    }
    for (const port of rep.ports) {
      if (yield* portListening(port)) {
        rep.cautions.push(
          `Something already uses port ${port}, which these settings name. Choose free ports before starting this root: local-base --root ${shellQuote(rep.target)} config apply --file <file>`
        )
      }
    }
  })
