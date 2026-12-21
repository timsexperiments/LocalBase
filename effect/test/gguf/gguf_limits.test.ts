// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/gguf/gguf_limits_test.go
import { describe, expect, test } from "bun:test"
import { heapSize, memoryUsage } from "bun:jsc"
import {
  bytesSource,
  CHAT_TEMPLATE_KEY,
  GGUF_TYPE_ARRAY,
  GGUF_TYPE_STRING,
  GgufError,
  MAX_CHAT_TEMPLATE_BYTES,
  MAX_KEPT_BYTES,
  MAX_TENSOR_COUNT,
  parseHeader,
  type ByteSource
} from "../../src/gguf/gguf.ts"
import { GgufBuilder, GGUF_MAGIC, nestedArrays, newGGUF, parseAll, u32, u64 } from "./builder.ts"

/** Sources read one after another, like io.MultiReader; skip steps over what each can. */
const multiSource = (parts: ReadonlyArray<ByteSource>): ByteSource => {
  let i = 0
  return {
    read: (buf) => {
      while (i < parts.length) {
        const n = parts[i]!.read(buf)
        if (n > 0) return n
        i++
      }
      return 0
    },
    skip: (n) => {
      let left = n
      while (left > 0 && i < parts.length) {
        const p = parts[i]!
        let k = 0
        if (p.skip !== undefined) k = p.skip(left)
        else {
          const buf = new Uint8Array(Math.min(left, 1 << 20))
          k = p.read(buf)
        }
        if (k === 0) i++
        left -= k
      }
      return n - left
    }
  }
}

/** n zero bytes, steppable without producing them. */
const zeros = (n: number): ByteSource => {
  let left = n
  return {
    read: (buf) => {
      const k = Math.min(buf.length, left)
      buf.fill(0, 0, k)
      left -= k
      return k
    },
    skip: (k) => {
      const s = Math.min(k, left)
      left -= s
      return s
    }
  }
}

const isError = (r: unknown): r is GgufError => r instanceof GgufError

