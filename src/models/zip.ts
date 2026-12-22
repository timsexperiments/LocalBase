// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The names in a ZIP's central directory, read in one bounded piece and without unpacking anything. */
import { Data } from "effect"
import { fstatSync } from "node:fs"
import { readAt } from "../shared/readAt.ts"

const MAX_ZIP_ENTRIES = 65_536
const MAX_DIRECTORY_BYTES = 16 * 2 ** 20

const EOCD64_LOCATOR_SIG = 0x07064b50
const EOCD64_SIG = 0x06064b50
const EOCD_LEN = 22
const CENTRAL_SIG = 0x02014b50
const CENTRAL_LEN = 46
const LOCAL_LEN = 30
const ZIP64_EXTRA_ID = 0x0001
const IN_ZIP64_EXTRA = 0xffffffff
const MAX_INT64 = 2n ** 63n - 1n

/** An archive no honest tool writes. */
export class ZipError extends Data.TaggedError("ZipError")<{ readonly message: string }> {}

const tooManyEntries = () => new ZipError({ message: "it is a ZIP with more entries than any real model" })
const tooLarge = () => new ZipError({ message: "it is a ZIP with a directory larger than any real model's" })

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)
const u16 = (b: Uint8Array, at = 0) => view(b).getUint16(at, true)
const u32 = (b: Uint8Array, at = 0) => view(b).getUint32(at, true)
const u64 = (b: Uint8Array, at = 0) => view(b).getBigUint64(at, true)

interface DirectoryHeader {
  readonly name: Uint8Array
  /** Where the entry's local header and packed data begin and end, from the start of the archive. */
  readonly begin: number
  readonly end: number
  readonly next: number
}

/**
 * The directory header at pos, "cut-short" when b ends inside it, or "format" when there is none,
 * including a size or offset of 0xFFFFFFFF that no zip64 extra field supplies.
 */
const directoryHeader = (b: Uint8Array, pos: number): DirectoryHeader | "cut-short" | "format" => {
  if (b.length - pos < CENTRAL_LEN) return "cut-short"
  const h = b.subarray(pos, pos + CENTRAL_LEN)
  if (u32(h) !== CENTRAL_SIG) return "format"
  const nameLen = u16(h, 28)
  const extraLen = u16(h, 30)
  const next = pos + CENTRAL_LEN + nameLen + extraLen + u16(h, 32)
  if (next > b.length) return "cut-short"
  const variable = b.subarray(pos + CENTRAL_LEN, next)
  // Each value that is maxed out takes the next 8 bytes of the zip64 field, in this order.
  const values = [u32(h, 24), u32(h, 20), u32(h, 42)]
  let extra = variable.subarray(nameLen, nameLen + extraLen)
  let supplied = false
  while (extra.length >= 4) {
    const tag = u16(extra)
    const fieldSize = u16(extra, 2)
    extra = extra.subarray(4)
    if (extra.length < fieldSize) break
    let field = extra.subarray(0, fieldSize)
    extra = extra.subarray(fieldSize)
    if (tag !== ZIP64_EXTRA_ID || supplied) continue
    for (const [i, value] of values.entries()) {
      if (value !== IN_ZIP64_EXTRA) continue
      if (field.length < 8) return "format"
      values[i] = Number(u64(field))
      field = field.subarray(8)
    }
    supplied = true
  }
  const [, packed = 0, begin = 0] = values
  // An uncompressed size of 0xFFFFFFFF alone is accepted (42.zip).
  if (!supplied && (packed === IN_ZIP64_EXTRA || begin === IN_ZIP64_EXTRA)) return "format"
  return { name: variable.subarray(0, nameLen), begin, end: begin + LOCAL_LEN + nameLen + packed, next }
}

const endRecordIn = (b: Uint8Array): number => {
  for (let i = b.length - EOCD_LEN; i >= 0; i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) {
      const commentLen = u16(b, i + 20)
      return commentLen + EOCD_LEN + i > b.length ? -1 : i
    }
  }
  return -1
}

interface Directory {
  readonly records: bigint
  readonly start: number
  readonly end: number
  /** Where the directory begins, from the start of the archive: entries lie before it. */
  readonly offset: number
}

