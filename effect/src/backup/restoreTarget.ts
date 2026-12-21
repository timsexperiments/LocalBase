// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore found at its target, and whether it may go there (internal/backup/restore_target.go). */
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join, sep } from "node:path"
import { defaultRootNote, home } from "../root/canonical.ts"
import { ownerState } from "../root/lock.ts"
import { open as openRoot, UnsafeRootError } from "../root/root.ts"
import * as Store from "../store/store.ts"
import { failure, messageOf, Refused, refuse } from "./errors.ts"
import type { Options } from "./options.ts"
import { ownedByMe, quote } from "./secrets.ts"

/**
 * REPLACEABLE is all a restore moves, here and on undo. It never changes, so a journal can't name anything
 * else. The database is first, and goes in last. Whatever belongs with a database moves with it, because a
 * -wal left beside another database is replayed into it, and nothing notices.
 */
export const REPLACEABLE: ReadonlyArray<string> = [
  "local-base.db",
  ...Store.SIDECARS.map((s) => "local-base.db" + s),
  "ui-access.json",
  "email-delivery.json",
  "credentials",
  "catalog.d",
  "backends.d",
  "voices"
]

/** What a restore found at its target. */
export interface TargetState {
  readonly newRoot: boolean
  hasData: boolean
  /** (tests) for the checks a stage makes */
  opts: Options
  /**
   * The file to read the root's database through, for a root being replaced. With liveErr, it couldn't be
   * read at all, which a root is often replaced because of, so this doesn't refuse.
   */
  liveDB?: string
  liveErr?: unknown
}

const lstat = (p: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(p)
  } catch {
    return undefined
  }
}

export const checkTarget = (target: string, replace: boolean) =>
  Effect.gen(function* () {
    const h = yield* home
    if (target === sep || (h !== "" && target === h)) return yield* refuse("Refusing to restore into %s.", target)
    let info: fs.Stats
    try {
      info = fs.lstatSync(target)
    } catch (e) {
      if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") {
        return { newRoot: true, hasData: false, opts: {} } as TargetState
      }
      return yield* failure(messageOf(e), e)
    }
    if (!info.isDirectory()) return yield* refuse("%s is not a directory.", target)
    let entries: Array<string>
    try {
      entries = fs.readdirSync(target)
    } catch (e) {
      return yield* failure(messageOf(e), e)
    }
    if (entries.length === 0) {
      if (!ownedByMe(info)) return yield* refuse("Refusing to use %s: another user owns it.", target)
      return { newRoot: true, hasData: false, opts: {} } as TargetState
    }
    // Before opening it: another user's root may not even be readable, and "can't read the marker" would
    // hide what is wrong.
    if (!ownedByMe(info)) {
      return yield* refuse(
        `Refusing to use %s: another user owns it. If it is yours, run: sudo chown -R "$(id -un)" '%s'. If you did not put it there, choose another directory.`,
        target,
        target
      )
    }
    const opened = yield* Effect.result(openRoot(target))
    if (opened._tag === "Failure") {
      const err = opened.failure
      if (err instanceof UnsafeRootError) return yield* new Refused({ why: err.message })
      // Not a root, or a copy of one. --replace doesn't change this: it isn't ours to replace.
      return yield* refuse(
        "%s holds something that is not this LocalBase root, so restore will not touch it: %v",
        target,
        err
      )
    }
    const r = opened.success
    const { state, owner, detail } = ownerState(r)
    switch (state) {
      case "active": {
        const pid = owner !== undefined ? ` (pid ${owner.pid})` : ""
        const note = yield* defaultRootNote(target)
        // `stop` only controls the service, and refuses a gateway started with serve.
        if (owner !== undefined && owner.serviceId === "") {
          return yield* refuse(
            "A gateway%s started with local-base serve is running on %s.%s Stop it where it is running, with Ctrl-C or by ending that process. The service commands don't control it.",
            pid,
            target,
            note
          )
        }
        // Restoring needs it stopped, so this names the command, and what else that does.
        return yield* refuse(
          "A gateway%s is running on %s.%s Stop it first: local-base --root %s stop. That also disables the service, until you run: local-base --root %s start",
          pid,
          target,
          note,
          quote(target),
          quote(target)
        )
      }
      case "missing":
      case "stale":
        break
      default:
        return yield* refuse("The gateway lock on %s can't be read, so a gateway may be running: %s", target, detail)
    }
    const s: TargetState = { newRoot: false, hasData: false, opts: {} }
    for (const name of REPLACEABLE) if (lstat(join(target, name)) !== undefined) s.hasData = true
    if (s.hasData && !replace) {
      return yield* refuse(
        "%s already holds a LocalBase root. To replace its settings, run this again with --replace. Its models stay, and its old files are kept.",
        target
      )
    }
    return s
  })

/** existingAncestor is the nearest directory that exists, for a target that doesn't yet. */
export const existingAncestor = (p: string): string => {
  for (;;) {
    try {
      if (fs.statSync(p).isDirectory()) return p
    } catch {
      // look further up
    }
    const parent = dirname(p)
    if (parent === p) return p
    p = parent
  }
}
