// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Taking the binary out of a release archive (internal/upgrade/upgrade.go: extractTarGz, extractZip,
 * writeBinary): one exact plain name is ever taken, a path with a directory in it never matches, and
 * the entry must be a regular file. What is taken is bounded.
 *
 * Neither reader holds an archive in memory: the tar is read as a gunzip stream, the zip by its
 * central directory and then the one entry's bytes.
 */
import { Data } from "effect"
import * as fs from "node:fs"
import { Readable } from "node:stream"
import * as zlib from "node:zlib"
import { pathError } from "../gguf/gguf.ts"

/**
 * Why an archive gave no binary: Go's words. This module is Promise code (prepare runs it under
 * Effect.tryPromise), so it is thrown here and becomes an UpgradeError there.
 */
export class ArchiveError extends Data.TaggedError("ArchiveError")<{ readonly message: string }> {}

const archiveError = (message: string): ArchiveError => new ArchiveError({ message })

/** io.ErrUnexpectedEOF, as Go's readers report a stream that stops short. */
const UNEXPECTED_EOF = "unexpected EOF"

/**
 * A stream error in Go's words where they are known: zlib's truncated input is Go's unexpected EOF.
 * Other zlib errors keep zlib's text (Go's flate words name byte offsets zlib does not report).
 */
const streamError = (e: unknown): Error => {
  if (e instanceof ArchiveError) return e
  const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : ""
  if (code === "Z_BUF_ERROR") return new Error(UNEXPECTED_EOF)
  return e instanceof Error ? e : new Error(String(e))
}

/** The chunks of a byte stream, checked to be bytes (a Node stream's iterator is untyped). */
async function* bytesOf(stream: AsyncIterable<unknown>): AsyncGenerator<Uint8Array> {
  for await (const c of stream) {
    if (!(c instanceof Uint8Array)) throw new Error("the stream gave something other than bytes")
    yield c
  }
}

/** An entry's plain name, or "" for anything with a directory in it (Go's archiveName). */
export const archiveName = (name: string): string => {
  const clean = name.startsWith("./") ? name.slice(2) : name
  if (clean === "" || clean.includes("/") || clean.includes("\\")) return ""
  return clean
}

/** A file operation's error as Go's *PathError reads ("open <path>: file exists"). */
const fileError = (op: string, path: string, e: unknown): Error =>
  // EEXIST (O_EXCL) is the one this adds to pathError's table.
  typeof e === "object" && e !== null && "code" in e && e.code === "EEXIST"
    ? new Error(`${op} ${path}: file exists`)
    : new Error(pathError(op, path, e).message)

/**
 * Writes the binary from chunks, mode 0755, refusing more than limit bytes (Go's writeBinary). As in
 * Go, a close error counts only when the copy went well.
 */
const writeBinary = async (out: string, chunks: AsyncIterable<Uint8Array>, limit: number): Promise<void> => {
  let fd: number
  try {
    fd = fs.openSync(out, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o755)
  } catch (e) {
    throw fileError("open", out, e)
  }
  let n = 0
  try {
    for await (const chunk of chunks) {
      const room = limit + 1 - n
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk
      try {
        for (let off = 0; off < part.length;) off += fs.writeSync(fd, part, off)
      } catch (e) {
        throw fileError("write", out, e)
      }
      n += part.length
      if (n > limit) break
    }
  } catch (e) {
    try {
      fs.closeSync(fd)
    } catch {
      // The copy's error is the one reported.
    }
    throw e
  }
  try {
    fs.closeSync(fd)
  } catch (e) {
    throw fileError("close", out, e)
  }
  if (n > limit) throw archiveError("the binary is over the size limit")
  try {
    fs.chmodSync(out, 0o755)
  } catch (e) {
    throw fileError("chmod", out, e)
  }
}

// ---- tar.gz -------------------------------------------------------------------------------------

const BLOCK = 512
const TYPE_REG = 0x30 // '0'
const TYPE_REG_A = 0x00 // '\x00', read as '0' (or a directory for a name ending in /)