describe("gguf limits", () => {
  test("nested arrays are refused", () => {
    for (const depth of [1, 2, 1000]) {
      const r = parseAll(nestedArrays(depth))
      expect(isError(r) && r.nestedArray).toBe(true)
    }
  })

  // The reader's stack does not grow with its input.
  test("deep nesting uses no stack", () => {
    const r = parseAll(nestedArrays(500_000))
    expect(isError(r) && r.nestedArray).toBe(true)
  })

  // Honest arrays still read: scalars, and strings to skip.
  test("arrays still read", () => {
    const g = newGGUF(0, 3)
      .str("a.block_count")
      .put(u32(GGUF_TYPE_ARRAY), u32(4), u64(2), u32(7), u32(9))
      .str("tokens")
      .put(u32(GGUF_TYPE_ARRAY), u32(GGUF_TYPE_STRING), u64(2))
      .str("x")
      .str("yz")
      .str("empty")
      .put(u32(GGUF_TYPE_ARRAY), u32(4), u64(0))
    const r = parseAll(g.bytes())
    if (isError(r)) throw r
    expect(r.values.get("a.block_count")).toEqual([7, 9])
    expect(r.values.get("empty")).toEqual([])
    expect(r.values.has("tokens")).toBe(false)
  })

  // Kept strings have a total budget, so memory does not follow the file's size.
  test("kept strings have a budget", () => {
    const value = new Uint8Array(MAX_CHAT_TEMPLATE_BYTES).fill(0x78)
    const n = MAX_KEPT_BYTES / MAX_CHAT_TEMPLATE_BYTES + 8
    const parts: Array<ByteSource> = [bytesSource(newGGUF(0, n).bytes())]
    for (let i = 0; i < n; i++) {
      const key = new GgufBuilder().str(`${CHAT_TEMPLATE_KEY}.${i}`).put(u32(GGUF_TYPE_STRING), u64(value.length))
      parts.push(bytesSource(key.bytes()), bytesSource(value))
    }
    const r = parseAll(multiSource(parts))
    expect(isError(r)).toBe(true)
  })

  // A header cannot ask for most of a huge file to be read just to step over it.
  test("skipped bytes have a budget", () => {
    const huge = 2 ** 30
    const parts: Array<ByteSource> = [
      bytesSource(new GgufBuilder().put(u32(GGUF_MAGIC), u32(3), u64(0), u64(8)).bytes())
    ]
    for (let i = 0; i < 8; i++) {
      parts.push(bytesSource(new GgufBuilder().str(`k${i}`).put(u32(GGUF_TYPE_STRING), u64(huge)).bytes()), zeros(huge))
    }
    const r = parseHeader(
      multiSource(parts),
      () => false,
      () => 0,
      false
    )
    expect(isError(r) && r.message.includes("too large")).toBe(true)
  })

  // The tensor table grows with entries that arrive, not with the number claimed.
  // Go bounds cumulative allocation (TotalAlloc) by 8 MiB. Bun has no cumulative
  // counter, so this bounds both the JS heap and the native allocator's growth by
  // the same 8 MiB, from a collected heap and with no collection forced between.
  test("tensor table does not trust its count", () => {
    const data = newGGUF(MAX_TENSOR_COUNT, 0).bytes()
    Bun.gc(true)
    const heapBefore = heapSize()
    const nativeBefore = memoryUsage().current
    const r = parseAll(data)
    const heapGrew = heapSize() - heapBefore
    const nativeGrew = memoryUsage().current - nativeBefore
    expect(isError(r)).toBe(true)
    expect(heapGrew).toBeLessThan(8 * 2 ** 20)
    expect(nativeGrew).toBeLessThan(8 * 2 ** 20)
  })

  // Go keeps a string's bytes as they are: a leading BOM is part of the key or value.
  test("a leading BOM is kept", () => {
    const data = newGGUF(0, 2)
      .str("\ufeffgeneral.architecture")
      .put(u32(GGUF_TYPE_STRING))
      .str("llama")
      .str("tokenizer.chat_template")
      .put(u32(GGUF_TYPE_STRING))
      .str("\ufeff{{ x }}")
      .bytes()
    const r = parseAll(data)
    if (isError(r)) throw r
    expect([...r.values.keys()]).toEqual(["\ufeffgeneral.architecture", "tokenizer.chat_template"])
    expect(r.values.get("tokenizer.chat_template")).toBe("\ufeff{{ x }}")
    const arch = parseHeader(
      bytesSource(data),
      (k) => k === "general.architecture",
      () => 1024,
      false
    )
    if (isError(arch)) throw arch
    expect(arch.values.size).toBe(0)
  })

  test("tensor table has a budget", () => {
    const entry = new GgufBuilder().str("").put(u32(0), u32(0), u64(0)).bytes()
    const header = newGGUF(MAX_TENSOR_COUNT, 0).bytes()
    const data = new Uint8Array(header.length + entry.length * MAX_TENSOR_COUNT)
    data.set(header)
    for (let i = 0; i < MAX_TENSOR_COUNT; i++) data.set(entry, header.length + i * entry.length)
    const r = parseAll(data)
    expect(isError(r)).toBe(true)
  })

  // Real tables still read.
  test("tensor table still reads", () => {
    const g = newGGUF(2, 0)
      .str("blk.0.weight")
      .put(u32(2), u64(4), u64(8), u32(0), u64(0))
      .str("blk.1.weight")
      .put(u32(1), u64(16), u32(1), u64(128))
    const r = parseAll(g.bytes())
    if (isError(r)) throw r
    expect(r.tensors.length).toBe(2)
    expect(r.tensors[1]!.name).toBe("blk.1.weight")
    expect(r.tensors[0]!.dims[1]).toBe(8)
  })
})
