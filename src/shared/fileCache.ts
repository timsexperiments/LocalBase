// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What was read from a file, kept while the file is the same. */
import { statSync } from "node:fs"

const MOST = 256

/** `read`, asked again for a path only once its file has changed. What isn't worth keeping is read each time. */
export const perFile = <A>(read: (path: string) => A, keep: (value: A) => boolean) => {
  const known = new Map<string, { readonly file: string; readonly value: A }>()
  return (path: string): A => {
    let file: string
    try {
      const { dev, ino, size, mtimeMs, ctimeMs } = statSync(path)
      file = [dev, ino, size, mtimeMs, ctimeMs].join(":")
    } catch {
      known.delete(path)
      return read(path)
    }
    const before = known.get(path)
    if (before?.file === file) return before.value
    known.delete(path)
    const value = read(path)
    if (keep(value)) {
      if (known.size >= MOST) known.delete(known.keys().next().value!)
      known.set(path, { file, value })
    }
    return value
  }
}
