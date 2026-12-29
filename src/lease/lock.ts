// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A lock the operating system holds for this process and drops when the process ends, however it ends. So nothing is
 * ever left behind, and nobody has to judge whether an owner is alive. SQLite takes it, on a file of its own that
 * stays empty: Bun has no other call for one that works on macOS, Linux and Windows. A process that this one starts
 * doesn't inherit it, a paused one keeps it, and containers that share the file see each other's.
 *
 * On macOS and Linux, a process that closes a lock's file loses the lock. SQLite takes care of that for its own
 * connections, so nothing else here may open one.
 */
import { constants, Database } from "bun:sqlite"
import * as fs from "node:fs"
import { pathToFileURL } from "node:url"

/** The locks this process holds. Without a reference to it, a lock would end when its memory is cleaned up. */
const mine = new Map<string, Database>()

/** A lock that this disk, or its state, doesn't allow. */
export class LockUnavailable extends Error {}

const problem = (path: string, code: string, e: unknown): LockUnavailable => {
  if (code.startsWith("SQLITE_READONLY") || ["EROFS", "EACCES", "EPERM"].includes(code))
    return new LockUnavailable(
      `${path} can't be written, and LocalBase needs that to keep two programs apart. Its disk may be read-only, or the file protected or another user's.`
    )
  if (code === "SQLITE_FULL" || code === "SQLITE_IOERR_WRITE" || code === "ENOSPC")
    return new LockUnavailable(`There is no room left to lock ${path}. Free some disk space, then try again.`)
  if (code.startsWith("SQLITE_IOERR"))
    return new LockUnavailable(
      `The disk that holds ${path} can't lock files, and LocalBase needs that to keep two programs apart. Use a folder on another disk.`
    )
  return new LockUnavailable(`${path} can't be locked: ${e instanceof Error ? e.message : String(e)}.`)
}

/**
 * Lets this account write its own lock file again, whatever took that away. Whether it can be written. This changes
 * the mode without opening the file, so a lock this process holds stays.
 */
const writable = (path: string): boolean => {
  try {
    const { mode, uid } = fs.statSync(path)
    if ((mode & 0o600) !== 0o600 && uid === process.getuid?.()) fs.chmodSync(path, 0o600)
    fs.accessSync(path, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Opens the lock's file and runs the statements: the connection, or undefined if another holds the lock. */
const attempt = (path: string, ...statements: ReadonlyArray<string>): Database | undefined => {
  // macOS would otherwise choose a kind of lock that a kill leaves behind on some disks.
  const vfs = { darwin: "?vfs=unix-posix", linux: "?vfs=unix" }[process.platform as string] ?? ""
  let db: Database | undefined
  try {
    const flags = constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_URI
    db = new Database(pathToFileURL(path).href + vfs, flags)
    // Nothing is ever committed. The journal stays in memory, so that a lock needs no other file, nor room for one.
    for (const s of ["PRAGMA busy_timeout = 0", "PRAGMA journal_mode = MEMORY", ...statements]) db.run(s)
    return db
  } catch (e) {
    db?.close()
    const code = e instanceof Error && "code" in e ? String(e.code) : ""
    if (code.startsWith("SQLITE_BUSY")) return undefined
    throw problem(path, code, e)
  }
}

/** Whether this process holds the lock. */
export const holds = (path: string): boolean => mine.has(path)

/** Takes the lock if nobody has it, this process included. Throws {@link LockUnavailable} if the disk can't. */
export const tryLock = (path: string): boolean => {
  if (mine.has(path)) return false
  try {
    // Private from its first moment. It is never opened this way once it exists, since this process may hold it.
    if (!fs.existsSync(path)) fs.closeSync(fs.openSync(path, "a", 0o600))
  } catch (e) {
    throw problem(path, e instanceof Error && "code" in e ? String(e.code) : "", e)
  }
  writable(path)
  // A file that can't be written gets a shared lock from BEGIN EXCLUSIVE, which many can have. The change, never
  // committed, fails there.
  const db = attempt(path, "BEGIN EXCLUSIVE", "PRAGMA user_version = 0")
  if (db === undefined) return false
  mine.set(path, db)
  return true
}

export const unlock = (path: string): void => {
  const db = mine.get(path)
  mine.delete(path)
  db?.close()
}

/** Whether any process holds the lock. What can't be told counts as held. */
export const isLocked = (path: string): boolean => {
  if (mine.has(path)) return true
  if (!fs.existsSync(path)) return false
  if (!writable(path)) return true
  try {
    const db = attempt(path, "SELECT 1 FROM sqlite_master")
    db?.close()
    return db === undefined
  } catch {
    return true
  }
}

/**
 * The owner of a lock of an older version, which was a folder with `owner.json` in it: undefined if there is none or
 * its owner is certainly dead, and 0 if it doesn't say. Another program can have a dead one's process id, so `is` says
 * whether a command line could be the owner's.
 */
export const olderOwner = (dir: string, is: (pid: number) => boolean = () => true): number | undefined => {
  try {
    if (!fs.statSync(dir).isDirectory()) return undefined
  } catch {
    return undefined
  }
  let pid = 0
  try {
    const read: unknown = JSON.parse(fs.readFileSync(`${dir}/owner.json`, "utf8"))
    if (typeof read === "object" && read !== null && "pid" in read && typeof read.pid === "number") pid = read.pid
  } catch {
    // It may be made or removed at this moment.
  }
  return pid > 0 && (presence(pid) === 0 || !is(pid)) ? undefined : Math.max(pid, 0)
}

/** Removes the lock of an older version if its owner is dead. */
export const clearOlder = (dir: string, is?: (pid: number) => boolean): void => {
  if (!fs.existsSync(dir) || olderOwner(dir, is) !== undefined) return
  const aside = `${dir}.${process.pid}`
  try {
    fs.renameSync(dir, aside)
    // An older command may have put its own there since the look above.
    if (olderOwner(aside, is) === undefined) fs.rmSync(aside, { recursive: true, force: true })
    else fs.renameSync(aside, dir)
  } catch {
    // its owner is as dead the next time
  }
}

/**
 * 1 present, 0 absent, -1 unknown (EPERM). The pid is cut to kill(2)'s 32-bit pid_t first; process.kill
 * refuses a pid outside that range instead of asking.
 */
export const presence = (pid: number): 1 | 0 | -1 => {
  try {
    process.kill(pid | 0, 0)
    return 1
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "ESRCH" ? 0 : -1
  }
}
