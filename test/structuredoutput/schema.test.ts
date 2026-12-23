// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which answer schemas are accepted, and checking an answer against one, whatever a client sends. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import {
  type JsonObject,
  MAX_SCHEMA_BYTES,
  MAX_VALIDATION_DEPTH,
  MAX_VALIDATION_STEPS,
  outcome,
  prepare,
  validateSchema
} from "../../src/structuredoutput/schema.ts"

const UNSUPPORTED = "unsupported_json_schema"
const INVALID = "invalid_json_schema"

/** An object of exactly these properties, all required. */
const object = (properties: JsonObject): JsonObject => ({
  ...{ type: "object", properties, required: Object.keys(properties), additionalProperties: false }
})
/** Such an object whose one property is `p`. */
const schemaOf = (p: unknown, $defs: JsonObject = {}): JsonObject => ({ ...object({ p }), $defs })
const ref = (name: string) => ({ $ref: `#/$defs/${name}` })
const listOf = (items: unknown) => ({ type: "array", items })
const [INTEGER, STRING] = [{ type: "integer" }, { type: "string" }]
const recursiveList = schemaOf(ref("a"), { a: listOf(ref("a")) })

const prepared = (schema: unknown) => prepare({ type: "json_schema", json_schema: { name: "n", schema } })

/** What a client gets when the model answers `content`: the refusal's code, or how the answer did. */
const answered = (schema: unknown, content: string): string => {
  const accepted = prepared(schema)
  if (Result.isFailure(accepted)) return accepted.failure.code
  return outcome({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] }, accepted.success!)
}

describe("an answer", () => {
  const number = schemaOf({ type: "number" })
  const oneCharacter = schemaOf({ type: "string", maxLength: 1 })
  const empty = schemaOf(object({}))
  const tree = schemaOf(ref("a"), { a: object({ next: { anyOf: [ref("a"), { type: "null" }] } }) })

  test.each<[string, JsonObject, string, string]>([
    ["one document", schemaOf({}), ` {"p":1} `, "passed"],
    ["a document and more", schemaOf({}), `{"p":1}}`, "failed"],
    ["half a document", schemaOf({}), "{", "failed"],
    ["nothing", schemaOf({}), "", "failed"],
    ["the largest number", number, `{"p":1e308}`, "passed"],
    ["a number out of range", number, `{"p":1e400}`, "failed"],
    ["one character of two units", oneCharacter, `{"p":"😀"}`, "passed"],
    ["two characters", oneCharacter, `{"p":"ab"}`, "failed"],
    ["an inherited name", empty, `{"p":{"constructor":1}}`, "failed"],
    ["the prototype's name", empty, `{"p":{"__proto__":1}}`, "failed"],
    ["too small a number", schemaOf({ type: "integer", minimum: 1 }), `{"p":0}`, "failed"],
    ["a tree", tree, `{"p":{"next":{"next":null}}}`, "passed"],
    ["a wrong tree", tree, `{"p":{"next":{"next":1}}}`, "failed"],
    ["nested lists", recursiveList, `{"p":[[],[[]]]}`, "passed"],
    ["wrong nested lists", recursiveList, `{"p":[[],[1]]}`, "failed"]
  ])("that is %s", (_, schema, content, result) => {
    expect(answered(schema, content)).toBe(result)
  })
})

