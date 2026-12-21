// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Writes GGUF headers, including ones no honest tool writes (the Go tests'
 * ggufBuilder). Values are typed explicitly, as Go's binary.Write takes them.
 */
import {
  bytesSource,
  GGUF_TYPE_ARRAY,
  MAX_CHAT_TEMPLATE_BYTES,
  parseHeader,
  type ByteSource
} from "../../src/gguf/gguf.ts"

export type Put =
  { readonly u8: number } | { readonly u32: number } | { readonly u64: number | bigint } | { readonly f32: number }

export const u32 = (v: number): Put => ({ u32: v })
export const u64 = (v: number | bigint): Put => ({ u64: v })

export const GGUF_MAGIC = 0x46554747

export class GgufBuilder {
  private readonly parts: Array<Uint8Array> = []

  put(...vs: ReadonlyArray<Put>): this {
    for (const v of vs) {
      if ("u8" in v) this.parts.push(Uint8Array.of(v.u8))
      else if ("u32" in v) {
        const b = new Uint8Array(4)
        new DataView(b.buffer).setUint32(0, v.u32, true)
        this.parts.push(b)
      } else if ("u64" in v) {
        const b = new Uint8Array(8)
        new DataView(b.buffer).setBigUint64(0, BigInt(v.u64), true)
        this.parts.push(b)
      } else {
        const b = new Uint8Array(4)
        new DataView(b.buffer).setFloat32(0, v.f32, true)
        this.parts.push(b)
      }
    }
    return this
  }

  str(s: string): this {
    const bytes = new TextEncoder().encode(s)
    this.put(u64(bytes.length))
    this.parts.push(bytes)
    return this
  }

  bytes(): Uint8Array {
    return Buffer.concat(this.parts)
  }
}

/** A builder with the GGUF v3 preamble. */
export const newGGUF = (tensors: number | bigint, keys: number | bigint) =>
  new GgufBuilder().put(u32(GGUF_MAGIC), u32(3), u64(tensors), u64(keys))

/** parseHeader keeping every key and the tensor table, as the Go tests' parseAll. */
export const parseAll = (src: ByteSource | Uint8Array) =>
  parseHeader(
    src instanceof Uint8Array ? bytesSource(src) : src,
    () => true,
    () => MAX_CHAT_TEMPLATE_BYTES,
    true
  )

/** An array of arrays, depth levels deep. */
export const nestedArrays = (depth: number) => {
  const g = newGGUF(0, 1).str("k").put(u32(GGUF_TYPE_ARRAY))
  for (let i = 0; i < depth; i++) g.put(u32(GGUF_TYPE_ARRAY), u64(1))
  return g.bytes()
}
