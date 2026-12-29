// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Writes GGUF files, including ones no honest tool writes. */
import * as fs from "node:fs"
import { GGUF_TYPE_ARRAY, GGUF_TYPE_STRING } from "../../src/gguf/gguf.ts"

export type Put = { readonly u8: number } | { readonly u32: number } | { readonly u64: number | bigint }

export const u32 = (v: number): Put => ({ u32: v })
export const u64 = (v: number | bigint): Put => ({ u64: v })

export type Scalar = string | boolean | number | { readonly u64: number | bigint }
/** A value of a key; a number is a uint32, and an array holds values of one type. */
export type KV = Scalar | ReadonlyArray<Scalar>

const TYPE_U32 = 4
const TYPE_BOOL = 7
const TYPE_U64 = 10
const typeOf = (v: Scalar) =>
  typeof v === "string"
    ? GGUF_TYPE_STRING
    : typeof v === "boolean"
      ? TYPE_BOOL
      : typeof v === "number"
        ? TYPE_U32
        : TYPE_U64

export const GGUF_MAGIC = 0x46554747

export class GgufBuilder {
  private readonly parts: Array<Uint8Array> = []

  put(...values: ReadonlyArray<Put>): this {
    for (const v of values) {
      const bytes = Buffer.alloc("u8" in v ? 1 : "u32" in v ? 4 : 8)
      if ("u8" in v) bytes.writeUInt8(v.u8)
      else if ("u32" in v) bytes.writeUInt32LE(v.u32)
      else bytes.writeBigUInt64LE(BigInt(v.u64))
      this.parts.push(bytes)
    }
    return this
  }

  str(s: string): this {
    const bytes = new TextEncoder().encode(s)
    this.put(u64(bytes.length))
    this.parts.push(bytes)
    return this
  }

  private scalar(v: Scalar): this {
    if (typeof v === "string") return this.str(v)
    return this.put(typeof v === "boolean" ? { u8: v ? 1 : 0 } : typeof v === "number" ? u32(v) : v)
  }

  kv(key: string, value: KV): this {
    this.str(key)
    if (typeof value !== "object" || "u64" in value) return this.put(u32(typeOf(value))).scalar(value)
    this.put(u32(GGUF_TYPE_ARRAY), u32(typeOf(value[0] ?? 0)), u64(value.length))
    for (const v of value) this.scalar(v)
    return this
  }

  tensor(name: string, dims: ReadonlyArray<number>, type = 0, offset = 0): this {
    return this.str(name).put(u32(dims.length), ...dims.map(u64), u32(type), u64(offset))
  }

  bytes(): Uint8Array {
    return Buffer.concat(this.parts)
  }
}

/** A builder with the GGUF v3 preamble. */
export const newGGUF = (tensors: number | bigint, keys: number | bigint) =>
  new GgufBuilder().put(u32(GGUF_MAGIC), u32(3), u64(tensors), u64(keys))

/** A GGUF header of these keys and no tensors. */
export const headerOf = (values: Readonly<Record<string, KV>>) => {
  const entries = Object.entries(values)
  return entries.reduce((g, [key, value]) => g.kv(key, value), newGGUF(0, entries.length)).bytes()
}

/** Writes such a header, padded with zeros to size bytes. */
export const writeGGUF = (path: string, values: Readonly<Record<string, KV>>, size = 0) => {
  fs.writeFileSync(path, headerOf(values), { mode: 0o600 })
  if (fs.statSync(path).size < size) fs.truncateSync(path, size)
}

/** Gives a test model's sparse file a header that says how much memory its conversations take. */
export const writeShape = (path: string) =>
  writeGGUF(
    path,
    {
      "general.architecture": "qwen2",
      "qwen2.block_count": 28,
      "qwen2.embedding_length": 1536,
      "qwen2.attention.head_count": 12,
      "qwen2.attention.head_count_kv": 2
    },
    fs.statSync(path).size
  )
