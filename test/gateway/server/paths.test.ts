// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How paths are unescaped, and which accept errors the listener survives. */
import { expect, test } from "bun:test"
import { modelIdFromPath } from "../../../src/gateway/audit.ts"
import { temporaryAcceptError } from "../../../src/gateway/listener.ts"
import { pathUnescape } from "../../../src/gateway/mux.ts"

test.each([
  ["org%2Fm", "org/m"],
  ["a+b%20c", "a+b c"],
  ["%zz", undefined],
  ["50%", undefined]
])("unescaping %s", (raw, want) => {
  expect(pathUnescape(raw)).toBe(want)
})

test.each([
  ["/_localbase/models/org%2Fm/unload", "/unload", "org/m"],
  ["/_localbase/models/bad%zz/unload", "/unload", ""],
  ["/_localbase/models/m%ff/placement", "/placement", "m�"]
])("the audit line names the model of %s", (path, suffix, want) => {
  expect(modelIdFromPath(path, suffix)).toBe(want)
})

// Out of files or buffers passes; anything else ends the gateway rather than leaving it deaf.
test.each([
  ["EMFILE", true],
  ["ENFILE", true],
  ["ECONNABORTED", true],
  ["ECONNRESET", true],
  ["EINTR", true],
  ["EBADF", false],
  ["EINVAL", false],
  [undefined, false]
])("an accept error with code %s is temporary: %p", (code, want) => {
  const err = Object.assign(new Error("accept"), code === undefined ? {} : { code })
  expect(temporaryAcceptError(err)).toBe(want)
})
