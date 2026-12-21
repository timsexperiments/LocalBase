// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the models tests: temporary directories and GGUF headers (internal/testutil.GGUF). */
import { afterAll } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { newGGUF, u32, u64 } from "../gguf/builder.ts"

const dirs: Array<string> = []

afterAll(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** A fresh directory, removed after the test file. */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-models-")))
  dirs.push(d)
  return d
}

/** A GGUF value as Go's testutil.GGUF writes it: string, bool, int (uint32) or uint64. */
export type KV = string | boolean | number | { readonly u64: number | bigint }

/** Writes a GGUF v3 header holding kv (keys sorted), padded with zeros to size bytes. */
export const writeGGUF = (path: string, kv: Readonly<Record<string, KV>>, size: number): void => {
  const keys = Object.keys(kv).sort()
  const g = newGGUF(0, keys.length)
  for (const k of keys) {
    g.str(k)
    const v = kv[k]
    if (typeof v === "string") g.put(u32(8)).str(v)
    else if (typeof v === "boolean") g.put(u32(7), { u8: v ? 1 : 0 })
    else if (typeof v === "number") g.put(u32(4), u32(v))
    else if (v !== undefined) g.put(u32(10), u64(v.u64))
  }
  let b = g.bytes()
  if (b.length < size) b = Buffer.concat([b, new Uint8Array(size - b.length)])
  fs.writeFileSync(path, b)
}

/** A ZIP of stored entries, each holding "bytes", as Go's zip.Writer writes one. */
export const zipOf = (...names: ReadonlyArray<string>): Uint8Array => {
  const parts: Array<Uint8Array> = []
  const central: Array<Uint8Array> = []
  const body = new TextEncoder().encode("bytes")
  const crc = Bun.hash.crc32(body)
  let offset = 0
  const le = (n: number, size: 2 | 4) => {
    const b = new Uint8Array(size)
    const v = new DataView(b.buffer)
    if (size === 2) v.setUint16(0, n, true)
    else v.setUint32(0, n, true)
    return b
  }
  for (const name of names) {
    const nb = new TextEncoder().encode(name)
    const local = Buffer.concat([
      le(0x04034b50, 4),
      le(20, 2),
      le(0x800, 2),
      le(0, 2),
      le(0, 2),
      le(0, 2),
      le(crc, 4),
      le(body.length, 4),
      le(body.length, 4),
      le(nb.length, 2),
      le(0, 2),
      nb,
      body
    ])
    central.push(
      Buffer.concat([
        le(0x02014b50, 4),
        le(20, 2),
        le(20, 2),
        le(0x800, 2),
        le(0, 2),
        le(0, 2),
        le(0, 2),
        le(crc, 4),
        le(body.length, 4),
        le(body.length, 4),
        le(nb.length, 2),
        le(0, 2),
        le(0, 2),
        le(0, 2),
        le(0, 2),
        le(0, 4),
        le(offset, 4),
        nb
      ])
    )
    parts.push(local)
    offset += local.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.concat([
    le(0x06054b50, 4),
    le(0, 2),
    le(0, 2),
    le(names.length, 2),
    le(names.length, 2),
    le(dir.length, 4),
    le(offset, 4),
    le(0, 2)
  ])
  return Buffer.concat([...parts, dir, end])
}
