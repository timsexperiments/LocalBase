// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { wellFormed } from "../../src/structuredoutput/json.ts"
import { MAX_SCHEMA_BYTES, outcome, prepare } from "../../src/structuredoutput/schema.ts"

const anySchema = { type: "object", properties: { p: {} }, required: ["p"], additionalProperties: false }
const check = (schema: unknown, content: string): string => {
  const r = prepare({ type: "json_schema", json_schema: { name: "n", schema } })
  if (Result.isFailure(r)) return r.failure.code
  return outcome({ choices: [{ finish_reason: "stop", message: { content } }] }, r.success!)
}

describe("the answer must be one JSON document", () => {
  test.each([
    [`{"p":1}`, "passed"],
    [` {"p":1} `, "passed"],
    [`{"p":1}}`, "failed"],
    [`{"p":1}x`, "failed"],
    [`{`, "failed"],
    [``, "failed"]
  ])("%s", (content, want) => {
    expect(check(anySchema, content)).toBe(want)
  })

  test("a number out of range is not a number", () => {
    const schema = { ...anySchema, properties: { p: { type: "number" } } }
    expect(check(schema, `{"p":1e308}`)).toBe("passed")
    expect(check(schema, `{"p":1e400}`)).toBe("failed")
  })

  test("string length counts characters, not UTF-16 units", () => {
    const schema = { ...anySchema, properties: { p: { type: "string", maxLength: 1 } } }
    expect(check(schema, `{"p":"😀"}`)).toBe("passed")
    expect(check(schema, `{"p":"ab"}`)).toBe("failed")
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

test("the schema size limit counts serialized bytes", () => {
  const padded = (description: string) => ({ ...anySchema, properties: { p: { description } } })
  const room = Math.floor((MAX_SCHEMA_BYTES - Buffer.byteLength(JSON.stringify(padded("")))) / 2)
  expect(check(padded("é".repeat(room)), `{"p":1}`)).toBe("passed")
  expect(check(padded("é".repeat(room + 1)), `{"p":1}`)).toBe("unsupported_json_schema")
})

test("lone surrogates are replaced in every string and key", () => {
  expect(wellFormed({ "a\ud800": ["\udc00", "😀"] })).toEqual({ "a\ufffd": ["\ufffd", "😀"] })
})

// Patterns are outside the native subset, so compiling only decides the code.
test.each([
  ["a+", "unsupported_json_schema"],
  ["(", "invalid_json_schema"],
  ["a**", "invalid_json_schema"]
])("a schema with pattern %s is %s", (pattern, code) => {
  expect(check({ ...anySchema, properties: { p: { type: "string", pattern } } }, `{"p":"x"}`)).toBe(code)
})
