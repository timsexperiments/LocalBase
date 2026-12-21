// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/jsjson: jsjson_test.go, depth_test.go, trailing_test.go
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { indent, MAX_PARSE_DEPTH, number, parse, stringify, toFixed1 } from "../../src/jsjson/jsjson.ts"
import { REPO } from "../fixture.ts"

const ok = (doc: string) => {
  const r = parse(doc)
  if (Result.isFailure(r)) throw new Error(`${doc.slice(0, 40)}: ${r.failure.message}`)
  return r.success
}
const err = (doc: string) => {
  const r = parse(doc)
  return Result.isFailure(r) ? r.failure.message : undefined
}

// JSON.stringify(JSON.parse(input)) recorded from Bun.
test("golden", () => {
  const cases: Array<{ input: string; output: string }> = JSON.parse(
    readFileSync(join(REPO, "internal/jsjson/testdata/golden.json"), "utf8")
  )
  expect(cases.length).toBeGreaterThan(0)
  for (const c of cases) expect(stringify(ok(c.input))).toBe(c.output)
})

test("indent", () => {
  const v = ok(`{"a":[],"b":{},"c":[1,{"d":"x","e":[]}],"2":null,"f":1e21}`)
  expect(indent(v)).toBe(
    '{\n  "2": null,\n  "a": [],\n  "b": {},\n  "c": [\n    1,\n    {\n      "d": "x",\n      "e": []\n    }\n  ],\n  "f": 1e+21\n}'
  )
})

test("numbers and toFixed", () => {
  expect([0, -0, 1e21, 1e-7, 1.5, NaN, Infinity].map(number)).toEqual([
    "0",
    "0",
    "1e+21",
    "1e-7",
    "1.5",
    "null",
    "null"
  ])
  expect([0, 0.05, 0.25, 1.15, 12.34].map(toFixed1)).toEqual([0, 0.05, 0.25, 1.15, 12.34].map((x) => x.toFixed(1)))
})

describe("trailing data", () => {
  // A document is one value. Whatever follows it is refused unless it is whitespace.
  test.each([`{"a":1} garbage`, `{"a":1} }`, `[1,2] ]`, `{"a":1}x`, `{"a":1} {"b":2}`, `1 2`, `"s" ,`, `null null`])(
    "refused: %p",
    (input) => expect(err(input)).toBe("trailing data")
  )
  test.each([`{"a":1}`, '{"a":1}  \n\t\r\n', ` [1,2] `, `"s"`, `0`, `"a\\"]b"`, `{"a":"}"}`])("accepted: %p", (input) =>
    expect(err(input)).toBeUndefined()
  )
  test("a broken first value is its own error", () => {
    for (const input of [`[1,]`, `{"a"}`, `[`, `]`, `{"a":`, ``]) {
      expect(err(input)).toBeDefined()
      expect(err(input)).not.toBe("trailing data")
    }
  })
})

describe("depth", () => {
  const nested = (open: string, shut: string, depth: number) => open.repeat(depth) + shut.repeat(depth)
  const d = MAX_PARSE_DEPTH

  test("the limit is the stated one", () => expect(MAX_PARSE_DEPTH).toBe(1000))

  test.each([
    ["arrays", nested("[", "]", d)],
    ["objects", `{"a":`.repeat(d - 1) + "{}" + "}".repeat(d - 1)],
    ["mixed", `[{"a":`.repeat(d / 2 - 1) + "[{}]" + "}]".repeat(d / 2 - 1)]
  ])("nesting up to the limit parses: %s", (_name, doc) => {
    expect(stringify(ok(doc))).toBe(doc)
  })

  test.each([
    ["arrays", nested("[", "]", d + 1)],
    ["objects", `{"a":`.repeat(d) + "{}" + "}".repeat(d)],
    ["mixed", `[{"a":`.repeat(d / 2) + "[]" + "}]".repeat(d / 2)]
  ])("nesting past the limit is refused: %s", (_name, doc) => {
    expect(err(doc)).toBe("nested too deeply")
  })

  test("a document of nothing but nesting is refused", () => {
    expect(err("[".repeat(8 << 20))).toBeDefined()
    expect(err(`{"a":`.repeat((8 << 20) / 5))).toBeDefined()
  })

  test("wide isn't deep: siblings don't add up", () => {
    expect(err("[" + "[[]],".repeat(d * 2) + "[]]")).toBeUndefined()
  })

  // FuzzParse's seeds: whatever a parse accepts comes back the same when written and read again.
  test("round trips are stable", () => {
    for (const seed of [
      `null`,
      `true`,
      `1e400`,
      `-0`,
      `"a\\u0000b"`,
      `[]`,
      `{}`,
      `{"b":1,"a":2,"1":3}`,
      `[1,[2,[3,{"a":[]}]]]`,
      `{"a":{"a":{"a":1}}}`,
      `[`,
      `{"a":`,
      `]`,
      `{"a"}`,
      `[1,]`,
      `"\\ud800"`,
      nested("[", "]", d),
      nested("[", "]", d + 1),
      "[".repeat(4096)
    ]) {
      const r = parse(seed)
      if (Result.isFailure(r)) continue
      const once = stringify(r.success)
      const twice = stringify(ok(once))
      expect(twice).toBe(once)
    }
  })
})

// encoding/json reads a byte-order mark as an invalid character, so a document that starts with one is refused.
test("a leading byte-order mark is refused", () => {
  expect(Result.isFailure(parse(new Uint8Array([0xef, 0xbb, 0xbf, 0x31])))).toBe(true)
  expect(Result.isFailure(parse("\ufeff1"))).toBe(true)
  expect(parse(new Uint8Array([0x31]))).toEqual(Result.succeed(1))
})
