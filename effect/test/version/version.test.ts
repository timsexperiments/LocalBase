// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import pkg from "../../package.json"
import * as V from "../../src/version/version.ts"

test("format shortens the commit", () => {
  const b: V.Build = { version: "1.2.3", commit: "0123456789abcdef", date: "2026-11-02", runtime: "bun1.4.2" }
  expect(V.format(b)).toBe("1.2.3 (commit 0123456789ab, 2026-11-02, bun1.4.2)")
})

test("an unstamped build takes package.json's version and is no release", () => {
  expect(V.get()).toEqual({ version: pkg.version, commit: "unknown", date: "unknown", runtime: `bun${Bun.version}` })
  expect(V.releaseBuild()).toBe(false)
})