describe("a schema", () => {
  const definitions = { ...object({ p: { $ref: "#/definitions/a" } }), definitions: { a: { $ref: "#/definitions/a" } } }

  test.each<[string, unknown]>([
    ["itself", schemaOf(ref("a"), { a: ref("a") })],
    ["itself through two others", schemaOf(ref("a"), { a: ref("b"), b: ref("c"), c: ref("a") })],
    ["itself as the first alternative", schemaOf(ref("a"), { a: { anyOf: [ref("a"), INTEGER] } })],
    ["itself as a nested alternative", schemaOf(ref("a"), { a: { anyOf: [INTEGER, { anyOf: [STRING, ref("a")] }] } })],
    ["itself under a list", schemaOf(listOf(ref("a")), { a: ref("a") })],
    ["itself where nothing reaches", schemaOf(INTEGER, { a: ref("a") })],
    ["itself in definitions", definitions]
  ])("that refers to %s, reading nothing, is refused", (_, schema) => {
    const refused = prepared(schema)
    expect(Result.isFailure(refused) && refused.failure).toMatchObject({ code: UNSUPPORTED })
    expect(Result.isFailure(refused) && refused.failure.message).toContain("loop")
  })

  /** Twice the alternatives at each level, in a few hundred bytes. */
  const doubling = (levels: number): JsonObject => {
    const definitions: Record<string, unknown> = { [`a${levels + 1}`]: STRING }
    for (let i = 1; i <= levels; i++) definitions[`a${i}`] = { anyOf: [ref(`a${i + 1}`), ref(`a${i + 1}`)] }
    return definitions
  }
  const alternatives = (count: number) => schemaOf({ anyOf: Array(count).fill(STRING) })

  test.each<[string, unknown, boolean]>([
    ["1024 alternatives", alternatives(1024), true],
    ["1025 alternatives", alternatives(1025), false],
    ["1024 ways in 10 levels", schemaOf(ref("a1"), doubling(10)), true],
    ["2048 ways in 11 levels", schemaOf(ref("a1"), doubling(11)), false],
    ["more ways than a number holds", schemaOf(ref("a1"), doubling(70)), false],
    ["2048 ways under a property", schemaOf(ref("o"), { o: object({ q: ref("a1") }), ...doubling(11) }), false]
  ])("with %s is accepted only within the limit, at once", (_, schema, accepted) => {
    const began = performance.now()
    expect(answered(schema, `{"p":"x"}`)).toBe(accepted ? "passed" : UNSUPPORTED)
    expect(performance.now() - began).toBeLessThan(10_000)
  })

  const nestedLists = (levels: number) => {
    let inner: unknown = STRING
    for (let i = 0; i < levels; i++) inner = listOf(inner)
    return inner
  }
  const properties = (count: number) =>
    object(Object.fromEntries(Array.from({ length: count }, (_, i) => [`q${i}`, STRING])))
  const objects = (count: number, each: number) => ({
    ...schemaOf(STRING),
    $defs: Object.fromEntries(Array.from({ length: count }, (_, i) => [`o${i}`, properties(each)]))
  })

  test.each<[string, unknown, boolean]>([
    ["10 levels", schemaOf(nestedLists(8)), true],
    ["11 levels", schemaOf(nestedLists(9)), false],
    ["1000 properties in an object", objects(1, 1000), true],
    ["1001 properties in an object", objects(1, 1001), false],
    ["5000 properties", objects(5, 999), true],
    ["5001 properties", objects(6, 834), false],
    ["a reference to another document", schemaOf({ $ref: "https://example.com/schema" }), false]
  ])("of %s is accepted only within the limit", (_, schema, accepted) => {
    expect(Result.isSuccess(prepared(schema))).toBe(accepted)
  })

  test("may take so many bytes, counted as they are sent", () => {
    const padded = (description: string) => schemaOf({ description })
    const room = Math.floor((MAX_SCHEMA_BYTES - Buffer.byteLength(JSON.stringify(padded("")))) / 2)
    expect(answered(padded("é".repeat(room)), `{"p":1}`)).toBe("passed")
    expect(answered(padded("é".repeat(room + 1)), `{"p":1}`)).toBe(UNSUPPORTED)
  })

  test.each<[unknown, string]>([
    [schemaOf({ type: "string", pattern: "a+" }), UNSUPPORTED],
    [schemaOf({ type: "string", pattern: "a**" }), INVALID],
    [{ ...schemaOf(STRING), additionalProperties: true }, UNSUPPORTED],
    [listOf(STRING), UNSUPPORTED],
    [{ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }, UNSUPPORTED],
    [{ type: "object", foo: 1 }, INVALID],
    [{ type: "strng" }, INVALID],
    [{ ...object({}), required: ["missing"] }, INVALID],
    [{ type: "object", $defs: { $ref: "x" } }, INVALID],
    [{ type: "object", properties: { $ref: STRING } }, UNSUPPORTED]
  ])("%j is refused as %s", (schema, code) => {
    expect(answered(schema, "{}")).toBe(code)
  })

  test.each([undefined, { type: "json_object" }, "json_schema"])("is not looked for in the format %j", (format) => {
    expect(prepare(format)).toEqual(Result.succeed(undefined))
  })
})

describe("checking an answer is bounded", () => {
  const valid = (schema: JsonObject, p: unknown) => validateSchema(schema, schema, { p })
  const nested = (levels: number, wrap: (inner: unknown) => unknown, core: unknown) => {
    let value = core
    for (let i = 0; i < levels; i++) value = wrap(value)
    return value
  }
  const lists = (levels: number) => nested(levels, (inner) => [inner], [])

  test("in depth, whichever way each step goes", () => {
    expect(valid(recursiveList, lists(MAX_VALIDATION_DEPTH / 2 - 2))).toBe(true)
    expect(valid(recursiveList, lists(MAX_VALIDATION_DEPTH / 2 + 2))).toBe(false)
    const alternative = schemaOf(ref("a"), { a: { anyOf: [listOf(ref("a"))] } })
    expect(valid(alternative, lists(Math.floor((MAX_VALIDATION_DEPTH * 2) / 5)))).toBe(false)
    const objects = schemaOf(ref("a"), { a: { anyOf: [INTEGER, { type: "object", properties: { x: ref("a") } }] } })
    expect(
      valid(
        objects,
        nested(Math.floor(MAX_VALIDATION_DEPTH / 3), (x) => ({ x }), 1)
      )
    ).toBe(false)
  })

  test("in steps, with room for something large and ordinary", () => {
    const wide = schemaOf(listOf(INTEGER))
    expect(valid(wide, new Array(200_000).fill(1))).toBe(true)
    expect(valid(wide, new Array(MAX_VALIDATION_STEPS + 1).fill(1))).toBe(false)
  })

  test("even for a schema that would have been refused", () => {
    expect(valid(schemaOf(ref("a"), { a: ref("a") }), 1)).toBe(false)
  })

  test("in time, when every alternative fails deep down", () => {
    const step = object({ x: ref("a") })
    const schema = schemaOf(ref("a"), { a: { anyOf: [step, step, INTEGER] } })
    const began = performance.now()
    expect(answered(schema, JSON.stringify({ p: nested(60, (x) => ({ x }), "not an integer") }))).toBe("failed")
    expect(performance.now() - began).toBeLessThan(20_000)
  })
})
