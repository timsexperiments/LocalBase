// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where the Go gateway's structured output depends on encoding/json and
 * regexp/syntax rather than on JSON Schema. Expected values come from running
 * the Go build (internal/structuredoutput and regexp.Compile) on each case.
 */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { decodeAnswer, marshalledLength } from "../../src/structuredoutput/json.ts"
import { goRegexpCompiles } from "../../src/structuredoutput/re2syntax.ts"
import { MAX_SCHEMA_BYTES, outcome, prepare } from "../../src/structuredoutput/schema.ts"
import { compareBytes } from "../../src/shared/order.ts"

const anySchema = { type: "object", properties: { p: {} }, required: ["p"], additionalProperties: false }
const check = (schema: unknown, content: string): string => {
  const r = prepare({ type: "json_schema", json_schema: { name: "n", schema } })
  if (Result.isFailure(r)) return r.failure.code
  return outcome({ choices: [{ finish_reason: "stop", message: { content } }] }, r.success!)
}

describe("reading the answer like json.Decoder", () => {
  test.each([
    [`{"p":1}`, "passed"],
    [` {"p":1} `, "passed"],
    [`{"p":1} ]garbage`, "passed"], // Decode reads one value; More() is false before ] or }
    [`{"p":1}}`, "passed"],
    [`{"p":1},`, "failed"],
    [`{"p":1}x`, "failed"],
    [`{"p":1e400}`, "passed"], // p allows anything
    [`{`, "failed"],
    [``, "failed"],
    [`{"p":${"[".repeat(9999)}${"]".repeat(9999)}}`, "passed"],
    [`{"p":${"[".repeat(10000)}${"]".repeat(10000)}}`, "failed"] // past encoding/json's 10,000 nesting limit
  ])("%s", (content, want) => {
    expect(check(anySchema, content)).toBe(want)
  })

  test("numbers out of float64 range are not numbers", () => {
    const schema = { ...anySchema, properties: { p: { type: "number" } } }
    expect(check(schema, `{"p":1e308}`)).toBe("passed")
    expect(check(schema, `{"p":1e400}`)).toBe("failed")
  })

  test("lone surrogates decode to U+FFFD", () => {
    const constSchema = { ...anySchema, properties: { p: { const: "\ud800" } } }
    expect(check(constSchema, `{"p":"\\udc00"}`)).toBe("passed")
    const short = { ...anySchema, properties: { p: { type: "string", maxLength: 1 } } }
    expect(check(short, `{"p":"\\ud800"}`)).toBe("passed")
    expect(check(short, `{"p":"😀"}`)).toBe("passed")
    expect(check(short, `{"p":"ab"}`)).toBe("failed")
  })

  test("decodeAnswer reports the first value", () => {
    expect(decodeAnswer(`[1,{"a":"]"}] }`)).toEqual({ ok: true, value: [1, { a: "]" }] })
    expect(decodeAnswer(`"x"`)).toEqual({ ok: true, value: "x" })
    expect(decodeAnswer(`true]`)).toEqual({ ok: true, value: true })
    expect(decodeAnswer(`truex`)).toEqual({ ok: false })
  })

  test("inherited property names are ordinary keys", () => {
    const schema = {
      ...anySchema,
      properties: { p: { type: "object", properties: {}, required: [], additionalProperties: false } }
    }
    expect(check(schema, `{"p":{}}`)).toBe("passed")
    expect(check(schema, `{"p":{"constructor":1}}`)).toBe("failed")
    expect(check(schema, `{"p":{"__proto__":1}}`)).toBe("failed")
  })
})

describe("the 256 KiB limit measures json.Marshal", () => {
  const padded = (description: string) => ({ ...anySchema, properties: { p: { description } } })
  const base = marshalledLength(padded(""), Infinity)

  test.each([
    ["a", 1],
    ["<", 6],
    [" ", 6],
    ["é", 2],
    ["\n", 2],
    ["\u0001", 6],
    ["\ud800", 3]
  ])("%j costs %d bytes", (ch, per) => {
    const n = Math.floor((MAX_SCHEMA_BYTES - base) / per)
    expect(check(padded(ch.repeat(n)), `{"p":1}`)).toBe("passed")
    expect(check(padded(ch.repeat(n + 1)), `{"p":1}`)).toBe("unsupported_json_schema")
  })
})

test("keys sort by UTF-8 bytes", () => {
  expect(["￿", "😀", "a", ""].sort(compareBytes)).toEqual(["a", "", "￿", "😀"])
})

describe("pattern compiles under Go's regexp", () => {
  // Patterns are outside the native subset, so the answer only decides the code.
  test.each([
    ["a+", true],
    ["(?i)abc", true],
    ["(?P<name>x)(?<other>y)", true],
    ["\\p{Greek}\\pL\\p{^Lu}[[:alpha:]\\d]", true],
    ["\\x{10FFFF}\\x41\\0\\12\\_", true],
    ["\\Qa*\\E*", true],
    ["(a{2}){500}", true],
    ["a{1000}", true],
    ["(", false],
    ["a)", false],
    ["a**", false],
    ["*a", false],
    ["\\1", false],
    ["(?=a)", false],
    ["(?<=a)", false],
    ["\\p{Old_Italic}", false],
    ["[z-a]", false],
    ["[[:foo:]]", false],
    ["\\x{110000}", false],
    ["\\C", false],
    ["\\q", false],
    ["a{1001}", false],
    ["(a{2}){501}", false],
    ["(?:a{1000}){3}", false],
    ["(".repeat(1001) + "a" + ")".repeat(1001), false], // nesting deeper than 1,000
    ["[a-z]{1000}[0-9]{1000}".repeat(1000), true],
    ["a{1000}".repeat(4000), false] // program too large
  ])("%#", (pattern, compiles) => {
    expect(goRegexpCompiles(pattern)).toBe(compiles)
    const schema = { ...anySchema, properties: { p: { type: "string", pattern } } }
    expect(check(schema, `{"p":"x"}`)).toBe(compiles ? "unsupported_json_schema" : "invalid_json_schema")
  })
})