/** Where the central directory is and what it claims, or undefined when the archive is not one to open. */
const findDirectory = (fd: number, size: number): Directory | ZipError | undefined => {
  let block: Uint8Array = new Uint8Array(0)
  let end = -1
  for (const len of [1024, 65 * 1024]) {
    const n = Math.min(len, size)
    block = readAt(fd, n, size - n)
    const p = endRecordIn(block)
    if (p >= 0) {
      block = block.subarray(p)
      end = size - n + p
      break
    }
    if (n === size) break
  }
  if (end < 0) return undefined
  let records = BigInt(u16(block, 10))
  let dirSize = BigInt(u32(block, 12))
  let dirOffset = BigInt(u32(block, 16))
  if (records === 0xffffn || dirSize === 0xffffn || dirOffset === 0xffffffffn) {
    // zip64: a locator right before the end record names the zip64 end record.
    if (end >= 20) {
      const loc = readAt(fd, 20, end - 20)
      if (loc.length === 20 && u32(loc) === EOCD64_LOCATOR_SIG && u32(loc, 4) === 0 && u32(loc, 16) === 1) {
        const p = u64(loc, 8)
        // Past int64 the offset is unusable, and the 32-bit record stands.
        if (p <= MAX_INT64) {
          if (p > BigInt(size)) return undefined
          const rec = readAt(fd, 56, Number(p))
          if (rec.length < 56 || u32(rec) !== EOCD64_SIG) return undefined
          end = Number(p)
          records = u64(rec, 32)
          dirSize = u64(rec, 40)
          dirOffset = u64(rec, 48)
        }
      }
    }
  }
  if (dirSize > MAX_INT64 || dirOffset > MAX_INT64) return undefined
  let base = BigInt(end) - dirSize - dirOffset
  const start = base + dirOffset
  if (start < 0n || start >= BigInt(size)) return undefined
  if (records > BigInt(MAX_ZIP_ENTRIES)) return tooManyEntries()
  if (dirSize > BigInt(MAX_DIRECTORY_BYTES)) return tooLarge()
  // An archive whose end record names the wrong base: a header at the directory's own offset wins.
  if (base > 0n) {
    const first = readAt(fd, CENTRAL_LEN + 3 * 0xffff, Number(dirOffset))
    if (typeof directoryHeader(first, 0) === "object") base = 0n
  }
  return { records, start: Number(base + dirOffset), end, offset: Number(dirOffset) }
}

const layoutProblem = (entries: ReadonlyArray<DirectoryHeader>, dataEnd: number): ZipError | undefined => {
  let previousEnd = 0
  for (const { begin, end } of [...entries].sort((a, b) => a.begin - b.begin || a.end - b.end)) {
    if (begin < previousEnd) return new ZipError({ message: "it is a ZIP with entries over each other" })
    if (end > dataEnd) return new ZipError({ message: "it is a ZIP with an entry outside its data" })
    previousEnd = end
  }
  return undefined
}

/** The raw names in a ZIP's central directory, or undefined when the archive is not one to open. */
export const zipNames = (fd: number): ReadonlyArray<Uint8Array> | ZipError | undefined => {
  const directory = findDirectory(fd, fstatSync(fd).size)
  if (directory === undefined || directory instanceof ZipError) return directory
  const { records, start, end, offset } = directory
  const bytes = readAt(fd, Math.min(end - start, MAX_DIRECTORY_BYTES), start)
  // Headers are read until one is not a header; the count must agree modulo 65536.
  const entries: Array<DirectoryHeader> = []
  for (let pos = 0; ;) {
    const h = directoryHeader(bytes, pos)
    if (h === "cut-short" && bytes.length < end - start) return tooLarge()
    if (typeof h === "string") break
    if (entries.length === MAX_ZIP_ENTRIES) return tooManyEntries()
    entries.push(h)
    pos = h.next
  }
  if (BigInt(entries.length) % 65536n !== records % 65536n) return undefined
  return layoutProblem(entries, offset) ?? entries.map((e) => e.name)
}
