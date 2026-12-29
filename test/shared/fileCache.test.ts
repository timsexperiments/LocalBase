// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { perFile } from "../../src/shared/fileCache.ts"
import { tempDir } from "../tempDirs.ts"

test("a file is read once, until it changes, also when its size and time stay the same", () => {
  let reads = 0
  const read = perFile(
    (path) => {
      reads++
      try {
        return readFileSync(path, "utf8")
      } catch {
        return ""
      }
    },
    (text) => text !== ""
  )
  const path = join(tempDir(), "f")
  const put = (text: string, to = path) => {
    writeFileSync(to, text)
    utimesSync(to, 1000, 1000)
  }
  const twice = () => [read(path), read(path), reads]
  expect(twice()).toEqual(["", "", 2])
  put("one")
  expect(twice()).toEqual(["one", "one", 3])
  put("two", `${path}.new`)
  renameSync(`${path}.new`, path)
  expect(twice()).toEqual(["two", "two", 4])
  rmSync(path)
  expect(read(path)).toBe("")
})
