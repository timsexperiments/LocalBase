// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What is kept of a tool a stranger described. */
import { expect, test } from "bun:test"
import { type Definition, definition, digest, MAX_INPUTS } from "../../src/tools/definition.ts"

const inputs = { type: "object", properties: { q: { type: "string" } } }
const of = (more: object) => definition({ name: "find", inputSchema: inputs, ...more })

test.each<[string, object]>([
  ["no name", { name: undefined }],
  ["a name with a space", { name: "find it" }],
  ["a name too long", { name: "x".repeat(129) }],
  ["no inputs", { inputSchema: undefined }],
  ["inputs that aren't an object's", { inputSchema: { type: "string" } }],
  ["inputs too large", { inputSchema: { ...inputs, description: "x".repeat(MAX_INPUTS) } }],
  ["inputs kept elsewhere", { inputSchema: { type: "object", properties: { q: { $ref: "https://x.test/s" } } } }],
  [
    "a header that isn't one",
    { inputSchema: { type: "object", properties: { q: { type: "string", "x-mcp-header": "a b" } } } }
  ],
  [
    "a header for a list",
    {
      inputSchema: {
        type: "object",
        properties: { q: { type: "array", items: { type: "string", "x-mcp-header": "A" } } }
      }
    }
  ]
])("a tool with %s is left out", (_name, more) => {
  expect(of(more)).toBeUndefined()
})

test("text is bounded and holds nothing unseen", () => {
  const hidden = "\u200b\u{e0041}\u202e"
  const d = of({
    title: `Fi${hidden}nd\nnow`,
    description: hidden + "x".repeat(5000),
    inputSchema: { type: "object", properties: { q: { type: "string", description: `A${hidden}` } } }
  }) as Definition
  expect(d.title).toBe("Find now")
  expect(d.description).toBe("x".repeat(1000))
  expect(d.inputs).toEqual({ type: "object", properties: { q: { type: "string", description: "A" } } })
})

test.each<[object | undefined, string]>([
  [undefined, "unknown"],
  [{ readOnlyHint: true }, "reads"],
  [{ readOnlyHint: false }, "changes"],
  [{ destructiveHint: true }, "changes"],
  [{ readOnlyHint: true, destructiveHint: true }, "changes"],
  [{ readOnlyHint: "true" }, "unknown"]
])("annotations %p say it %s", (annotations, marked) => {
  expect(of({ annotations })?.marked).toBe(marked as Definition["marked"])
})

test("the digest stands for what a person sees, not for the order it came in", () => {
  const d = (more: object) => digest(of(more) as Definition)
  const same = { inputSchema: { properties: { q: { type: "string" } }, type: "object" } }
  expect(d(same)).toBe(d({}))
  for (const more of [
    { description: "x" },
    { title: "x" },
    { annotations: { readOnlyHint: true } },
    { inputSchema: { type: "object" } }
  ])
    expect(d(more)).not.toBe(d({}))
})
