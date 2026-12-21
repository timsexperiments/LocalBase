// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The protobuf wire format, by hand (internal/otlp/wire.go): the few OTLP messages LocalBase writes
 * need no protobuf library. Scalars are written only when set, as protobufjs does for proto3.
 */
import { Data, Result } from "effect"

const encoder = new TextEncoder()

/** A protobuf message being written. */
export class Buf {
  private bytes: Uint8Array = new Uint8Array(64)
  private n = 0

  get length(): number {
    return this.n
  }

  /** The bytes written so far. */
  finish(): Uint8Array {
    return this.bytes.slice(0, this.n)
  }

  private grow(extra: number): void {
    if (this.n + extra <= this.bytes.length) return
    let size = this.bytes.length * 2
    while (size < this.n + extra) size *= 2
    const next = new Uint8Array(size)
    next.set(this.bytes.subarray(0, this.n))
    this.bytes = next
  }

  raw(b: Uint8Array): this {
    this.grow(b.length)
    this.bytes.set(b, this.n)
    this.n += b.length
    return this
  }

  /** Appends another message's bytes. */
  append(b: Buf): this {
    return this.raw(b.bytes.subarray(0, b.n))
  }

  /** An unsigned varint; a bigint carries the full 64 bits. */
  varint(v: number | bigint): this {
    let x = typeof v === "bigint" ? BigInt.asUintN(64, v) : BigInt.asUintN(64, BigInt(v))
    this.grow(10)
    while (x >= 0x80n) {
      this.bytes[this.n++] = Number(x & 0x7fn) | 0x80
      x >>= 7n
    }
    this.bytes[this.n++] = Number(x)
    return this
  }

  tag(field: number, wire: number): this {
    return this.varint(field * 8 + wire)
  }

  uint(field: number, v: number | bigint): this {
    if (v !== 0 && v !== 0n) this.tag(field, 0).varint(v)
    return this
  }

  /** A varint field even when it is zero, as protobufjs writes one the JS transformer sets. */
  uintAlways(field: number, v: number | bigint): this {
    return this.tag(field, 0).varint(v)
  }

  fixed64(field: number, v: bigint): this {
    if (v === 0n) return this
    this.tag(field, 1)
    this.grow(8)
    new DataView(this.bytes.buffer).setBigUint64(this.n, BigInt.asUintN(64, v), true)
    this.n += 8
    return this
  }

  fixed32(field: number, v: number): this {
    if (v === 0) return this
    this.tag(field, 5)
    this.grow(4)
    new DataView(this.bytes.buffer).setUint32(this.n, v >>> 0, true)
    this.n += 4
    return this
  }

  double(field: number, v: number): this {
    this.tag(field, 1)
    this.grow(8)
    new DataView(this.bytes.buffer).setFloat64(this.n, v, true)
    this.n += 8
    return this
  }

  bytesField(field: number, v: Uint8Array): this {
    if (v.length === 0) return this
    return this.tag(field, 2).varint(v.length).raw(v)
  }

  /** A string's length and bytes, without a tag (an AnyValue's string, written even when empty). */
  bytesFieldAlways(v: string): this {
    const b = encoder.encode(v)
    return this.varint(b.length).raw(b)
  }

  str(field: number, v: string): this {
    if (v === "") return this
    return this.bytesField(field, encoder.encode(v))
  }

  /** A nested message, written even when it is empty. */
  message(field: number, m: Buf): this {
    return this.tag(field, 2).varint(m.n).append(m)
  }
}

/** One decoded protobuf field: `value` for varint, fixed64 and fixed32, `bytes` for length-delimited. */
export interface Field {
  readonly num: number
  readonly wire: number
  readonly value: bigint
  readonly bytes: Uint8Array
}

export class WireError extends Data.TaggedError("WireError")<{ readonly message: string }> {}

const EMPTY = new Uint8Array(0)

/** binary.Uvarint: the value and the bytes read, or n <= 0 when it is cut short or overflows. */
const uvarint = (b: Uint8Array, at: number): { readonly v: bigint; readonly n: number } => {
  let x = 0n
  let s = 0n
  for (let i = 0; at + i < b.length; i++) {
    if (i === 10) return { v: 0n, n: -(i + 1) }
    const c = b[at + i] ?? 0
    if (c < 0x80) {
      if (i === 9 && c > 1) return { v: 0n, n: -(i + 1) }
      return { v: x | (BigInt(c) << s), n: i + 1 }
    }
    x |= BigInt(c & 0x7f) << s
    s += 7n
  }
  return { v: 0n, n: 0 }
}

/** Decodes one message level. */
export const fields = (b: Uint8Array): Result.Result<Array<Field>, WireError> => {
  const out: Array<Field> = []
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let at = 0
  const fail = (message: string) => Result.fail(new WireError({ message }))
  while (at < b.length) {
    const key = uvarint(b, at)
    if (key.n <= 0) return fail("bad tag")
    at += key.n
    const num = Number(key.v >> 3n)
    const wire = Number(key.v & 7n)
    switch (wire) {
      case 0: {
        const v = uvarint(b, at)
        if (v.n <= 0) return fail("bad varint")
        at += v.n
        out.push({ num, wire, value: v.v, bytes: EMPTY })
        break
      }
      case 1:
        if (b.length - at < 8) return fail("short fixed64")
        out.push({ num, wire, value: view.getBigUint64(at, true), bytes: EMPTY })
        at += 8
        break
      case 5:
        if (b.length - at < 4) return fail("short fixed32")
        out.push({ num, wire, value: BigInt(view.getUint32(at, true)), bytes: EMPTY })
        at += 4
        break
      case 2: {
        const l = uvarint(b, at)
        if (l.n <= 0 || BigInt(b.length - at - l.n) < l.v) return fail("bad length")
        const start = at + l.n
        const end = start + Number(l.v)
        out.push({ num, wire, value: 0n, bytes: b.subarray(start, end) })
        at = end
        break
      }
      default:
        return fail("unsupported wire type")
    }
  }
  return Result.succeed(out)
}
