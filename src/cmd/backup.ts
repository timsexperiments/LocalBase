// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `backup` and `restore`: write a root's settings to one private file, and
 * restore them from one, after a report a person reads before anything changes.
 */
import { Effect, Redacted } from "effect"
import * as audit from "../audit/audit.ts"
import { cautionAboutPorts, create, stage, undo } from "../backup/backup.ts"
import { passwordProblem } from "../backup/encryption.ts"
import { backupJSON, manifestLines, nextLines, printableReport, reportJSON, reportLines } from "../backup/reportText.ts"
import { inputf, type Ctx } from "../cli/cli.ts"
import * as lease from "../lease/lease.ts"
import { bytesText } from "../memory/gib.ts"
import * as root from "../root/root.ts"
import { shellQuote } from "../root/secure.ts"
import { Version } from "../version/version.ts"
import type { Cmd } from "./common.ts"
import { askNewPassword, canAsk, givenPassword, passwordFileOption, passwordSource } from "./password.ts"
import { confirm } from "./prompt.ts"

export const backupCommand = (): Cmd => ({
  name: "backup",
  summary: "Write this root's settings to one private file, encrypted if you give it a password",
  options: [
    {
      name: "output",
      value: "<file>",
      help: "Where to write it (default: beside the root, in a private directory)"
    },
    {
      name: "exclude-secrets",
      bool: true,
      help: "Leave out tokens, client secrets, the SMTP password and download credentials, and ask for no password. Without a password this is what happens anyway"
    },
    passwordFileOption,
    {
      name: "unencrypted-secrets",
      bool: true,
      help: "Put your secrets in it without a password. Anyone who can read the file can use them"
    },
    { name: "dry-run", bool: true, help: "Say what it would hold, and write nothing" }
  ],
  examples: [
    "local-base backup",
    "local-base backup --dry-run",
    "local-base backup --password-file ~/backup-password --output ~/local-base.lbbackup",
    "local-base backup --exclude-secrets"
  ],
  run: runBackup
})

export const restoreCommand = (): Cmd => ({
  name: "restore",
  summary: "Restore this root's settings from a backup you made",
  usage: "<file>",
  maxArgs: 1,
  options: [
    {
      name: "dry-run",
      bool: true,
      help: "Check the file and print its report, and change nothing. The report doesn't show everything a file can change"
    },
    {
      ...passwordFileOption,
      help: "A file that holds only the password of an encrypted backup, or - for stdin. Without it, a terminal asks"
    },
    {
      name: "replace",
      bool: true,
      help: "Replace the settings of a root that has data. Its models stay, and its old files are kept"
    },
    {
      name: "bring-back-key",
      value: "<id>",
      repeatable: true,
      help: "Take this backup's version of a key the report says is held back, stays out, or stays as it is on this root"
    },
    { name: "yes", alias: "y", bool: true, help: "Do not ask" },
    { name: "undo", bool: true, help: "Put back a root that a restore left unfinished" },
    {
      name: "port-probe",
      bool: true,
      help: "Connect to the restored ports to see which are in use (on by default; --no-port-probe skips it)"
    }
  ],
  examples: [
    "local-base --root ~/restored restore --dry-run backup.lbbackup",
    "local-base --root ~/restored restore backup.lbbackup"
  ],
  run: runRestore
})

