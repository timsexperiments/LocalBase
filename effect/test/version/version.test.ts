// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/version/version_test.go
import { expect, test } from "bun:test"
import * as V from "../../src/version/version.ts"

const vcs = { "vcs.revision": "0123456789abcdef", "vcs.time": "2026-11-02T10:00:00Z", "vcs.modified": "true" }

test.each([
  [
    "stamped wins over version control",
    "aaaa",
    "2026-01-01",
    vcs,
    { version: "1.2.3", commit: "aaaa", date: "2026-01-01", goVersion: "go1" }
  ],
  [
    "version control fills the gaps",
    "",
    "",
    vcs,
    { version: "1.2.3", commit: "0123456789abcdef", date: "2026-11-02T10:00:00Z", goVersion: "go1", modified: true }
  ],
  ["neither says unknown", "", "", {}, { version: "1.2.3", commit: "unknown", date: "unknown", goVersion: "go1" }]
] as const)("resolve: %s", (_name, commit, date, v, want) => {
  expect(V.resolve("1.2.3", commit, date, "go1", v)).toStrictEqual(want)
})

test("format", () => {
  const b: V.Build = { version: "1.2.3", commit: "0123456789abcdef", date: "2026-11-02", goVersion: "go1.26.0" }
  expect(V.format(b)).toBe("1.2.3 (commit 0123456789ab, 2026-11-02, go1.26.0)")
  expect(V.format({ ...b, modified: true })).toBe("1.2.3 (commit 0123456789ab+modified, 2026-11-02, go1.26.0)")
})

test("JSON has Go's keys, and modified only when true", () => {
  expect(JSON.stringify(V.resolve("1.2.3", "a", "d", "go1"))).toBe(
    `{"version":"1.2.3","commit":"a","date":"d","goVersion":"go1"}`
  )
})

// Only a stamped, unmodified build is a release.
test("releaseBuild", () => {
  const dirty = { "vcs.revision": "0123456789abcdef", "vcs.modified": "true" }
  expect(V.releaseBuildFor("", dirty)).toBe(false)
  expect(V.releaseBuildFor("", {})).toBe(false)
  expect(V.releaseBuildFor("0123456789abcdef", {})).toBe(true)
  expect(V.releaseBuildFor("0123456789abcdef", dirty)).toBe(true)
  // An unstamped test run is no release.
  expect(V.releaseBuild()).toBe(false)
  expect(V.get().commit).toBe("unknown")
  expect(V.Version).toBe("0.2.0")
})
