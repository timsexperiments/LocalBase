// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Port of internal/structuredoutput/schema_limits_test.go, plus the
 * structured-output cases of internal/gateway (schema_limits_test.go,
 * schema_fuzz_test.go seeds, gateway_test.go TestStructuredOutput*) at the
 * level of prepare/outcome, which is what those HTTP tests exercise.
 */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import {
  type JsonObject,
  MAX_VALIDATION_DEPTH,
  MAX_VALIDATION_STEPS,
  outcome,
  prepare,
  validateSchema
} from "../../src/structuredoutput/schema.ts"

const schemaWith = (property: string, defs: string) =>
  `{"type":"object","properties":{"p":${property}},"required":["p"],"additionalProperties":false,"$defs":{${defs}}}`

const decoded = (text: string): JsonObject => JSON.parse(text) as JsonObject

const format = (schema: unknown) => ({ type: "json_schema", json_schema: { name: "n", schema } })

/** Prepares a schema given as JSON text: the accepted schema, or the rejection's code and message. */
const prep = (schemaText: string): { schema?: JsonObject | undefined; code?: string; message?: string } => {
  const r = prepare(format(JSON.parse(schemaText)))
  return Result.isSuccess(r) ? { schema: r.success } : { code: r.failure.code, message: r.failure.message }
}

const reply = (content: string, extra: Record<string, unknown> = {}) => ({
  choices: [{ finish_reason: "stop", message: { role: "assistant", content, ...extra } }]
})

/** What the gateway would do with a fake backend replying `content`: 400 code, or the outcome. */
const run = (schemaText: string, content: string): string | undefined => {
  const p = prep(schemaText)
  if (p.schema === undefined) return p.code
  return outcome(reply(content), p.schema)
}

describe("validateSchema limits (TestValidationLimits)", () => {
  const list = decoded(schemaWith(`{"$ref":"#/$defs/a"}`, `"a":{"type":"array","items":{"$ref":"#/$defs/a"}}`))
  const nested = (levels: number) => {
    let v: unknown = []
    for (let i = 0; i < levels; i++) v = [v]
    return { p: v }
  }

  test("two steps a level: the reference, and the array it names", () => {
    expect(validateSchema(list, list, nested(MAX_VALIDATION_DEPTH / 2 - 2))).toBe(true)
    expect(validateSchema(list, list, nested(MAX_VALIDATION_DEPTH / 2 + 2))).toBe(false)
  })

  test("every step down counts, whichever way it goes", () => {
    const objects = decoded(
      schemaWith(
        `{"$ref":"#/$defs/a"}`,
        `"a":{"anyOf":[{"type":"integer"},{"type":"object","properties":{"x":{"$ref":"#/$defs/a"}}}]}`
      )
    )
    let deep: unknown = 1
    for (let i = 0; i < Math.floor(MAX_VALIDATION_DEPTH / 3); i++) deep = { x: deep }
    expect(validateSchema(objects, objects, { p: deep })).toBe(false)
    const alternatives = decoded(
      schemaWith(`{"$ref":"#/$defs/a"}`, `"a":{"anyOf":[{"type":"array","items":{"$ref":"#/$defs/a"}}]}`)
    )
    expect(validateSchema(alternatives, alternatives, nested(Math.floor((MAX_VALIDATION_DEPTH * 2) / 5)))).toBe(false)
  })

  test("something large and ordinary fits in the budget", () => {
    const wide = decoded(schemaWith(`{"type":"array","items":{"type":"integer"}}`, ""))
    expect(validateSchema(wide, wide, { p: Array.from({ length: 200_000 }, (_, i) => i) })).toBe(true)
    expect(validateSchema(wide, wide, { p: new Array(MAX_VALIDATION_STEPS + 1).fill(null) })).toBe(false)
  })

  test("the check holds by itself, even for a schema the gateway would have refused", () => {
    const looping = decoded(schemaWith(`{"$ref":"#/$defs/a"}`, `"a":{"$ref":"#/$defs/a"}`))
    expect(validateSchema(looping, looping, { p: 1 })).toBe(false)
  })
})

