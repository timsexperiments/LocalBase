// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `backup` and `restore`: write a root's settings to one private file, and
 * restore them from one, after a report a person reads before anything changes.
 */
import { Effect } from "effect"
import * as audit from "../audit/audit.ts"
import { cautionAboutPorts, create, stage, undo } from "../backup/backup.ts"
import { backupJSON, manifestLines, nextLines, printableReport, reportJSON, reportLines } from "../backup/reportText.ts"
import { inputf, type Ctx } from "../cli/cli.ts"
import * as lease from "../lease/lease.ts"
import { bytesText } from "../memory/gib.ts"
import * as root from "../root/root.ts"
import { Version } from "../version/version.ts"
import type { Cmd } from "./common.ts"
import { confirm } from "./prompt.ts"

export const backupCommand = (): Cmd => ({
  name: "backup",
  summary: "Write this root's settings to one private file",
  options: [
    {
      name: "output",
      value: "<file>",
      help: "Where to write it (default: beside the root, in a private directory)"
    },
    {
      name: "exclude-secrets",
      bool: true,
      help: "Leave out tokens, client secrets, the SMTP password and download credentials"
    },
    { name: "dry-run", bool: true, help: "Say what it would hold, and write nothing" }
  ],
  examples: [
    "local-base backup",
    "local-base backup --dry-run",
    "local-base backup --exclude-secrets --output ~/local-base.lbbackup"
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

const runBackup = (c: Ctx) =>
  Effect.gen(function* () {
    const r = yield* root.open(yield* root.resolve(c.global.root))
    const res = yield* lease
      .withOperation(
        r.dir,
        "backup",
        create({
          root: r,
          output: c.string("output"),
          excludeSecrets: c.bool("exclude-secrets"),
          dryRun: c.bool("dry-run"),
          version: Version,
          now: new Date()
        })
      )
      .pipe(saysWhenInterrupted(c, "Interrupted. Nothing was kept, and its working files are gone."))
    // On stderr, so it is seen even when the output goes somewhere else.
    for (const line of res.warning.split("\n")) c.error`${line}`
    for (const caution of res.cautions) c.error`${caution}`
    if (res.dryRun) c.info`Dry run: nothing was written. It would go to ${res.output}.`
    else c.info`Wrote ${res.output} (${bytesText(res.bytes)}), private to you.`
    for (const line of manifestLines(res.manifest)) c.info`${line}`
    if (!res.dryRun) {
      c.info`To restore it: local-base --root <directory> restore ${res.output}`
      yield* audit.make(r).backupCreated(res.manifest.secretNames.length > 0, res.bytes)
    }
    return backupJSON(res)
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
    return yield* Effect.acquireUseRelease(
      stage(file, target, c.bool("replace"), c.strings("bring-back-key")).pipe(
        saysWhenInterrupted(c, RESTORE_INTERRUPTED)
      ),
      (s) =>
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
        }),
      (s) => Effect.sync(() => s.discard())
    )
  })
