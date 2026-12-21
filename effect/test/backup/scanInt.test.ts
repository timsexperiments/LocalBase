// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { scanInt } from "../../src/backup/db.ts"

const prefix = `sql: Scan error on column index 0, name "version": `

test.each([
  [3, { value: 3 }],
  [3n, { value: 3 }],
  ["12", { value: 12 }],
  ["+12", { value: 12 }],
  ["-4", { value: -4 }],
  [new TextEncoder().encode("7"), { value: 7 }],
  [5.0, { value: 5 }],
  [null, { err: prefix + "converting NULL to int is unsupported" }],
  ["abc", { err: prefix + `converting driver.Value type string ("abc") to a int: invalid syntax` }],
  [" 1", { err: prefix + `converting driver.Value type string (" 1") to a int: invalid syntax` }],
  [5.5, { err: prefix + `converting driver.Value type float64 ("5.5") to a int: invalid syntax` }],
  [1e-7, { err: prefix + `converting driver.Value type float64 ("1e-07") to a int: invalid syntax` }],
  [
    1e19,
    { err: prefix + `converting driver.Value type float64 ("10000000000000000000") to a int: value out of range` }
  ],
  [
    "9223372036854775808",
    {
      err: prefix + `converting driver.Value type string ("9223372036854775808") to a int: value out of range`
    }
  ]
] as const)("scanInt(%p) is Go's Scan into an int", (v, want) => {
  expect(scanInt(v, "version")).toEqual(want)
})
