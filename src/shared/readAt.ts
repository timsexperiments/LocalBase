// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"

/** Reads up to n bytes at pos; fewer at the end of the file. */
export const readAt = (fd: number, n: number, pos: number): Uint8Array => {
  const buf = new Uint8Array(n)
  let got = 0
  while (got < n) {
    const k = readSync(fd, buf, got, n - got, pos + got)
    if (k === 0) break
    got += k
  }
  return buf.subarray(0, got)
}

/** What f reads from the file, or orElse when it can't be opened or read, or isn't a regular file. */
export const withFile = <A>(path: string, orElse: A, f: (fd: number) => A): A => {
  let fd: number
  try {
    // Without O_NONBLOCK, opening a named pipe waits for somebody to write to it. Windows has neither.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  } catch {
    return orElse
  }
  try {
    return fstatSync(fd).isFile() ? f(fd) : orElse
  } catch {
    return orElse
  } finally {
    closeSync(fd)
  }
}
