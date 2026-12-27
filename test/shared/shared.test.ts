// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { joinHostPort, splitHostPort } from "../../src/shared/address.ts"
import { errorText } from "../../src/shared/errors.ts"
import { isObject } from "../../src/shared/guards.ts"
import { compareBytes } from "../../src/shared/order.ts"
import { rfc3339, rfc3339Local } from "../../src/shared/time.ts"

test.each([
  ["127.0.0.1:80", { host: "127.0.0.1", port: "80" }],
  ["[::1]:80", { host: "::1", port: "80" }],
  [":80", { host: "", port: "80" }],
  ["localhost", undefined],
  ["::1", undefined],
  ["[::1]", undefined],
  ["[::1:80", undefined],
  ["[::1]x:80", undefined]
])("splitHostPort(%p)", (input, want) => {
  expect(splitHostPort(input)).toEqual(want)
  if (want !== undefined) expect(joinHostPort(want.host, want.port)).toBe(input)
})

test.each([
  [new Error("boom"), "boom"],
  [{ _tag: "Refused", message: "no" }, "no"],
  ["text", "text"],
  [undefined, "undefined"]
])("errorText(%p)", (input, want) => expect(errorText(input)).toBe(want))

test.each([
  [{}, true],
  [[], false],
  [null, false],
  ["x", false]
])("isObject(%p)", (input, want) => expect(isObject(input)).toBe(want))

test("compareBytes orders by UTF-8 bytes, not UTF-16 units", () => {
  const strings = ["\u{1F600}", "\uFF21", "b", "a", "ab", ""]
  expect(strings.toSorted(compareBytes)).toEqual(
    strings.toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  )
})

test("rfc3339 drops the fraction, and the local form names the same second", () => {
  const time = Date.UTC(2026, 0, 2, 3, 4, 5, 678)
  expect(rfc3339(time)).toBe("2026-01-02T03:04:05Z")
  expect(Date.parse(rfc3339Local(time))).toBe(time - 678)
})
