// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The limits on the schemas that the engine turns into a grammar as they are. */
import { describe, expect, test } from "bun:test"
import { checkEngineFields } from "../../../src/gateway/infer/engineFields.ts"
import { MAX_BYTES, MAX_DEPTH, MAX_PROPERTIES } from "../../../src/gateway/infer/engineSchemas.ts"
import { Checker, type Obj } from "../../../src/gateway/infer/validate.ts"

const problems = (fields: Obj) => {
  const c = new Checker()
  checkEngineFields(c, fields)
  return c.issues
}
const tool = (name: string, parameters: Obj) => ({ type: "function", function: { name, parameters } })
const wide = (count: number, by = "p") => ({
  type: "object",
  properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [by + i, {}]))
})
/** The keyword and what it holds are two levels, and the schema inside is the last. */
const deep = (levels: number): Obj => {
  let schema: Obj = levels % 2 === 0 ? { enum: [] } : {}
  for (let i = 0; i < Math.floor((levels - 1) / 2); i++) schema = { oneOf: [schema] }
  return schema
}
const half = MAX_PROPERTIES / 2 + 1
const DEPTH = "64 levels"
const WIDTH = "500 properties"

describe("a schema", () => {
  const cases: ReadonlyArray<[string, Obj, string]> = [
    ["too many levels", deep(MAX_DEPTH + 1), DEPTH],
    ["far too many levels", deep(200_001), DEPTH],
    ["a wide object", wide(MAX_PROPERTIES + 1), WIDTH],
    ["a wide object in oneOf", { oneOf: [{ items: wide(MAX_PROPERTIES + 1) }] }, WIDTH],
    ["a wide object behind a reference", { $defs: { a: { allOf: [wide(MAX_PROPERTIES + 1)] } } }, WIDTH],
    ["objects that join into a wide one", { allOf: [wide(half), wide(half, "q")] }, WIDTH],
    ["choices that join into a wide one", { allOf: [{ anyOf: [wide(half), wide(half, "q")] }] }, WIDTH],
    [
      "one object that joins itself by reference",
      {
        $defs: { a: wide(half), b: { $ref: "#/$defs/a" } },
        properties: { x: { allOf: [{ anyOf: [{ $ref: "#/$defs/a" }, { $ref: "#/$defs/b" }] }] } }
      },
      WIDTH
    ],
    ["an object read once for each type", { allOf: [{ ...wide(half), type: ["object", "object"] }] }, WIDTH],
    ["too much text", { description: "a".repeat(MAX_BYTES) }, "256 KiB"]
  ]

  test.each(cases)("with %s is refused, as json_schema and in a tool", (_, schema, limit) => {
    const [own] = problems({ json_schema: schema })
    expect([own?.path, own?.msg]).toEqual(["json_schema", expect.stringContaining(limit)])
    const [ofTool] = problems({ tools: [tool("fine", {}), tool("search", schema)] })
    expect(ofTool?.path).toBe("tools.1.function.parameters")
    expect(ofTool?.msg).toContain(limit)
    expect(ofTool?.msg).toContain('"search"')
  })

  test.each<[string, Obj]>([
    ["nothing", {}],
    ["a list at the root", { type: "array", items: { type: "string" } }],
    ["oneOf and a pattern", { oneOf: [{ type: "string", pattern: "^a$" }, { type: "null" }] }],
    ["optional and open properties", { type: "object", properties: { a: {} }, additionalProperties: true }],
    ["the most levels", deep(MAX_DEPTH)],
    ["the most properties", wide(MAX_PROPERTIES)],
    ["many objects side by side", { anyOf: [wide(MAX_PROPERTIES), wide(MAX_PROPERTIES)] }],
    ["references that go round", { $defs: { a: { $ref: "#/$defs/a" } }, allOf: [{ $ref: "#/$defs/a" }] }]
  ])("with %s is left to the engine", (_, schema) => {
    expect(problems({ json_schema: schema, tools: [tool("f", schema)] })).toEqual([])
  })
})

test("a json_schema that is no object is refused, and null is none", () => {
  const refused = (json_schema: unknown) => problems({ json_schema }).length > 0
  expect(["x", [], null].map(refused)).toEqual([true, true, false])
})

test("tools count together, and the one that goes over is named", () => {
  const third = { description: "a".repeat(MAX_BYTES / 3) }
  const two = [tool("one", third), tool("two", third)]
  expect(problems({ tools: two })).toEqual([])
  const [over, ...more] = problems({ tools: [...two, tool("three", third), tool("four", third)] })
  expect(more).toEqual([])
  expect([over?.path, over?.msg]).toEqual(["tools.2.function.parameters", expect.stringContaining('"three"')])
})

test("as many tools as several large MCP servers have together are accepted", () => {
  const parameters = {
    type: "object",
    properties: Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `field_${i}`,
        { type: "string", description: "What it is for. ".repeat(4) }
      ])
    )
  }
  expect(problems({ tools: Array.from({ length: 200 }, (_, i) => tool(`tool_${i}`, parameters)) })).toEqual([])
})
