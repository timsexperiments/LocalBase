// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Lines over a descriptor, read synchronously, for the tests' second process and its parent. */
import * as fs from "node:fs"

/** One line from a descriptor; undefined at its end. */
export const readLine = (fd: number): string | undefined => {
  const bytes: Array<number> = []
  const one = new Uint8Array(1)
  for (;;) {
    const n = fs.readSync(fd, one, 0, 1, null)
    if (n === 0) return bytes.length === 0 ? undefined : new TextDecoder().decode(new Uint8Array(bytes))
    if (one[0] === 10) return new TextDecoder().decode(new Uint8Array(bytes))
    bytes.push(one[0] ?? 0)
  }
}
