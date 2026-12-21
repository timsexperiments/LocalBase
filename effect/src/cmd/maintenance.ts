// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `reset` and `uninstall` (cmd/localbase/maintenance.go). */
import { Effect } from "effect"
import { readdirSync, rmSync, unlinkSync } from "node:fs"
import { defaultDir } from "../backup/layout.ts"
import * as audit from "../audit/audit.ts"
import { loadRoot } from "../catalog/feed.ts"
import { inputf, type Ctx, type Option } from "../cli/cli.ts"
import { errorText } from "../cli/printable.ts"
import { check, defaultConfig } from "../conf/conf.ts"
import * as lease from "../lease/lease.ts"
import * as root from "../root/root.ts"
import { hasEvidence, Manager } from "../service/manager.ts"
import * as Store from "../store/store.ts"
import { printable } from "../termsafe/termsafe.ts"
import { type Cmd, sayIfInstalled, shownPath, withHelp } from "./common.ts"
import { machineHost, memoryGB, scopedStore } from "./env.ts"
import { fsTry } from "./errors.ts"

export const maintenanceCommands = (): Array<Cmd> => {
  const yes: Option = { name: "yes", alias: "y", bool: true }
  return [
    {
      name: "reset",
      summary: "Reset the LocalBase configuration database",
      options: [dryRun, withHelp(yes, "Confirm reset")],
      run: (c) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (c.bool("dry-run")) return yield* preview(c, "reset")
            if (!c.bool("yes")) return yield* inputf("reset is destructive. Re-run with --yes to confirm.")
            const r = yield* root.open(yield* root.resolve(c.global.root))
            yield* lease.operationScoped(r.dir, "reset")
            if (yield* hasEvidence(r)) {
              yield* sayIfInstalled(c, r.dir, "This stops the installed LocalBase service.")
              const m = yield* Manager.make
              const stopped = yield* Effect.result(m.stopWithin(r))
              const err = stopped._tag === "Failure" ? stopped.failure : undefined
              yield* audit
                .make(r, c.stderr)
                .service("audit.service-stopped", err, ["purpose", "reset"], ["disabled", err === undefined])
              if (stopped._tag === "Failure") return yield* Effect.fail(stopped.failure)
            }
            for (const suffix of ["", ...Store.SIDECARS]) {
              yield* fsTry(() => {
                try {
                  unlinkSync(r.db + suffix)
                } catch (e) {
                  if (!(typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT")) throw e
                }
              })
            }
            const st = yield* scopedStore(Store.open(r.db))
            const cat = yield* loadRoot(r.dir)
            // Go's reset asks memory.NewHostProvider directly: a test's host never applies here.
            const host = yield* machineHost
            const cfg = defaultConfig(r.dir, memoryGB({ host }), cat)
            const invalid = check(cfg, cat)
            if (invalid !== undefined) return yield* invalid
            yield* st.saveConfig(cfg)
            const audited = audit.make(r, c.stderr)
            yield* audited.change("config", "reset", "configuration", "")
            c.info`Database reset complete at ${r.dir}`
            c.info`Initialized default configuration.`
            return audited.withResult({ reset: true, root: r.dir })
          })
        )
    },
    {
      name: "uninstall",
      summary: "Remove all LocalBase-managed data",
      options: [dryRun, withHelp(yes, "Confirm uninstall")],
      run: (c) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (c.bool("dry-run")) return yield* preview(c, "uninstall")
            if (!c.bool("yes")) {
              return yield* inputf("uninstall removes all managed data. Re-run with --yes to confirm.")
            }
            const r = yield* root.open(yield* root.resolve(c.global.root))
            yield* lease.operationScoped(r.dir, "uninstall")
            let removed = false
            // The last record, and it goes with the logs, so it's on the screen as well.
            const audited = audit.make(r, c.stderr)
            yield* sayIfInstalled(c, r.dir, "This stops and removes the installed LocalBase service.")
            const evidence = yield* hasEvidence(r)
            yield* audited.change("root", "uninstall", "root", "", ["root", r.dir], ["service_evidence", evidence])
            c.error`Uninstalling LocalBase at ${r.dir}. Its audit log goes with it.`
            if (yield* hasEvidence(r)) {
              const m = yield* Manager.make
              const inn = yield* m.remove(r)
              c.info`Removed LocalBase ${inn.service.manager} service definition.`
              removed = true
            }
            if (!removed) c.info`No managed user service was installed.`
            // Found while the root's name still resolves, and gone before the root is.
            const copies = yield* Store.readCopies(r.dir)
            let copiesRemoved = 0
            const copyFailures: Array<string> = []
            for (const left of copies.left) {
              const done = yield* Effect.result(Store.removeReadCopy(left))
              if (done._tag === "Failure") {
                const shown = shownPath(left.path)
                copyFailures.push(
                  `Could not remove a private copy of this root's database at ${shown}: ${printable(errorText(done.failure))}. It may hold secrets. To delete it: rm -rf ${shown}`
                )
                continue
              }
              copiesRemoved++
            }
            yield* fsTry(() => rmSync(r.dir, { recursive: true, force: true }))
            c.info`Removed all local-base managed data at ${r.dir}`
            const out: Record<string, unknown> = { removed: true, root: r.dir, readCopiesRemoved: copiesRemoved }
            if (copiesRemoved === 1) {
              c.info`Removed 1 private copy of this root's database left by an interrupted read.`
            } else if (copiesRemoved > 1) {
              c.info`Removed ${copiesRemoved} private copies of this root's database left by interrupted reads.`
            }
            for (const failure of copyFailures) c.info`${failure}`
            for (const reading of copies.reading) {
              c.info`A LocalBase command still reading this root has a private copy at ${shownPath(reading.path)}. It's left on purpose: that command removes it when it ends.`
            }
            const dir = backupsLeftBehind(r.dir)
            if (dir !== "") {
              c.info`Backups in ${dir} were left behind. They hold secrets. To delete them: rm -rf '${dir}'`
              out["backupsLeftBehind"] = dir
            }
            return out
          })
        )
    }
  ]
}

