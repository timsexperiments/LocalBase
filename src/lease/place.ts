// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Locks that a kill can't leave half made. A lock is a directory with a record of its owner in it. It gets its name in
 * one step with the record inside, and loses the name in one step, so it always says who holds it.
 */
import * as fs from "node:fs"
import { basename, dirname, join } from "node:path"

const errno = (e: unknown): string =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : ""

const quietly = (f: () => void): void => {
  try {
    f()
  } catch {
    // left where it is
  }
}

/**
 * Gives a finished directory the lock's name. False if the lock is taken. One that is empty has no owner: an older
 * version was killed there. The rename replaces it, and on Windows, where it can't, it is removed first.
 */
export const place = (candidate: string, lock: string): boolean => {
  if (process.platform === "win32") quietly(() => fs.rmdirSync(lock))
  try {
    fs.renameSync(candidate, lock)
    return true
  } catch (e) {
    const code = errno(e)
    if (["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(code) || (code === "EPERM" && fs.existsSync(lock))) return false
    throw e
  }
}

/** Takes the lock's name from its directory, which the caller holds, and then removes it. */
export const release = (lock: string, id: string): void => {
  const gone = `${lock}.${id}.released`
  fs.renameSync(lock, gone)
  quietly(() => fs.rmSync(gone, { recursive: true, force: true }))
}

/**
 * Takes the lock's name from a directory whose owner, `id`, is known to be dead. It stays under a name made from that
 * id, and a rename can't replace a directory that isn't empty. So of several processes that saw the same dead owner
 * only one succeeds, and none can take away the lock of whoever came next.
 */
export const takeAway = (lock: string, id: string): boolean => {
  const gone = `${lock}.${id}.abandoned`
  try {
    fs.renameSync(lock, gone)
  } catch {
    return false
  }
  quietly(() => fs.utimesSync(gone, new Date(), new Date()))
  return true
}

const LEFT = /\.(released|abandoned|candidate)$/
const KEPT_MS = 24 * 3600 * 1000

/** Removes what kills left beside a lock more than a day ago. */
export const sweep = (lock: string): void =>
  quietly(() => {
    const dir = dirname(lock)
    for (const name of fs.readdirSync(dir)) {
      const path = join(dir, name)
      if (!name.startsWith(basename(lock) + ".") || !LEFT.test(name)) continue
      quietly(() => {
        if (Date.now() - fs.statSync(path).mtimeMs > KEPT_MS) fs.rmSync(path, { recursive: true, force: true })
      })
    }
  })

/** What tells one directory without an owner's record from the next, or undefined if it isn't there. */
export const directoryId = (path: string): string | undefined => {
  try {
    const { ino, mtimeMs } = fs.statSync(path)
    return `unowned-${ino}-${Math.trunc(mtimeMs)}`
  } catch {
    return undefined
  }
}

export const isEmptyDir = (path: string): boolean => {
  try {
    return fs.readdirSync(path).length === 0
  } catch {
    return false
  }
}
