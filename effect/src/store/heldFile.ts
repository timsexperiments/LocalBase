// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A process's locks on a file are cancelled when it closes any descriptor on that file, whatever
 * opened it (internal/store/held_file.go). A connection in write-ahead logging holds a shared lock on
 * the database for as long as it lives, which is how another process knows it's attached, and SQLite
 * thinks it still holds that lock, so it never takes it again. One `fs.openSync` and `closeSync` of
 * the database by this process would quietly end that. So while a store has the database open, every
 * raw read here shares one descriptor, which stays open until the last store on that file has closed.
 * Nothing outside this file and walFiles.ts opens a database: the store test reads the sources for it.
 */
import * as fs from "node:fs"

/** How many descriptors this adds for each database file, not each connection. */
export const HELD_DESCRIPTORS = 1

export interface HeldFile {
  readonly id: string
  readonly fd: number
  refs: number
}

/** By device and inode, since locks follow the file: a database put at the same path is another file. */
const heldFiles = new Map<string, HeldFile>()

/** How many files are held, for tests. */
export const heldCount = (): number => heldFiles.size

/** fileID: which file this is, whatever it's called ("dev:ino"). It throws as stat does. */
export const fileID = (path: string): string => {
  const st = fs.statSync(path, { bigint: true })
  return `${st.dev}:${st.ino}`
}

const tryFileID = (path: string): string | undefined => {
  try {
    return fileID(path)
  } catch {
    return undefined
  }
}

/**
 * Keeps a descriptor on the file at path, until letGo. Call it before the first connection. An
 * undefined result is a file that can't be opened: SQLite will say so.
 */
export const holdFile = (path: string): HeldFile | undefined => {
  const id = tryFileID(path)
  if (id === undefined) return undefined
  const h = heldFiles.get(id)
  if (h !== undefined) {
    h.refs++
    return h
  }
  let fd: number
  try {
    fd = fs.openSync(path, "r")
  } catch {
    return undefined
  }
  const held: HeldFile = { id, fd, refs: 1 }
  heldFiles.set(id, held)
  return held
}

/** Ends a hold. The last one closes the descriptor, so it comes after the connections have closed. */
export const letGo = (h: HeldFile | undefined): void => {
  if (h === undefined) return
  h.refs--
  if (h.refs === 0) {
    heldFiles.delete(h.id)
    try {
      fs.closeSync(h.fd) // only read
    } catch {
      // nothing was written
    }
  }
}

/**
 * HoldFile, for a caller that opens a database its own way, as a store does for itself: call it
 * before the first connection, and the result after the last has closed. It can be called more than
 * once.
 */
export const holdFileFor = (path: string): (() => void) => {
  const h = holdFile(path)
  let done = false
  return () => {
    if (!done) {
      done = true
      letGo(h)
    }
  }
}

/** Reads at most len bytes at position from fd; fewer at the end of the file. */
export const readAt = (fd: number, len: number, position: number): Uint8Array => {
  const buf = new Uint8Array(len)
  let off = 0
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, position + off)
    if (n === 0) break
    off += n
  }
  return buf.subarray(0, off)
}

/**
 * Gives read the file at path, through the held descriptor if a store has it open. read mustn't close
 * it. With no store holding the file, this process has no connection of a store on it, so a
 * descriptor of its own is safe to close. It throws as the open or the read does.
 */
export const readFile = <A>(path: string, read: (fd: number, size: number) => A): A => {
  const id = tryFileID(path)
  const h = id === undefined ? undefined : heldFiles.get(id)
  if (h !== undefined) return read(h.fd, Number(fs.fstatSync(h.fd).size))
  const fd = fs.openSync(path, "r")
  try {
    return read(fd, Number(fs.fstatSync(fd).size))
  } finally {
    fs.closeSync(fd) // only read
  }
}