/** The default backup directory of a root when it holds anything, else "" (Go's backupsLeftBehind, backup.go). */
export const backupsLeftBehind = (rootDir: string): string => {
  const dir = defaultDir(rootDir)
  try {
    return readdirSync(dir).length === 0 ? "" : dir
  } catch {
    return ""
  }
}

const dryRun: Option = {
  name: "dry-run",
  bool: true,
  help: "Preview affected paths and service changes without modifying them"
}
const preview = (c: Ctx, action: "reset" | "uninstall") =>
  Effect.gen(function* () {
    if (c.bool("yes")) return yield* inputf("Choose either --dry-run or --yes.")
    const r = yield* root.open(yield* root.resolve(c.global.root))
    const uninstall = action === "uninstall"
    const service = (yield* hasEvidence(r)) ? (uninstall ? "remove" : "stop") : "none"
    const remove = uninstall ? [r.dir] : [r.db, ...Store.SIDECARS.map((s) => r.db + s)]
    const backups = backupsLeftBehind(r.dir)
    const copies = uninstall ? yield* Store.readCopies(r.dir) : undefined
    c.info`Preview only. Managed service action: ${service}.`
    c.info`${uninstall ? "Delete the entire root including models, logs, keys and settings" : "Replace the database including keys and settings with defaults, keeping model files"}: ${r.dir}`
    if (backups) c.info`Backups remain at ${backups}. They may contain secrets.`
    c.info`The executable and external client settings remain. Review local-base backup --dry-run first.`
    return {
      action,
      dryRun: true,
      root: r.dir,
      service,
      remove,
      recursive: uninstall,
      backupsLeftBehind: backups,
      privateCopiesToRemove: copies?.left.length ?? 0,
      activeCopiesRetained: copies?.reading.length ?? 0
    }
  })
