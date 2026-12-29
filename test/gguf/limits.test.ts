// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a hostile GGUF header can make the reader do: never throw, overflow the stack, or keep or read much. */
import { heapSize, memoryUsage } from "bun:jsc"
import { expect, setDefaultTimeout, test } from "bun:test"
import {
  bytesSource,
  type ByteSource,
  CHAT_TEMPLATE_KEY,
  geometryFromMetadata,
  GGUF_TYPE_ARRAY,
  GGUF_TYPE_STRING,
  GgufError,
  kvCacheBytes,
  MAX_CHAT_TEMPLATE_BYTES,
  MAX_KEPT_BYTES,
  MAX_TENSOR_COUNT,
  parseHeader
} from "../../src/gguf/gguf.ts"
import { GgufBuilder, headerOf, newGGUF, u32, u64 } from "./builder.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

/** Reads a header keeping every key and the tensor table. */
const read = (source: ByteSource | Uint8Array) =>
  parseHeader(
    source instanceof Uint8Array ? bytesSource(source) : source,
    () => true,
    () => MAX_CHAT_TEMPLATE_BYTES,
    true
  )

const readable = (source: Uint8Array) => {
  const header = read(source)
  if (header instanceof GgufError) throw header
  return header
}

/** Sources read one after another; `skipped` ones are zeros that are never produced. */
const joined = (parts: ReadonlyArray<Uint8Array | { readonly skipped: number }>): ByteSource => {
  const left = parts.map((part) => (part instanceof Uint8Array ? part.length : part.skipped))
  const take = (wanted: number, copy?: (part: Uint8Array | undefined, n: number) => void) => {
    const at = left.findIndex((n) => n > 0)
    if (at < 0) return 0
    const part = parts[at]!
    const n = Math.min(wanted, left[at]!)
    const start = part instanceof Uint8Array ? part.length - left[at]! : 0
    copy?.(part instanceof Uint8Array ? part.subarray(start, start + n) : undefined, n)
    left[at]! -= n
    return n
  }
  return {
    read: (into) => take(into.length, (part, n) => (part ? into.set(part) : into.fill(0, 0, n))),
    skip: (n) => {
      let skipped = 0
      for (let k = take(n); k > 0; k = take(n - skipped)) skipped += k
      return skipped
    }
  }
}

const nestedArrays = (depth: number) => {
  const g = newGGUF(0, 1).str("k").put(u32(GGUF_TYPE_ARRAY))
  for (let i = 0; i < depth; i++) g.put(u32(GGUF_TYPE_ARRAY), u64(1))
  return g.bytes()
}

test.each([1, 2, 500_000])("arrays nested %i deep are refused, using no stack", (depth) => {
  const refused = read(nestedArrays(depth))
  expect(refused instanceof GgufError && refused.nestedArray).toBe(true)
})

test("honest keys, arrays and tensors still read, a byte order mark being part of its text", () => {
  const g = newGGUF(2, 4)
  g.kv("a.block_count", [7, 9]).kv("tokens", ["x", "yz"]).kv("empty", []).kv("\ufeffname", "\ufeff{{ x }}")
  g.tensor("blk.0.weight", [4, 8]).tensor("blk.1.weight", [16], 1, 128)
  const { values, tensors } = readable(g.bytes())
  expect([...values]).toEqual([
    ["a.block_count", [7, 9]],
    ["empty", []],
    ["\ufeffname", "\ufeff{{ x }}"]
  ])
  expect(tensors.map((t) => [t.name, t.dims, t.type] as unknown)).toEqual([
    ["blk.0.weight", [4, 8], 0],
    ["blk.1.weight", [16], 1]
  ])
})

const longString = (key: string, bytes: number) =>
  new GgufBuilder().str(key).put(u32(GGUF_TYPE_STRING), u64(bytes)).bytes()

test("the strings kept have a budget", () => {
  const template = new Uint8Array(MAX_CHAT_TEMPLATE_BYTES).fill(0x78)
  const count = MAX_KEPT_BYTES / template.length + 8
  const keys = Array.from({ length: count }, (_, i) => longString(`${CHAT_TEMPLATE_KEY}.${i}`, template.length))
  expect(read(joined([newGGUF(0, count).bytes(), ...keys.flatMap((key) => [key, template])]))).toBeInstanceOf(GgufError)
})

test("the bytes stepped over have a budget", () => {
  const parts = Array.from({ length: 8 }, (_, i) => [longString(`k${i}`, 2 ** 30), { skipped: 2 ** 30 }]).flat()
  const refused = parseHeader(
    joined([newGGUF(0, 8).bytes(), ...parts]),
    () => false,
    () => 0,
    false
  )
  expect(refused instanceof GgufError && refused.message).toContain("too large")
})

test("the tensor table has a budget", () => {
  const entry = new GgufBuilder().tensor("", []).bytes()
  const table = new Uint8Array(entry.length * MAX_TENSOR_COUNT)
  for (let i = 0; i < MAX_TENSOR_COUNT; i++) table.set(entry, i * entry.length)
  expect(read(joined([newGGUF(MAX_TENSOR_COUNT, 0).bytes(), table]))).toBeInstanceOf(GgufError)
})

test("a claimed tensor count allocates nothing", () => {
  const data = newGGUF(MAX_TENSOR_COUNT, 0).bytes()
  Bun.gc(true)
  const before = [heapSize(), memoryUsage().current]
  const refused = read(data)
  const grew = [heapSize() - before[0]!, memoryUsage().current - before[1]!]
  expect(refused).toBeInstanceOf(GgufError)
  for (const bytes of grew) expect(bytes).toBeLessThan(8 * 2 ** 20)
})

test.each([1, 2, 3, 4, 5, 6, 7, 8])("no mutation of a header throws or keeps more than the budgets: %d", (run) => {
  const huge = 2 ** 40
  const seeds = [
    new Uint8Array(0),
    new TextEncoder().encode("GGUF"),
    nestedArrays(3),
    newGGUF(huge, huge).bytes(),
    newGGUF(1, 0).tensor("t", [4]).bytes(),
    newGGUF(0, 1).str("tokens").put(u32(GGUF_TYPE_ARRAY), u32(GGUF_TYPE_STRING), u64(huge)).bytes(),
    headerOf({
      "general.architecture": "gemma4",
      "gemma4.block_count": 2,
      "gemma4.attention.head_count": [8, 8],
      "gemma4.attention.sliding_window": 4096
    })
  ]
  let state = 0x9e3779b9 * run
  const random = (n: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % n
  }
  const mutated = () => {
    const seed = seeds[random(seeds.length)]!
    const data = new Uint8Array(seed.length + random(16))
    data.set(seed)
    for (let i = seed.length; i < data.length; i++) data[i] = random(256)
    for (let i = random(4); i >= 0 && data.length > 0; i--) data[random(data.length)] = random(256)
    return data
  }
  for (const data of [...seeds, ...Array.from({ length: 250 }, mutated)]) {
    const header = read(data)
    if (header instanceof GgufError) continue
    expect(header.tensors.length).toBeLessThanOrEqual(MAX_TENSOR_COUNT)
    const kept = [...header.values.values()].filter((v) => typeof v === "string")
    expect(kept.reduce((sum, text) => sum + Buffer.byteLength(text), 0)).toBeLessThanOrEqual(MAX_KEPT_BYTES)
    const geometry = geometryFromMetadata(header.values)
    if (geometry !== undefined) kvCacheBytes(geometry, 65536, 4, "f16", "q8_0")
  }
})
