// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Making a root private after the fact (internal/root/permissions.go). */
import * as fs from "node:fs"
import { join } from "node:path"

/**
 * Makes a root private: directories 0700, and no group or other access on any file, an owner's
 * execute bit kept. It leaves models/ and bin/ alone: they hold no secrets and can be large, and
 * bin/ keeps its packages' modes. It never follows a symlink, does nothing to what is already
 * tight, and never fails: fail hears about anything it could not change. It returns how many
 * entries it changed. The walk is filepath.WalkDir's: lexical order, each directory changed before
 * it is listed.
 */
export const tightenPermissions = (dir: string, fail: (path: string, err: unknown) => void): number => {
  // Windows roots are checked against the DACL on open. chmod cannot restrict a Windows ACL.
  if (process.platform === "win32") return 0
  let changed = 0
  const visit = (path: string, info: fs.Stats) => {
    if (info.isSymbolicLink()) return
    const isDir = info.isDirectory()
    const mode = info.mode & 0o777
    const want = isDir ? 0o700 : mode & ~0o077
    if (mode !== want) {
      try {
        fs.chmodSync(path, want)
        changed++
      } catch (e) {
        fail(path, e)
      }
    }
    if (!isDir) return
    let names: Array<string>
    try {
      names = fs.readdirSync(path).sort()
    } catch (e) {
      fail(path, e)
      return
    }
    for (const name of names) {
      const child = join(path, name)
      let childInfo: fs.Stats
      try {
        childInfo = fs.lstatSync(child)
      } catch (e) {
        fail(child, e)
        continue
      }
      if (path === dir && childInfo.isDirectory() && (name === "models" || name === "bin")) continue
      visit(child, childInfo)
    }
  }
  let rootInfo: fs.Stats
  try {
    rootInfo = fs.lstatSync(dir)
  } catch (e) {
    fail(dir, e)
    return changed
  }
  visit(dir, rootInfo)
  return changed
}