/** Says on stderr what an interruption left. The run still ends interrupted. */
const saysWhenInterrupted =
  (c: Ctx, message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.onInterrupt(effect, () =>
      Effect.sync(() => {
        c.stderr.write(message + "\n")
      })
    )

/** The options that say what happens to secrets. */
const ABOUT_SECRETS = ["password-file", "exclude-secrets", "unencrypted-secrets"]

/** What a backup does with secrets: encrypts them with a password, leaves them out, or holds them as text. */
const protection = (c: Ctx) =>
  Effect.gen(function* () {
    const chosen = ABOUT_SECRETS.filter((name) => (name === "password-file" ? c.has(name) : c.bool(name)))
    if (chosen.length > 1) return yield* inputf(`Give only one of ${chosen.map((n) => "--" + n).join(" and ")}.`)
    if (c.bool("unencrypted-secrets")) return { excludeSecrets: false }
    const given = yield* givenPassword(c)
    if (given !== undefined) {
      const problem = passwordProblem(Redacted.value(given))
      if (problem !== "") return yield* inputf(problem)
      return { password: given, passwordOption: " --password-file " + shellQuote(c.string("password-file")) }
    }
    // Before the root is locked, since a person can take their time.
    const ask = chosen.length === 0 && !c.bool("dry-run") && canAsk(c)
    const password = ask ? yield* askNewPassword(c) : undefined
    return password === undefined ? { excludeSecrets: true } : { password }
  })

const runBackup = (c: Ctx) =>
  Effect.gen(function* () {
    const r = yield* root.open(yield* root.resolve(c.global.root))
    const how = yield* protection(c)
    const res = yield* lease
      .withOperation(
        r.dir,
        "backup",
        create({
          root: r,
          output: c.string("output"),
          ...how,
          dryRun: c.bool("dry-run"),
          version: Version,
          now: new Date()
        })
      )
      .pipe(saysWhenInterrupted(c, "Interrupted. Nothing was kept, and its working files are gone."))
    // On stderr, so it is seen even when the output goes somewhere else.
    for (const line of res.warning.split("\n")) c.error`${line}`
    if (how.excludeSecrets === true && !c.bool("exclude-secrets") && res.manifest.secretsRemoved.length > 0) {
      c.error`To keep your secrets in a backup, give it a password: run this at a terminal, or with --password-file <file>.`
    }
    for (const caution of res.cautions) c.error`${caution}`
    if (res.dryRun) c.info`Dry run: nothing was written. It would go to ${res.output}.`
    else c.info`Wrote ${res.output} (${bytesText(res.bytes)}), private to you.`
    for (const line of manifestLines(res.manifest, r.dir)) c.info`${line}`
    if (!res.dryRun) {
      c.info`To restore it: local-base --root <directory> restore ${res.output}`
      yield* audit.make(r).backupCreated(res.manifest.secretNames.length > 0, res.encrypted, res.bytes)
    }
    return backupJSON(res, r.dir)
  })

const RESTORE_INTERRUPTED = "Interrupted. Nothing was changed, and its working files are gone."

const runRestore = (c: Ctx) =>
  Effect.gen(function* () {
    const target = yield* root.resolve(c.global.root)
    if (c.bool("undo")) {
      yield* undo(target)
      c.info`The unfinished restore on ${target} was undone.`
      return { undone: true }
    }
    if (c.args.length !== 1) return yield* inputf("restore needs the backup file: local-base restore <file>")
    const file = c.args[0] ?? ""
    return yield* Effect.acquireRelease(
      passwordSource(c).pipe(
        Effect.flatMap((passwords) =>
          stage(file, target, c.bool("replace"), c.strings("bring-back-key"), {}, passwords)
        ),
        Effect.scoped,
        saysWhenInterrupted(c, RESTORE_INTERRUPTED)
      ),
      (s) => Effect.sync(() => s.discard()),
      // A person is asked for a password in there, and must be able to stop.
      { interruptible: true }
    ).pipe(
      Effect.flatMap((s) =>
        Effect.gen(function* () {
          const rep = s.report
          yield* cautionAboutPorts(rep, c.optBool("port-probe") !== false)
          for (const line of reportLines(rep)) c.info`${line}`
          for (const caution of printableReport(rep).cautions) c.error`${caution}`
          if (c.bool("dry-run")) {
            c.info`Dry run: nothing was changed. A real restore would proceed.`
            return { dryRun: true, report: reportJSON(rep) }
          }
          yield* confirm(c, "restore replaces settings. Re-run with --yes to confirm.").pipe(
            saysWhenInterrupted(c, RESTORE_INTERRUPTED)
          )
          // A signal must not interrupt the commit half way.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const done = yield* s.commit()
              const opened = yield* Effect.option(root.open(rep.target))
              if (opened._tag === "Some") {
                yield* audit.make(opened.value).backupRestored({
                  secretsIncluded: rep.manifest.secretNames.length > 0,
                  revocationsKept: rep.revocationsKept,
                  keysKept: rep.keysKept.length,
                  keysLeftOut: rep.keysLeftOut.length,
                  keysHeldBack: rep.keysHeldBack.length,
                  keysBroughtBack: rep.keysBroughtBack.map((k) => k.id)
                })
              }
              for (const line of nextLines(rep, done, file)) c.info`${line}`
              if (done.notEncrypted !== undefined)
                c.error`The restored secrets are stored as text, not encrypted. ${done.notEncrypted}`
              return {
                report: reportJSON(rep),
                beforeDir: done.beforeDir,
                ...(done.notEncrypted === undefined ? {} : { notEncrypted: done.notEncrypted })
              }
            })
          )
        })
      ),
      Effect.scoped
    )
  })
