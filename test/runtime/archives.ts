// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Writes tar.gz archives, including ones no honest tool writes. */
import { gzipSync } from "node:zlib"

export interface TarEntry {
  readonly name: string
  readonly link?: string
  readonly body?: string
  readonly dir?: boolean
}

const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, "0") + "\0"

const header = (entry: TarEntry, size: number) => {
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

export const tarGz = (entries: ReadonlyArray<TarEntry>): Uint8Array<ArrayBuffer> => {
  const blocks = entries.flatMap((entry) => {
    const body = Buffer.from(entry.body ?? "")
    return [header(entry, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}
