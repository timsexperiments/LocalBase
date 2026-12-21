// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/collate/collate_test.go
import { expect, test } from "bun:test"
import { compare, fold, ORDER } from "../../src/collate/collate.ts"

// Expected orders come from Bun's localeCompare.
test.each([
  ["ab", "a-b", 1],
  ["a b", "ab", -1],
  ["a_b", "ab", -1],
  ["a", "A", -1],
  ["A", "b", -1],
  [`{"kind":"email-domain"}`, `{"kind":"email"}`, -1],
  ["x1", "xa", -1],
  ["abc", "ab", 1]
] as const)("compare(%p, %p) has sign %p", (a, b, want) => {
  expect(Math.sign(compare(a, b))).toBe(want)
})

test("ASCII sorts in the root order", () => {
  const shuffled = ORDER.split("").sort()
  expect(shuffled.sort(compare).join("")).toBe(ORDER)
})

test("fold ignores case", () => {
  expect(fold("abc", "ABC")).toBe(0)
  expect(compare("abc", "ABC")).toBeLessThan(0)
})
