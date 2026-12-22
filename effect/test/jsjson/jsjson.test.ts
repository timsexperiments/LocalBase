// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { MAX_PARSE_DEPTH, parse } from "../../src/jsjson/jsjson.ts"

test.each([
  [`{"a":1}  \n\t\r\n`, { a: 1 }],
  [` [1,"a\\"]b","}"] `, [1, 'a"]b', "}"]]
])("parses %p", (input, want) => {
  expect(parse(input)).toEqual(Result.succeed(want))
})

test.each([`{"a":1} garbage`, `{"a":1} }`, `1 2`, `[1,]`, `{"a":`, ``])("refuses %p", (input) => {
  expect(Result.isFailure(parse(input))).toBe(true)
})

test("parses bytes", () => {
  expect(parse(new TextEncoder().encode("[1]"))).toEqual(Result.succeed([1]))
})

describe("nesting", () => {
  const arrays = (depth: number) => "[".repeat(depth) + "]".repeat(depth)

  test.each([
    ["up to the limit", arrays(MAX_PARSE_DEPTH), true],
    ["past it", arrays(MAX_PARSE_DEPTH + 1), false],
    ["of objects past it", `{"a":`.repeat(MAX_PARSE_DEPTH) + "{}" + "}".repeat(MAX_PARSE_DEPTH), false],
    ["of siblings", "[" + "[[]],".repeat(MAX_PARSE_DEPTH * 2) + "[]]", true],
    ["of brackets inside a string", JSON.stringify("[".repeat(MAX_PARSE_DEPTH + 1)), true],
    ["of nothing but open brackets", "[".repeat(8 << 20), false],
    ["behind an unterminated string", `"` + "\\".repeat(1 << 20), false]
  ])("%s", (_name, doc, accepted) => {
    expect(Result.isSuccess(parse(doc))).toBe(accepted)
  })
})