/** Reads exactly n bytes, or fewer at the end of the stream. */
class ByteReader {
  private buf: Uint8Array = new Uint8Array(0)
  private done = false
  constructor(private readonly it: AsyncIterator<Uint8Array>) {}

  private async fill(n: number): Promise<void> {
    while (this.buf.length < n && !this.done) {
      const r = await this.it.next()
      if (r.done === true) {
        this.done = true
        break
      }
      const next = new Uint8Array(this.buf.length + r.value.length)
      next.set(this.buf)
      next.set(r.value, this.buf.length)
      this.buf = next
    }
  }

  async read(n: number): Promise<Uint8Array> {
    await this.fill(n)
    const out = this.buf.subarray(0, Math.min(n, this.buf.length))
    this.buf = this.buf.subarray(out.length)
    return out
  }

  /** n bytes as chunks, without holding them all. */
  async *stream(n: number): AsyncGenerator<Uint8Array> {
    let left = n
    while (left > 0) {
      if (this.buf.length === 0) await this.fill(1)
      if (this.buf.length === 0) throw new Error(UNEXPECTED_EOF)
      const take = Math.min(left, this.buf.length)
      const out = this.buf.subarray(0, take)
      this.buf = this.buf.subarray(take)
      left -= take
      yield out
    }
  }

  async skip(n: number): Promise<void> {
    for await (const _ of this.stream(n)) {
      // discarded
    }
  }
}

const latin = new TextDecoder("latin1")
const utf8 = new TextDecoder()

const cString = (b: Uint8Array): string => {
  const end = b.indexOf(0)
  return utf8.decode(end < 0 ? b : b.subarray(0, end))
}

/** A tar numeric field: octal text, or base-256 when the high bit is set. */
const tarNumber = (b: Uint8Array): number => {
  if (b.length > 0 && ((b[0] ?? 0) & 0x80) !== 0) {
    let n = BigInt((b[0] ?? 0) & 0x7f)
    for (let i = 1; i < b.length; i++) n = (n << 8n) | BigInt(b[i] ?? 0)
    if (n > BigInt(Number.MAX_SAFE_INTEGER))
      throw archiveError("the archive could not be read: archive/tar: invalid tar header")
    return Number(n)
  }
  const text = latin.decode(b).replace(/\0.*$/s, "").trim()
  if (text === "") return 0
  if (!/^[0-7]+$/.test(text)) throw archiveError("the archive could not be read: archive/tar: invalid tar header")
  return parseInt(text, 8)
}

const checksumOK = (h: Uint8Array): boolean => {
  const want = tarNumber(h.subarray(148, 156))
  let unsigned = 0
  let signed = 0
  for (let i = 0; i < BLOCK; i++) {
    const c = i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0)
    unsigned += c
    signed += c >= 0x80 ? c - 256 : c
  }
  return want === unsigned || want === signed
}

/** PAX records: "<len> <key>=<value>\n". */
const paxRecords = (b: Uint8Array): Map<string, string> => {
  const out = new Map<string, string>()
  const text = utf8.decode(b)
  let i = 0
  while (i < text.length) {
    const sp = text.indexOf(" ", i)
    if (sp < 0) break
    const len = parseInt(text.slice(i, sp), 10)
    if (!Number.isFinite(len) || len <= 0)
      throw archiveError("the archive could not be read: archive/tar: invalid tar header")
    const rec = text.slice(sp + 1, i + len - 1)
    const eq = rec.indexOf("=")
    if (eq > 0) out.set(rec.slice(0, eq), rec.slice(eq + 1))
    i += len
  }
  return out
}

const padded = (n: number): number => Math.ceil(n / BLOCK) * BLOCK

