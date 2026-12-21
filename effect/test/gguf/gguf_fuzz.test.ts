// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/gguf/gguf_fuzz_test.go: the seeds, plus a fixed number of seeded
// mutations of them. The reader must never throw, overflow the stack or keep
// more than its budget.
import { expect, test } from "bun:test"
import {
  geometryFromMetadata,
  GGUF_TYPE_ARRAY,
  GGUF_TYPE_STRING,
  GgufError,
  kvCacheBytes,
  MAX_KEPT_BYTES,
  MAX_TENSOR_COUNT
} from "../../src/gguf/gguf.ts"
import { nestedArrays, newGGUF, parseAll, u32, u64 } from "./builder.ts"

const seeds: ReadonlyArray<Uint8Array> = [
  new Uint8Array(0),
  new TextEncoder().encode("GGUF"),
  newGGUF(0, 0).bytes(),
  nestedArrays(3),
  newGGUF(2 ** 40, 2 ** 40).bytes(),
  newGGUF(0, 1).str("general.architecture").put(u32(GGUF_TYPE_STRING)).str("qwen3").bytes(),
  newGGUF(0, 4)
    .str("general.architecture")
    .put(u32(GGUF_TYPE_STRING))
    .str("gemma4")
    .str("gemma4.block_count")
    .put(u32(4), u32(2))
    .str("gemma4.attention.head_count")
    .put(u32(GGUF_TYPE_ARRAY), u32(4), u64(2), u32(8), u32(8))
    .str("gemma4.attention.sliding_window")
    .put(u32(4), u32(4096))
    .bytes(),
  newGGUF(1, 0).str("t").put(u32(1), u64(4), u32(0), u64(0)).bytes(),
  newGGUF(0, 1)
    .str("tokens")
    .put(u32(GGUF_TYPE_ARRAY), u32(GGUF_TYPE_STRING), u64(2 ** 40))
    .bytes()
]

const fuzzOne = (data: Uint8Array) => {
  const r = parseAll(data)
  if (r instanceof GgufError) return
  expect(r.tensors.length).toBeLessThanOrEqual(MAX_TENSOR_COUNT)
  let kept = 0
  for (const v of r.values.values()) if (typeof v === "string") kept += Buffer.byteLength(v)
  expect(kept).toBeLessThanOrEqual(MAX_KEPT_BYTES)
  const g = geometryFromMetadata(r.values)
  if (g !== undefined) kvCacheBytes(g, 65536, 4, "f16", "q8_0")
}

test("fuzz seeds", () => {
  for (const s of seeds) fuzzOne(s)
})

test("seeded mutations", () => {
  let state = 0x9e3779b9
  const rand = (n: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % n
  }
  for (let i = 0; i < 2000; i++) {
    const seed = seeds[rand(seeds.length)]!
    const data = new Uint8Array(seed.length + rand(16))
    data.set(seed)
    for (let k = seed.length; k < data.length; k++) data[k] = rand(256)
    for (let m = rand(4); m >= 0 && data.length > 0; m--) data[rand(data.length)] = rand(256)
    fuzzOne(data)
  }
})