/** Doubles the alternatives at each level, in a schema of a few hundred bytes. */
const fanOut = (levels: number) => {
  const defs: Array<string> = []
  for (let i = 1; i <= levels; i++) {
    const next = `{"$ref":"#/$defs/a${i + 1}"}`
    defs.push(`"a${i}":{"anyOf":[${next},${next}]}`)
  }
  defs.push(`"a${levels + 1}":{"type":"string"}`)
  return schemaWith(`{"$ref":"#/$defs/a1"}`, defs.join(","))
}

describe("references that loop are refused (TestSchemaReferencesThatLoopAreRefused)", () => {
  const a = `{"$ref":"#/$defs/a"}`
  test.each([
    ["to itself", schemaWith(a, `"a":${a}`)],
    ["through another", schemaWith(a, `"a":{"$ref":"#/$defs/b"},"b":${a}`)],
    ["through three", schemaWith(a, `"a":{"$ref":"#/$defs/b"},"b":{"$ref":"#/$defs/c"},"c":${a}`)],
    ["first alternative", schemaWith(a, `"a":{"anyOf":[${a},{"type":"integer"}]}`)],
    ["last alternative", schemaWith(a, `"a":{"anyOf":[{"type":"integer"},${a}]}`)],
    ["nested alternatives", schemaWith(a, `"a":{"anyOf":[{"type":"integer"},{"anyOf":[{"type":"string"},${a}]}]}`)],
    ["under items", schemaWith(`{"type":"array","items":${a}}`, `"a":${a}`)],
    ["that nothing reaches", schemaWith(`{"type":"integer"}`, `"a":${a}`)],
    [
      "in definitions",
      `{"type":"object","properties":{"p":{"$ref":"#/definitions/a"}},"required":["p"],"additionalProperties":false,` +
        `"definitions":{"a":{"$ref":"#/definitions/a"}}}`
    ]
  ])("%s", (_, schema) => {
    const p = prep(schema)
    expect(p.code).toBe("unsupported_json_schema")
    expect(p.message).toContain("loop")
  })
})

describe("recursive schemas that consume input still work (TestRecursiveSchemasThatConsumeInputStillWork)", () => {
  const tree = schemaWith(
    `{"$ref":"#/$defs/a"}`,
    `"a":{"type":"object","properties":{"next":{"anyOf":[{"$ref":"#/$defs/a"},{"type":"null"}]}},"required":["next"],"additionalProperties":false}`
  )
  const list = schemaWith(`{"$ref":"#/$defs/a"}`, `"a":{"type":"array","items":{"$ref":"#/$defs/a"}}`)
  test.each([
    ["a tree", tree, `{"p":{"next":{"next":null}}}`, "passed"],
    ["a wrong tree", tree, `{"p":{"next":{"next":1}}}`, "failed"],
    ["a list", list, `{"p":[[],[[]]]}`, "passed"],
    ["a wrong list", list, `{"p":[[],[1]]}`, "failed"]
  ])("%s", (_, schema, content, want) => {
    expect(run(schema, content)).toBe(want)
  })
})

describe("schema alternatives are bounded (TestSchemaAlternativesAreBounded)", () => {
  const wide = (n: number) => schemaWith(`{"anyOf":[${Array(n).fill(`{"type":"string"}`).join(",")}]}`, "")
  const f11 = fanOut(11)
  const underDefinition = schemaWith(
    `{"$ref":"#/$defs/o"}`,
    `"o":{"type":"object","properties":{"q":{"$ref":"#/$defs/a1"}},"required":["q"],"additionalProperties":false},` +
      f11.slice(f11.indexOf(`"$defs":{`) + `"$defs":{`.length, -2)
  )
  test.each([
    ["10 levels, 1024 ways", fanOut(10), true],
    ["11 levels, 2048 ways", fanOut(11), false],
    ["40 levels", fanOut(40), false],
    ["70 levels, more ways than a number holds", fanOut(70), false],
    ["1024 alternatives", wide(1024), true],
    ["1025 alternatives", wide(1025), false],
    ["under a property of a definition", underDefinition, false]
  ])("%s", (_, schema, accepted) => {
    const start = performance.now()
    const p = prep(schema)
    if (accepted) {
      expect(p.code).toBeUndefined()
      expect(outcome(reply(`{"p":"x"}`), p.schema!)).toBe("passed")
    } else {
      expect(p.code).toBe("unsupported_json_schema")
      expect(p.message).toContain("alternatives")
    }
    expect(performance.now() - start).toBeLessThan(10_000)
  })
})