/** Takes the entry called name out of a .tar.gz into out (Go's extractTarGz). */
export const extractTarGz = async (archive: string, name: string, out: string, limit: number): Promise<void> => {
  const gunzip = fs.createReadStream(archive).pipe(zlib.createGunzip())
  const r = new ByteReader(bytesOf(gunzip))
  let longName: string | undefined
  let pax: Map<string, string> | undefined
  // Go's tr.Next: every error up to the matched entry is "the archive could not be read". What
  // writeBinary meets after that (the body's read, the file's open and write) comes back as it is.
  const next = async (): Promise<number> => {
    for (;;) {
      const h = await r.read(BLOCK)
      if (h.length === 0 || h.every((c) => c === 0)) throw archiveError(`the archive does not hold ${name}`)
      if (h.length < BLOCK) throw archiveError("the archive could not be read: unexpected EOF")
      if (!checksumOK(h)) throw archiveError("the archive could not be read: archive/tar: invalid tar header")
      let type = h[156] ?? 0
      let size = tarNumber(h.subarray(124, 136))
      let entry = cString(h.subarray(0, 100))
      const magic = latin.decode(h.subarray(257, 263))
      if (magic === "ustar\0") {
        const prefix = cString(h.subarray(345, 500))
        if (prefix !== "") entry = prefix + "/" + entry
      }
      // Headers that describe the next entry.
      if (type === 0x78 /* x */ || type === 0x67 /* g */ || type === 0x4c /* L */ || type === 0x4b /* K */) {
        const body = new Uint8Array(size)
        let off = 0
        for await (const c of r.stream(size)) {
          body.set(c, off)
          off += c.length
        }
        await r.skip(padded(size) - size)
        if (type === 0x78) pax = paxRecords(body)
        if (type === 0x4c) longName = cString(body)
        continue
      }
      if (longName !== undefined) entry = longName
      if (pax !== undefined) {
        const path = pax.get("path")
        if (path !== undefined) entry = path
        const s = pax.get("size")
        if (s !== undefined && /^\d+$/.test(s)) size = parseInt(s, 10)
      }
      longName = undefined
      pax = undefined
      if (type === TYPE_REG_A) type = entry.endsWith("/") ? 0x35 : TYPE_REG
      if (archiveName(entry) !== name) {
        await r.skip(padded(size))
        continue
      }
      if (type !== TYPE_REG) throw archiveError(`${name} in the archive is not a regular file`)
      return size
    }
  }
  try {
    let size: number
    try {
      size = await next()
    } catch (e) {
      if (e instanceof ArchiveError) throw e
      throw archiveError(`the archive could not be read: ${streamError(e).message}`)
    }
    try {
      await writeBinary(out, r.stream(size), limit)
    } catch (e) {
      throw streamError(e)
    }
  } finally {
    gunzip.destroy()
  }
}

// ---- zip ----------------------------------------------------------------------------------------

const NOT_ZIP = "the archive could not be read: zip: not a valid zip file"

interface ZipEntry {
  readonly name: string
  readonly method: number
  readonly crc: number
  /** General purpose flag bit 3: sizes and CRC also follow the data, in a data descriptor. */
  readonly descriptor: boolean
  readonly compressed: number
  readonly size: number
  readonly localOffset: number
  readonly regular: boolean
}

const S_IFMT = 0xf000
const S_IFREG = 0x8000

/** Go's FileHeader.Mode().IsRegular() for an entry. */
const isRegular = (madeBy: number, external: number, name: string): boolean => {
  if (name.endsWith("/")) return false
  const creator = madeBy >> 8
  if (creator === 3 || creator === 19) {
    const mode = external >>> 16
    const type = mode & S_IFMT
    return type === 0 || type === S_IFREG
  }
  if (creator === 0 || creator === 11) return (external & 0x10) === 0
  return true
}

const readAt = (fd: number, pos: number, n: number): Uint8Array => {
  const b = new Uint8Array(n)
  let got = 0
  while (got < n) {
    const r = fs.readSync(fd, b, got, n - got, pos + got)
    if (r === 0) break
    got += r
  }
  return b.subarray(0, got)
}

