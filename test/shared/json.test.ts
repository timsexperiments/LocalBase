// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import {
  MAX_PARSE_DEPTH,
  marshal,
  marshalSorted,
  parse,
  rawJSON,
  stringifyOrdered,
  struct
} from "../../src/shared/json.ts"

test("sorted JSON normalizes values and keeps special keys as data", () => {
  const value = { z: [5n, "\ud800", "<&>\u2028"], a: { ["__proto__"]: true, "\ud800": 1 } }
  expect(marshalSorted(value)).toBe(
    '{"a":{"__proto__":true,"\ufffd":1},"z":[5,"\ufffd","\\u003c\\u0026\\u003e\\u2028"]}'
  )
})

test("each writer orders keys its own way", () => {
  const value = { b: struct({ z: 1, a: 2 }), a: { "9": 1, "10": 2 }, c: rawJSON(`{"y":1,"x":2}`), d: undefined }
  expect(marshal(value)).toBe('{"b":{"z":1,"a":2},"a":{"9":1,"10":2},"c":{"y":1,"x":2}}')
  expect(stringifyOrdered(value)).toBe('{"a":{"10":2,"9":1},"b":{"z":1,"a":2},"c":{"y":1,"x":2}}')
  expect(marshalSorted({ b: 1, a: { d: 1, c: 2 } })).toBe('{"a":{"c":2,"d":1},"b":1}')
})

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
    [
      "behind a long string",
      JSON.stringify(["x".repeat(4 << 20)]).slice(0, -1) + "," + arrays(MAX_PARSE_DEPTH) + "]",
      false
    ],
    ["behind an unterminated string", `"` + "\\".repeat(1 << 20), false]
  ])("%s", (_name, doc, accepted) => {
    expect(Result.isSuccess(parse(doc))).toBe(accepted)
  })
})
