// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Model records: from the catalog, from a definition someone wrote, and how evidence merges. */
import { expect, test } from "bun:test"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { fromSpec } from "../../src/models/fromSpec.ts"
import {
  artifact,
  exportModel,
  HASH_AUTHORITATIVE,
  importTask,
  known,
  merge,
  model,
  type Model,
  of,
  parseDefinition,
  required,
  source,
  SOURCE_DECLARED,
  SOURCE_INSPECT,
  SOURCE_PINNED,
  SOURCE_VERIFIED,
  totalBytes,
  unknownString,
  validate,
  validId,
  variant
} from "../../src/models/model.ts"

test("every catalog entry is a valid model of pinned facts, and reads back from its export", () => {
  for (const spec of builtInCatalog().models) {
    const m = fromSpec(spec)
    expect(validate(m), spec.modelId).toBeUndefined()
    expect(
      m.variants.some((v) => v.qualifiedOn.length > 0),
      spec.modelId
    ).toBe(true)
    const [first] = m.variants
    if (spec.kind === "llm") expect(known(first!.architecture), spec.modelId).toBe(false)
    for (const a of first!.artifacts) if (a.sha256 !== "") expect(a.hashTrust).toBe(HASH_AUTHORITATIVE)
    const exported = exportModel(m)
    const read = parseDefinition(exported)
    expect("model" in read && exportModel(read.model)).toBe(exported)
  }
})

test("evidence merges by the strength of its source, and a contradiction is no evidence", () => {
  expect(merge(of("Q4", SOURCE_PINNED), of("Q8", SOURCE_INSPECT))).toMatchObject({
    ...{ value: "Q8", source: SOURCE_INSPECT }
  })
  for (const [a, b] of [
    [SOURCE_INSPECT, SOURCE_VERIFIED],
    [SOURCE_VERIFIED, SOURCE_PINNED]
  ] as const) {
    expect(merge(of("x", a), of("x", b)).source).toBe(SOURCE_VERIFIED)
  }
  const conflict = merge(of("a", SOURCE_PINNED), of("b", SOURCE_DECLARED))
  expect(conflict).toEqual({ value: "", source: SOURCE_PINNED, conflict: "a (pinned-metadata) vs b (declared)" })
  expect([known(conflict), known(merge(unknownString, unknownString))]).toEqual([false, false])
  expect(merge(of(4096, SOURCE_INSPECT), of(8192, SOURCE_PINNED))).toEqual({
    ...{ value: 0, source: SOURCE_INSPECT, conflict: "4096 (inspected) vs 8192 (pinned-metadata)" }
  })
})

test.each([
  `{"id":"a.model","name":"A"}`,
  `{"model":{"id":"a.model","name":"A"}}`,
  `{"model":{"id":"other","name":"B"},"data":{"model":{"id":"a.model","name":"A"}},"ok":true}`,
  `{"id":"a.model","name":"A","tasks":null,"extra":1}`
])("a definition is read from %s", (input) => {
  expect(parseDefinition(input)).toMatchObject({ model: { id: "a.model", name: "A", tasks: [] } })
})

test.each([
  ["{not json", "not valid JSON: "],
  ["[1]", "Expected object"],
  [`{"id":1}`, "id: Expected string"],
  [`{"variants":[{"artifacts":[{"sizeBytes":1.5}]}]}`, "variants.0.artifacts.0.sizeBytes: Expected an integer"],
  ["[".repeat(10_001) + "]".repeat(10_001), ""]
])("a definition that starts %.60s is refused, and says why", (input, problem) => {
  const read = parseDefinition(input)
  expect("error" in read && read.error).toContain(problem)
})

const withFiles = (...files: ReadonlyArray<Parameters<typeof artifact>[0]>): Partial<Model> => ({
  variants: [variant({ id: "v", artifacts: files.map((file) => artifact(file)) })]
})

test.each<[Partial<Model>, string]>([
  [{ tasks: ["dance"] }, 'unknown task "dance"'],
  [{ variants: [variant({ id: "v" })] }, "variant v has no artifacts"],
  [
    withFiles({ filename: "b", source: source({ url: "https://u@x/y" }) }),
    "variant v: URLs must not embed credentials; use an auth profile"
  ],
  ...["", ".", "..", "a/b", "a\\b", "nul.gguf", "a:b"].map((filename): [Partial<Model>, string] => [
    withFiles({ filename }),
    `variant v: artifact filename ${JSON.stringify(filename)} is invalid or repeated`
  ]),
  [withFiles({ filename: "a" }, { filename: "a" }), 'variant v: artifact filename "a" is invalid or repeated'],
  [withFiles({ filename: "a" }, { filename: "A" }), 'variant v: artifact filename "A" is invalid or repeated']
])("a model that is invalid says why: %#", (fields, problem) => {
  expect(validate(model({ id: "m", tasks: ["chat"], ...fields }))).toBe(problem)
})

test("a model id is lower case, starts with a letter or digit and is at most 128 long", () => {
  expect(["a", "a".repeat(128), "A", "a".repeat(129), "-a"].map((id) => validId(id))).toEqual([
    true,
    true,
    false,
    false,
    false
  ])
  // It names a directory too.
  expect(["nul", "com1.x", "a."].some((id) => validId(id))).toBe(false)
})

test("a model's tasks and sizes are read from its record", () => {
  const files = withFiles({ filename: "a", sizeBytes: 10 }, { filename: "b", sizeBytes: 0 })
  const m = model({ id: "m", tasks: ["embeddings", "chat"], capabilities: ["vision"], ...files })
  expect(required(m)).toEqual(["embeddings", "chat", "vision"])
  expect([importTask(m), importTask(model({ tasks: ["image"] }))]).toEqual(["chat", ""])
  expect(totalBytes(m.variants[0]!)).toEqual({ total: 10, unknown: true })
})
