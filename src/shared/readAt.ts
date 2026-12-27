// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { closeSync, openSync, readSync } from "node:fs"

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

/** What f reads from the file, or orElse when it can't be opened or read. */
export const withFile = <A>(path: string, orElse: A, f: (fd: number) => A): A => {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return orElse
  }
  try {
    return f(fd)
  } catch {
    return orElse
  } finally {
    closeSync(fd)
  }
}