const zipEntries = (fd: number): Array<ZipEntry> => {
  const size = fs.fstatSync(fd).size
  const tailLen = Math.min(size, 22 + 0xffff)
  const tail = readAt(fd, size - tailLen, tailLen)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw archiveError(NOT_ZIP)
  const ev = new DataView(tail.buffer, tail.byteOffset + eocd, 22)
  const count = ev.getUint16(10, true)
  const dirSize = ev.getUint32(12, true)
  const dirOffset = ev.getUint32(16, true)
  if (dirOffset + dirSize > size) throw archiveError(NOT_ZIP)
  const dir = readAt(fd, dirOffset, dirSize)
  const out: Array<ZipEntry> = []
  let p = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > dir.length) throw archiveError(NOT_ZIP)
    const v = new DataView(dir.buffer, dir.byteOffset + p, 46)
    if (v.getUint32(0, true) !== 0x02014b50) throw archiveError(NOT_ZIP)
    const nameLen = v.getUint16(28, true)
    const extraLen = v.getUint16(30, true)
    const commentLen = v.getUint16(32, true)
    const name = utf8.decode(dir.subarray(p + 46, p + 46 + nameLen))
    out.push({
      name,
      method: v.getUint16(10, true),
      crc: v.getUint32(16, true),
      descriptor: (v.getUint16(8, true) & 0x8) !== 0,
      compressed: v.getUint32(20, true),
      size: v.getUint32(24, true),
      localOffset: v.getUint32(42, true),
      regular: isRegular(v.getUint16(4, true), v.getUint32(38, true), name)
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

/** Takes the entry called name out of a .zip into out (Go's extractZip). */
export const extractZip = async (archive: string, name: string, out: string, limit: number): Promise<void> => {
  const fd = fs.openSync(archive, "r")
  let entry: ZipEntry | undefined
  let start = 0
  try {
    entry = zipEntries(fd).find((e) => archiveName(e.name) === name)
    if (entry === undefined) throw archiveError(`the archive does not hold ${name}`)
    if (!entry.regular) throw archiveError(`${name} in the archive is not a regular file`)
    const local = readAt(fd, entry.localOffset, 30)
    const lv = new DataView(local.buffer, local.byteOffset, local.length)
    if (local.length < 30 || lv.getUint32(0, true) !== 0x04034b50) throw archiveError("zip: not a valid zip file")
    start = entry.localOffset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true)
  } finally {
    fs.closeSync(fd)
  }
  if (entry.method !== 0 && entry.method !== 8) throw archiveError("zip: unsupported compression algorithm")
  const raw =
    entry.compressed === 0
      ? Readable.from([])
      : fs.createReadStream(archive, { start, end: start + entry.compressed - 1 })
  const body = entry.method === 8 ? raw.pipe(zlib.createInflateRaw()) : raw
  const e = entry
  const descriptorAt = start + e.compressed
  // Go's checksumReader: more than the directory's size is not a zip, less is unexpected EOF, and
  // the CRC is checked against a data descriptor's (which must agree with the directory's) or, with
  // none, against the directory's when it is set.
  async function* checked(): AsyncGenerator<Uint8Array> {
    let crc = 0
    let n = 0
    for await (const chunk of bytesOf(body)) {
      n += chunk.length
      if (n > e.size) throw archiveError("zip: not a valid zip file")
      crc = zlib.crc32(chunk, crc)
      yield chunk
    }
    if (n !== e.size) throw new Error(UNEXPECTED_EOF)
    if (e.descriptor) {
      const descriptor = readDescriptorCRC(archive, descriptorAt)
      if (descriptor === undefined) throw new Error(UNEXPECTED_EOF)
      if (descriptor !== e.crc || crc >>> 0 !== e.crc) throw archiveError("zip: checksum error")
    } else if (e.crc !== 0 && crc >>> 0 !== e.crc) {
      throw archiveError("zip: checksum error")
    }
  }
  try {
    await writeBinary(out, checked(), limit)
  } catch (err) {
    throw streamError(err)
  } finally {
    raw.destroy()
  }
}

/**
 * The CRC in the data descriptor at pos (Go's readDataDescriptor), with or without its signature, or
 * undefined when the archive ends first.
 */
const readDescriptorCRC = (archive: string, pos: number): number | undefined => {
  const fd = fs.openSync(archive, "r")
  try {
    const b = readAt(fd, pos, 16)
    if (b.length < 4) return undefined
    const v = new DataView(b.buffer, b.byteOffset, b.length)
    const off = v.getUint32(0, true) === 0x08074b50 ? 4 : 0
    if (b.length < off + 12) return undefined
    return v.getUint32(off, true)
  } finally {
    fs.closeSync(fd)
  }
}
