// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The names a root keeps, and the points of the root module a test reaches into
 * (internal/root/files.go).
 */
import * as fs from "node:fs"

/** The marker that makes a directory a LocalBase root. */
export const MARKER_NAME = ".localbase-root.json"

/** Left in a root by a restore that did not finish (DESIGN §34.5). */
export const RESTORE_JOURNAL_NAME = ".restore-journal.json"

/** The points a test reaches into. `{}` is how the module runs. */
export interface Options {
  /** How a written marker is synced; safefile's fullSync (Go's (*os.File).Sync) by default. Throws on failure. */
  readonly sync?: (fd: number, path: string) => void
  /** This user's id; process.getuid by default. */
  readonly uid?: () => number
  /** Gives a file another owner; unset keeps the one it has. */
  readonly owner?: (path: string, uid: number) => number
  /** What closes a directory (a volume that refuses or ignores it); fs.chmodSync by default. Throws on failure. */
  readonly chmod?: (path: string, mode: number) => void
  /** Where the local accounts are listed; unset is /etc/passwd, /etc/group and /etc/nsswitch.conf. */
  readonly passwd?: string
  readonly group?: string
  readonly nsswitch?: string
}

export const currentUid = (o: Options): number => (o.uid ? o.uid() : (process.getuid?.() ?? -1))

export const ownerOf = (o: Options, path: string, uid: number): number => (o.owner ? o.owner(path, uid) : uid)

export const chmodDirectory = (o: Options, dir: string, mode: number): void =>
  o.chmod ? o.chmod(dir, mode) : fs.chmodSync(dir, mode)

export const etc = (path: string | undefined, def: string): string => (path !== undefined && path !== "" ? path : def)
