// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Writes tar.gz and zip archives, including ones no honest tool writes. */
import { crc32, gzipSync } from "node:zlib"

export interface Entry {
  readonly name: string
  readonly link?: string
  readonly body?: string
  readonly dir?: boolean
}

const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, "0") + "\0"

const header = (entry: Entry, size: number) => {
  const block = Buffer.alloc(512)
  const type = entry.dir === true ? "5" : entry.link !== undefined ? "2" : "0"
  const fields: ReadonlyArray<readonly [number, string]> = [
    [0, entry.name],
    [100, octal(0o755, 8) + octal(0, 8) + octal(0, 8) + octal(size, 12) + octal(0, 12) + " ".repeat(8) + type],
    [157, entry.link ?? ""],
    [257, "ustar\x0000"]
  ]
  for (const [at, text] of fields) block.write(text, at)
  const sum = block.reduce((total, byte) => total + byte, 0)
  block.write(octal(sum, 7) + " ", 148)
  return block
}

export const tarGz = (entries: ReadonlyArray<Entry>): Uint8Array<ArrayBuffer> => {
  const blocks = entries.flatMap((entry) => {
    const body = Buffer.from(entry.body ?? "")
    return [header(entry, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

const [REGULAR, LINK] = [0o100755, 0o120777]
const u16 = (n: number) => [n & 0xff, (n >>> 8) & 0xff]
const u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)]

/** A zip whose files are stored as they are; one with a `crc` claims that checksum. */
export const zip = (entries: ReadonlyArray<Entry & { readonly crc?: number }>): Uint8Array<ArrayBuffer> => {
  const [files, directory]: [Array<Buffer>, Array<Buffer>] = [[], []]
  let at = 0
  for (const { name, link, body = "", crc } of entries) {
    const data = Buffer.from(link ?? body)
    const described = [...u16(20), ...u16(0), ...u16(0), ...u32(0), ...u32(crc ?? crc32(data))]
    const sizes = [...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)]
    const mode = u32((link === undefined ? REGULAR : LINK) * 2 ** 16)
    const local = Buffer.from([0x50, 0x4b, 3, 4, ...described, ...sizes, ...Buffer.from(name), ...data])
    directory.push(
      Buffer.from([
        ...[0x50, 0x4b, 1, 2, 20, 3, ...described, ...sizes, ...u16(0), ...u16(0), ...u16(0), ...mode, ...u32(at)],
        ...Buffer.from(name)
      ])
    )
    files.push(local)
    at += local.length
  }
  const listed = Buffer.concat(directory)
  const count = u16(entries.length)
  const end = [0x50, 0x4b, 5, 6, ...u32(0), ...count, ...count, ...u32(listed.length), ...u32(at), ...u16(0)]
  return new Uint8Array(Buffer.concat([...files, listed, Buffer.from(end)]))
}
