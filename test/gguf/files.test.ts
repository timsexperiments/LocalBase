// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What is read from GGUF files on disk, and how a file that can't be read is told. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import {
  GgufError,
  metadataPath,
  pathError,
  readCapabilityHeaderSync,
  readGeometrySync,
  readHeader,
  readHeaderSync,
  readTensorTable,
  readTensorTableSync
} from "../../src/gguf/gguf.ts"
import { failureOf, run } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"
import { headerOf, newGGUF, u32, writeGGUF } from "./builder.ts"

const all = () => true

test("keys and the tensor table read alike with and without an effect", async () => {
  const path = join(tempDir(), "m.gguf")
  const g = newGGUF(2, 1).kv("general.architecture", "gpt-oss")
  fs.writeFileSync(path, g.tensor("blk.0.ffn_down_exps.weight", [2880, 2880, 32], 39).tensor("norm", [2880]).bytes())
  const tensors = readTensorTableSync(path)
  expect(tensors as unknown).toMatchObject([
    { name: "blk.0.ffn_down_exps.weight", dims: [2880, 2880, 32], type: 39 },
    { name: "norm", dims: [2880], type: 0 }
  ])
  expect(await run(readTensorTable(path))).toEqual(tensors as never)
  const keys = new Map([["general.architecture", "gpt-oss"]])
  expect(readHeaderSync(path, all) as unknown).toEqual(keys)
  expect((await run(readHeader(path, all))) as unknown).toEqual(keys)
})

test.each<[string, string, Uint8Array | string | undefined, (path: string) => string]>([
  ["missing file", "m.gguf", undefined, (path) => `open ${path}: no such file or directory`],
  ["name too long", `${"x".repeat(300)}.gguf`, undefined, (path) => `open ${path}: file name too long`],
  ["text file", "text.gguf", "hello world, not a model", () => "not a GGUF file"],
  ["cut-off header", "short.gguf", newGGUF(0, 2).str("general.architecture").put(u32(8)).bytes(), () => "EOF"]
])("a %s says why", async (_, name, data, says) => {
  const path = join(tempDir(), name)
  if (data !== undefined) fs.writeFileSync(path, data)
  expect(readHeaderSync(path, all)).toEqual(new GgufError({ message: says(path), nestedArray: false }))
  expect((await failureOf(readTensorTable(path)))?.message).toBe(says(path))
})

test("a system error is told in this system's words", () => {
  const told = (code: string) => pathError("read", "/m", Object.assign(new Error(`${code}: other`), { code })).message
  expect(told("ENOSPC")).toBe("read /m: no space left on device")
  const missing = process.platform === "darwin" ? "device not configured" : "no such device or address"
  expect(told("ENXIO")).toBe(`read /m: ${missing}`)
})

test("a split model's geometry and capabilities are its first part's", () => {
  const dir = tempDir()
  const first = join(dir, "m-00001-of-00002.gguf")
  const second = join(dir, "m-00002-of-00002.gguf")
  expect([metadataPath(second), metadataPath("/m/q.gguf")]).toEqual([first, "/m/q.gguf"])
  writeGGUF(first, {
    "general.architecture": "gpt-oss",
    "gpt-oss.block_count": 24,
    "gpt-oss.context_length": 131072,
    "gpt-oss.attention.head_count": 64,
    "gpt-oss.attention.head_count_kv": 8,
    "gpt-oss.attention.key_length": 64,
    "gpt-oss.attention.value_length": 64,
    "gpt-oss.attention.sliding_window": 128,
    "tokenizer.chat_template.tool_use": "B",
    "tokenizer.chat_template": "A"
  })
  fs.writeFileSync(second, headerOf({}))
  expect(readGeometrySync(second)).toMatchObject({
    ...{ architecture: "gpt-oss", blockCount: 24, fullKVHeads: 96, swaKVHeads: 96, slidingWindow: 128 },
    ...{ keyLength: 64, valueLength: 64, q8Compatible: true, contextLength: 131072 }
  })
  expect(readCapabilityHeaderSync(second)).toEqual({
    ...{ architecture: "gpt-oss", contextLength: 131072, poolingType: undefined, expertCount: 0 },
    ...{ chatTemplate: "A\nB", decisionType: "", hasVisionEncoder: false, hasAudioEncoder: false }
  })
  const absent = join(dir, "absent.gguf")
  expect([readGeometrySync(absent), readCapabilityHeaderSync(absent)]).toEqual([undefined, undefined])
})