test("checking an answer is bounded (TestCheckingAnAnswerIsBounded)", () => {
  const object = `{"type":"object","properties":{"x":{"$ref":"#/$defs/a"}},"required":["x"],"additionalProperties":false}`
  const schema = schemaWith(`{"$ref":"#/$defs/a"}`, `"a":{"anyOf":[${object},${object},{"type":"integer"}]}`)
  const content = `{"p":${`{"x":`.repeat(60)}"not an integer"${"}".repeat(60)}}`
  const start = performance.now()
  expect(run(schema, content)).toBe("failed")
  expect(performance.now() - start).toBeLessThan(20_000)
})

describe("rejections (TestStructuredOutputRejections)", () => {
  test.each([
    [`{"type":"object","properties":{"a":{"type":"string"}},"required":["a"],"additionalProperties":false}`, undefined],
    [
      `{"type":"object","properties":{"a":{"type":"string","pattern":"x"}},"required":["a"],"additionalProperties":false}`,
      "unsupported_json_schema"
    ],
    [`{"type":"object","properties":{"a":{"type":"string"}},"required":["a"]}`, "unsupported_json_schema"],
    [`{"type":"object","foo":1}`, "invalid_json_schema"],
    [`{"type":"strng"}`, "invalid_json_schema"],
    [`{"type":"object","properties":{},"required":["missing"],"additionalProperties":false}`, "invalid_json_schema"],
    [`{"type":"array","items":{"type":"string"}}`, "unsupported_json_schema"],
    [`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}`, "unsupported_json_schema"]
  ])("%s", (schema, code) => {
    expect(prep(schema).code).toBe(code)
  })

  test("only json_schema formats are prepared", () => {
    expect(prepare(undefined)).toEqual(Result.succeed(undefined))
    expect(prepare({ type: "json_object" })).toEqual(Result.succeed(undefined))
    expect(prepare("json_schema")).toEqual(Result.succeed(undefined))
  })
})

test("validates the completed response (TestStructuredOutputValidatesCompletedResponse)", () => {
  const schema = `{"type":"object","properties":{"a":{"type":"integer","minimum":1}},"required":["a"],"additionalProperties":false}`
  expect(run(schema, `{"a":2}`)).toBe("passed")
  expect(run(schema, `{"a":0}`)).toBe("failed")
})

describe("never throws on what a chat key can send (FuzzStructuredOutput seeds)", () => {
  const a = `{"$ref":"#/$defs/a"}`
  test.each([
    [
      `{"type":"object","properties":{"p":{"type":"integer"}},"required":["p"],"additionalProperties":false}`,
      `{"p":1}`
    ],
    [schemaWith(a, `"a":${a}`), `{"p":1}`],
    [schemaWith(a, `"a":{"anyOf":[${a},{"type":"integer"}]}`), `{"p":1}`],
    [schemaWith(a, `"a":{"type":"array","items":${a}}`), `{"p":[[],[[]]]}`],
    [fanOut(5), `{"p":"x"}`],
    [fanOut(40), `{"p":1}`],
    [`{"type":"object","$defs":{"$ref":"x"}}`, `{}`],
    [`{"type":"object","properties":{"$ref":{"type":"string"}}}`, `{"$ref":"x"}`]
  ])("%s", (schema, content) => {
    const p = prep(schema)
    if (p.schema !== undefined) expect(["passed", "failed"]).toContain(outcome(reply(content), p.schema))
  })
})
