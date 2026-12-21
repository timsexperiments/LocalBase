// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/models: models_test.go, definition_test.go, plus Go's own output for definitions and
 * for every catalog entry as a model (definitions.golden.json and fromspec.golden.json were
 * written by the Go build: ParseDefinition, Export, json.Marshal and Validate of each input, and
 * json.Marshal(FromSpec(s)) for every entry of catalog.LoadWithFormer). Regenerate them with the
 * Go build when the catalog changes.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { builtInCatalog, loadWithFormer } from "../../src/catalog/catalog.ts"
import { fromSpec } from "../../src/models/legacy.ts"
import { inspectFileSync, inspectVariantSync } from "../../src/models/inspect.ts"
import {
  artifact,
  exportModel,
  HASH_AUTHORITATIVE,
  importTask,
  known,
  marshalModel,
  merge,
  model,
  of,
  parseDefinition,
  required,
  ROLE_PROJECTOR,
  ROLE_WEIGHTS,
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
import definitions from "./definitions.golden.json" with { type: "json" }
import fromSpecGolden from "./fromspec.golden.json" with { type: "json" }
import { tempDir, writeGGUF } from "./helpers.ts"

describe("FromSpec", () => {
  test("the whole built-in catalog (TestFromSpecWholeCatalog)", () => {
    for (const s of builtInCatalog().models) {
      const m = fromSpec(s)
      expect([s.modelId, validate(m)]).toEqual([s.modelId, undefined])
      const v = m.variants[0]!
      if (s.kind !== "video") expect([s.modelId, v.qualifiedOn.length > 0]).toEqual([s.modelId, true])
      // An LLM's architecture must come from the GGUF header, not the record.
      if (s.kind === "llm") expect([s.modelId, known(v.architecture)]).toEqual([s.modelId, false])
      for (const a of v.artifacts) if (a.sha256 !== "") expect(a.hashTrust).toBe(HASH_AUTHORITATIVE)
    }
  })

  test("every entry, built-in and former, marshals as Go's FromSpec does", async () => {
    const cat = await Effect.runPromise(loadWithFormer())
    const golden: Readonly<Record<string, string>> = fromSpecGolden
    const got: Record<string, string> = {}
    for (const s of cat.all()) got[s.modelId] = marshalModel(fromSpec(s))
    expect(got).toEqual(golden)
  })
})

test("Merge (TestMerge)", () => {
  const pinned = of("Q4_K_M", SOURCE_PINNED)
  const inspected = of("Q8_0", SOURCE_INSPECT)
  const got = merge(pinned, inspected)
  expect([got.value, got.source]).toEqual(["Q8_0", SOURCE_INSPECT]) // the file wins over the record
  const conflict = merge(of("a", SOURCE_PINNED), of("b", SOURCE_DECLARED))
  expect(known(conflict)).toBe(false)
  expect(conflict).toEqual({ value: "", source: SOURCE_PINNED, conflict: "a (pinned-metadata) vs b (declared)" })
  expect(known(merge(unknownString, unknownString))).toBe(false)
  // Equal values keep the stronger source; a weaker one never replaces a stronger one.
  expect(merge(of("x", SOURCE_INSPECT), of("x", SOURCE_VERIFIED)).source).toBe(SOURCE_VERIFIED)
  expect(merge(of("x", SOURCE_VERIFIED), of("x", SOURCE_PINNED)).source).toBe(SOURCE_VERIFIED)
  expect(merge(of(4096, SOURCE_INSPECT), of(8192, SOURCE_PINNED))).toEqual({
    value: 0,
    source: SOURCE_INSPECT,
    conflict: "4096 (inspected) vs 8192 (pinned-metadata)"
  })
})

describe("definitions", () => {
  test("bare and wrapped (TestParseDefinition)", () => {
    for (const input of [
      `{"id":"a.model","name":"A"}`,
      `{"model":{"id":"a.model","name":"A"}}`,
      `{"data":{"model":{"id":"a.model","name":"A"}},"ok":true}`,
      `{"model":{"id":"other","name":"B"},"data":{"model":{"id":"a.model","name":"A"}}}`
    ]) {
      const r = parseDefinition(input)
      expect("model" in r && [r.model.id, r.model.name]).toEqual(["a.model", "A"])
    }
    const bad = parseDefinition("{not json")
    expect("error" in bad && bad.error).toContain("invalid character 'n'")
    // A wrapping with nothing in it is read as a bare model with no id, for validate to refuse.
    const empty = parseDefinition(`{"data":{}}`)
    expect("model" in empty && empty.model.id).toBe("")
  })

  test.each(definitions.map((d) => [d.in, d] as const))("as Go reads %j", (input, want) => {
    const r = parseDefinition(input)
    if ("error" in r) {
      expect(r.error).toBe(want.err ?? "")
      return
    }
    expect(want.err).toBeUndefined()
    expect(marshalModel(r.model)).toBe(want.marshal ?? "")
    expect(exportModel(r.model)).toBe(want.export ?? "")
    expect(validate(r.model) ?? "").toBe(want.valid ?? "")
  })

  test("bytes are read as Go reads them", () => {
    const r = parseDefinition(new Uint8Array([0x7b, 0x22, 0x69, 0x64, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]))
    expect("model" in r && r.model.id).toBe("�")
    const deep = "[".repeat(10001) + "]".repeat(10001)
    const e = parseDefinition(deep)
    expect("error" in e && e.error).toBe("exceeded max depth")
  })
})

test("records", () => {
  const m = model({
    id: "m",
    tasks: ["embeddings", "chat"],
    capabilities: ["vision"],
    variants: [
      variant({
        id: "v",
        artifacts: [
          artifact({ filename: "a", sizeBytes: 10 }),
          artifact({ filename: "b", sizeBytes: 0, source: { ...artifact().source, url: "https://u@x/y" } })
        ]
      })
    ]
  })
  expect(required(m)).toEqual(["embeddings", "chat", "vision"])
  expect(importTask(m)).toBe("chat")
  expect(importTask(model({ tasks: ["image"] }))).toBe("")
  expect(totalBytes(m.variants[0]!)).toEqual({ total: 10, unknown: true })
  expect(validate(m)).toBe("variant v: URLs must not embed credentials; use an auth profile")
  expect(validId("a")).toBe(true)
  expect(validId("A")).toBe(false)
  expect(validId("a".repeat(129))).toBe(false)
  expect(validId("-a")).toBe(false)
  expect(validate(model({ id: "m", tasks: ["dance"] }))).toBe('unknown task "dance"')
  for (const name of ["", ".", "..", "a/b", "a\\b"]) {
    expect(
      validate(
        model({ id: "m", tasks: ["chat"], variants: [variant({ id: "v", artifacts: [artifact({ filename: name })] })] })
      )
    ).toBe(`variant v: artifact filename ${JSON.stringify(name)} is invalid or repeated`)
  }
  expect(
    validate(model({ id: "m", tasks: ["chat"], variants: [variant({ id: "v", artifacts: [] }), variant({ id: "v" })] }))
  ).toBe("variant v has no artifacts")
})

test("formats (TestInspectFormats)", () => {
  const dir = tempDir()
  // safetensors with a config.json sidecar.
  const header = new TextEncoder().encode(
    JSON.stringify({
      a: { dtype: "BF16", shape: [1000, 10], data_offsets: [0, 20000] },
      b: { dtype: "F32", shape: [10], data_offsets: [20000, 20040] }
    })
  )
  const len = new Uint8Array(8)
  new DataView(len.buffer).setBigUint64(0, BigInt(header.length), true)
  fs.writeFileSync(join(dir, "model.safetensors"), Buffer.concat([len, header, new Uint8Array(20040)]))
  fs.writeFileSync(join(dir, "config.json"), `{"model_type":"qwen3"}`)
  const st = inspectFileSync(join(dir, "model.safetensors"))
  expect([st.format.value, st.precision.value, st.architecture.value]).toEqual(["safetensors", "BF16", "qwen3"])
  // whisper.cpp ggml.
  const g = new Uint8Array(64)
  new DataView(g.buffer).setUint32(0, 0x67676d6c, true)
  fs.writeFileSync(join(dir, "ggml-base.bin"), g)
  const ggml = inspectFileSync(join(dir, "ggml-base.bin"))
  expect([ggml.format.value, ggml.architecture.value]).toEqual(["ggml", "whisper"])
  // GGUF projector.
  writeGGUF(join(dir, "mmproj.gguf"), { "general.architecture": "clip", "clip.has_vision_encoder": true }, 1024)
  expect(inspectFileSync(join(dir, "mmproj.gguf")).role).toBe(ROLE_PROJECTOR)
  // The record says Q4_K_M; the file says Q8_0 and qwen3 with 32k context.
  writeGGUF(
    join(dir, "w.gguf"),
    {
      "general.architecture": "qwen3",
      "general.file_type": 7,
      "qwen3.context_length": 32768,
      "qwen3.embedding_length": 1024
    },
    4096
  )
  const v = variant({
    id: "v",
    precision: of("Q4_K_M", SOURCE_PINNED),
    artifacts: [
      artifact({ filename: "w.gguf", role: ROLE_WEIGHTS, required: true }),
      artifact({ filename: "absent.gguf", role: ROLE_PROJECTOR, required: true })
    ]
  })
  const inspected = inspectVariantSync(v, dir)
  expect([
    inspected.variant.precision.value,
    inspected.variant.architecture.value,
    inspected.variant.contextLength.value,
    inspected.variant.dimensions.value,
    inspected.missing
  ]).toEqual(["Q8_0", "qwen3", 32768, 1024, ["absent.gguf"]])
  // ONNX by its first byte, only under its extension; a missing file says why.
  fs.writeFileSync(join(dir, "m.onnx"), new Uint8Array([0x08, 0x07, 0, 0]))
  fs.writeFileSync(join(dir, "m.bin"), new Uint8Array([0x08, 0x07, 0, 0]))
  expect(inspectFileSync(join(dir, "m.onnx")).format.value).toBe("onnx")
  expect(inspectFileSync(join(dir, "m.bin")).problem).toBe("unrecognized file format")
  expect(inspectFileSync(join(dir, "none")).problem).toBe(`open ${join(dir, "none")}: no such file or directory`)
  fs.writeFileSync(join(dir, "short"), "ab")
  expect(inspectFileSync(join(dir, "short")).problem).toBe("file is shorter than any model header")
})
