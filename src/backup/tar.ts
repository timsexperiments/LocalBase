// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The archive a backup is: a gzip member holding a tar. Only what a backup needs: plain files with PAX records
 * where a name or a size needs them on the way out, and on the way in every standard header, so that what
 * should be refused is recognised and refused.
 */
import * as fs from "node:fs"
import { Readable } from "node:stream"
import * as zlib from "node:zlib"

export class ArchiveError extends Error {
  override readonly name = "ArchiveError"
}

export const ERR_HEADER = "archive/tar: invalid tar header"
export const UNEXPECTED_EOF = "unexpected EOF"

export const TYPE_REG = "0"
export const TYPE_SYMLINK = "2"
export const TYPE_CHAR = "3"
export const TYPE_DIR = "5"
const TYPE_PAX = "x"
const TYPE_PAX_GLOBAL = "g"
const TYPE_GNU_LONGNAME = "L"
const TYPE_GNU_LONGLINK = "K"

/** One tar header, as much of it as a backup reads or a test crafts. */
export interface TarHeader {
  readonly name: string
  readonly typeflag: string
  readonly mode: number
  readonly size: number
  /** seconds since the epoch */
  readonly mtime: number
  readonly linkname?: string
  readonly paxRecords?: Readonly<Record<string, string>>
}

const BLOCK = 512
const enc = new TextEncoder()
const dec = new TextDecoder()

const putString = (b: Uint8Array, off: number, len: number, s: string): void => {
  const bytes = enc.encode(s)
  b.set(bytes.subarray(0, len), off)
}

const putOctal = (b: Uint8Array, off: number, len: number, n: number): void => {
  // len-1 octal digits, zero padded, and a NUL.
  putString(b, off, len - 1, n.toString(8).padStart(len - 1, "0"))
  b[off + len - 1] = 0
}

const checksum = (b: Uint8Array): { readonly unsigned: number; readonly signed: number } => {
  let unsigned = 0
  let signed = 0
  for (let i = 0; i < BLOCK; i++) {
    const c = i >= 148 && i < 156 ? 0x20 : (b[i] ?? 0)
    unsigned += c
    signed += c >= 0x80 ? c - 0x100 : c
  }
  return { unsigned, signed }
}

const ustarBlock = (name: string, typeflag: string, mode: number, size: number, mtime: number, linkname: string) => {
  const b = new Uint8Array(BLOCK)
  putString(b, 0, 100, name)
  putOctal(b, 100, 8, mode)
  putOctal(b, 108, 8, 0)
  putOctal(b, 116, 8, 0)
  putOctal(b, 124, 12, size)
  putOctal(b, 136, 12, mtime)
  putString(b, 156, 1, typeflag)
  putString(b, 157, 100, linkname)
  putString(b, 257, 6, "ustar\0")
  putString(b, 263, 2, "00")
  putOctal(b, 329, 8, 0)
  putOctal(b, 337, 8, 0)
  const sum = checksum(b).unsigned
  putString(b, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ")
  return b
}

const padding = (size: number): number => (BLOCK - (size % BLOCK)) % BLOCK

const fitsUstar = (s: string, len: number): boolean => /^[\x01-\x7f]*$/.test(s) && enc.encode(s).length <= len
const MAX_OCTAL_11 = 8 ** 11

/** A PAX record: "%d %s=%s\n", the length counting itself. */
const paxRecord = (key: string, value: string): string => {
  const body = ` ${key}=${value}\n`
  const size = enc.encode(body).length
  let n = size + String(size).length
  if (String(n).length !== String(size).length) n = size + String(n).length
  return String(n) + body
}

/** The blocks that begin an entry: a PAX header first when the name, link or size don't fit ustar. */
export const headerBlocks = (h: TarHeader): Uint8Array => {
  const records: Array<[string, string]> = Object.entries(h.paxRecords ?? {})
  const linkname = h.linkname ?? ""
  if (!fitsUstar(h.name, 100)) records.push(["path", h.name])
  if (!fitsUstar(linkname, 100)) records.push(["linkpath", linkname])
  if (h.size >= MAX_OCTAL_11) records.push(["size", String(h.size)])
  const main = ustarBlock(
    fitsUstar(h.name, 100) ? h.name : h.name.slice(0, 100).replace(/[^\x01-\x7f]/g, "_"),
    h.typeflag,
    h.mode,
    h.size >= MAX_OCTAL_11 ? 0 : h.size,
    h.mtime,
    fitsUstar(linkname, 100) ? linkname : ""
  )
  if (records.length === 0) return main
  records.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const body = enc.encode(records.map(([k, v]) => paxRecord(k, v)).join(""))
  const base = h.name.split("/").pop() ?? ""
  const paxName = ("PaxHeaders.0/" + base).slice(0, 100).replace(/[^\x01-\x7f]/g, "_")
  const head = ustarBlock(paxName, TYPE_PAX, 0, body.length, h.mtime, "")
  const out = new Uint8Array(BLOCK + body.length + padding(body.length) + BLOCK)
  out.set(head, 0)
  out.set(body, BLOCK)
  out.set(main, BLOCK + body.length + padding(body.length))
  return out
}

/** The zeros after an entry's body, to the next block. */
export const entryPadding = (size: number): Uint8Array => new Uint8Array(padding(size))

/** The two zero blocks that end a tar. */
export const END = new Uint8Array(2 * BLOCK)

// ---- writing --------------------------------------------------------------------------------------

/** What bytes go through on their way to a file, in order: what comes first, each piece, and the end. */
export interface Transform {
  readonly start: () => Uint8Array
  readonly push: (b: Uint8Array) => Uint8Array
  readonly end: () => Uint8Array
}

/**
 * A gzip member written to fd as it's made, through a transform if there is one, with backpressure. write and
 * end resolve once the data is on its way; end resolves once everything is written.
 */
export class GzipWriter {
  readonly #gz = zlib.createGzip()
  #error: unknown = undefined
  readonly #done: Promise<void>

  constructor(
    readonly fd: number,
    through?: Transform
  ) {
    const put = (bytes: () => Uint8Array) => {
      if (this.#error !== undefined) return
      try {
        const b = bytes()
        for (let off = 0; off < b.length;) off += fs.writeSync(fd, b, off)
      } catch (e) {
        this.#error = e
        this.#gz.destroy()
      }
    }
    if (through !== undefined) put(through.start)
    this.#gz.on("data", (chunk: Buffer) => put(() => through?.push(chunk) ?? chunk))
    this.#done = new Promise((resolve, reject) => {
      this.#gz.on("end", () => {
        if (through !== undefined) put(through.end)
        if (this.#error === undefined) resolve()
        else reject(this.#error)
      })
      this.#gz.on("error", (e) => reject(this.#error ?? e))
      this.#gz.on("close", () => {
        if (this.#error !== undefined) reject(this.#error)
      })
    })
    this.#done.catch(() => {})
  }

  async write(b: Uint8Array): Promise<void> {
    if (this.#error !== undefined) throw this.#error
    if (b.length === 0) return
    if (!this.#gz.write(b)) {
      await new Promise<void>((resolve, reject) => {
        this.#gz.once("drain", resolve)
        this.#done.catch(reject)
      })
    }
    if (this.#error !== undefined) throw this.#error
  }

  async end(): Promise<void> {
    this.#gz.end()
    await this.#done
  }

  destroy(): void {
    this.#gz.destroy()
  }
}

// ---- reading --------------------------------------------------------------------------------------

/** Exact reads from an async stream of chunks. */
export class ByteReader {
  readonly #it: AsyncIterator<Uint8Array>
  #buf: Uint8Array = new Uint8Array(0)
  #eof = false

  constructor(source: AsyncIterable<Uint8Array>) {
    this.#it = source[Symbol.asyncIterator]()
  }

  async #fill(): Promise<boolean> {
    if (this.#eof) return false
    const r = await this.#it.next()
    if (r.done === true) {
      this.#eof = true
      return false
    }
    this.#buf = this.#buf.length === 0 ? r.value : concat(this.#buf, r.value)
    return true
  }

  /** At most n bytes, and fewer only at the end. */
  async read(n: number): Promise<Uint8Array> {
    while (this.#buf.length < n && (await this.#fill())) {}
    const take = Math.min(n, this.#buf.length)
    const out = this.#buf.subarray(0, take)
    this.#buf = this.#buf.subarray(take)
    return out
  }

  /** Some bytes, at most n: none only at the end. */
  async readSome(n: number): Promise<Uint8Array> {
    if (this.#buf.length === 0 && !(await this.#fill())) return new Uint8Array(0)
    const take = Math.min(n, this.#buf.length)
    const out = this.#buf.subarray(0, take)
    this.#buf = this.#buf.subarray(take)
    return out
  }
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

const readAtSync = (fd: number, len: number, position: number): Uint8Array => {
  const buf = new Uint8Array(len)
  let off = 0
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, position + off)
    if (n === 0) break
    off += n
  }
  return buf.subarray(0, off)
}

/** What an archive is read from, at any position. A read gives fewer bytes only at the end. */
export interface Source {
  readonly size: () => number
  readonly read: (length: number, position: number) => Uint8Array
}

export const fileSource = (fd: number): Source => ({
  size: () => fs.fstatSync(fd).size,
  read: (length, position) => readAtSync(fd, length, position)
})

/** The length of the gzip member header at the start of a source. */
const gzipHeaderLength = (from: Source): number => {
  const head = from.read(10, 0)
  if (head.length === 0) throw new ArchiveError("EOF")
  if (head.length < 10) throw new ArchiveError(UNEXPECTED_EOF)
  if (head[0] !== 0x1f || head[1] !== 0x8b || head[2] !== 8) throw new ArchiveError("gzip: invalid header")
  const flags = head[3] ?? 0
  if ((flags & 0xe0) !== 0) throw new ArchiveError("gzip: invalid header")
  let pos = 10
  if ((flags & 0x04) !== 0) {
    const x = from.read(2, pos)
    if (x.length < 2) throw new ArchiveError(UNEXPECTED_EOF)
    pos += 2 + ((x[0] ?? 0) | ((x[1] ?? 0) << 8))
  }
  for (const flag of [0x08, 0x10]) {
    if ((flags & flag) === 0) continue
    for (;;) {
      const c = from.read(1, pos)
      if (c.length === 0) throw new ArchiveError(UNEXPECTED_EOF)
      pos++
      if (c[0] === 0) break
    }
  }
  if ((flags & 0x02) !== 0) pos += 2
  if (from.size() < pos) throw new ArchiveError(UNEXPECTED_EOF)
  return pos
}

/**
 * One gzip member: its decompressed bytes, then {@link finish}, which checks the
 * trailer and that nothing follows it.
 */
export class GzipReader {
  readonly #start: number
  readonly #inflate = zlib.createInflateRaw()
  readonly bytes: ByteReader
  #crc = 0
  #size = 0

  constructor(readonly from: Source) {
    this.#start = gzipHeaderLength(from)
    let stopped = false
    const readFrom = async function* (position: number): AsyncGenerator<Uint8Array> {
      for (;;) {
        if (stopped) return
        const b = from.read(1 << 16, position)
        if (b.length === 0) return
        position += b.length
        yield b
      }
    }
    const input = Readable.from(readFrom(this.#start), { objectMode: false })
    input.on("error", (e) => this.#inflate.destroy(e))
    input.pipe(this.#inflate)
    const inflate = this.#inflate
    const self = this
    async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        for await (const c of inflate as AsyncIterable<Buffer>) {
          self.#crc = zlib.crc32(c, self.#crc)
          self.#size = (self.#size + c.length) % 2 ** 32
          yield new Uint8Array(c.buffer, c.byteOffset, c.length)
        }
      } catch (e) {
        if (e instanceof ArchiveError) throw e
        const message = e instanceof Error ? e.message : String(e)
        throw new ArchiveError(/unexpected end of file/i.test(message) ? UNEXPECTED_EOF : "flate: " + message)
      }
    }
    this.bytes = new ByteReader(chunks())
    this.#unpipe = () => {
      input.unpipe(this.#inflate)
      stopped = true
      input.destroy()
    }
  }

  readonly #unpipe: () => void

  /** Stops reading, for a refusal part way. */
  close(): void {
    this.#unpipe()
    this.#inflate.destroy()
  }

  /**
   * Once {@link bytes} has reached its end: the trailer must match, and the file must end there. Returns
   * whether anything follows the member.
   */
  finish(): { readonly trailing: boolean } {
    const end = this.#start + this.#inflate.bytesWritten
    const trailer = this.from.read(8, end)
    if (trailer.length < 8) throw new ArchiveError(UNEXPECTED_EOF)
    const view = new DataView(trailer.buffer, trailer.byteOffset, 8)
    if (view.getUint32(0, true) !== this.#crc >>> 0 || view.getUint32(4, true) !== this.#size >>> 0) {
      throw new ArchiveError("gzip: invalid checksum")
    }
    return { trailing: this.from.size() > end + 8 }
  }
}

const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0)

const field = (b: Uint8Array, off: number, len: number): string => {
  const s = b.subarray(off, off + len)
  const nul = s.indexOf(0)
  return dec.decode(nul < 0 ? s : s.subarray(0, nul))
}

/** Octal text, or base-256 when the first byte's top bit is set. */
const numeric = (b: Uint8Array): number => {
  if (b.length > 0 && ((b[0] ?? 0) & 0x80) !== 0) {
    const inv = (b[0] ?? 0) & 0x40 ? 0xff : 0
    let x = 0n
    for (const [i, c] of b.entries()) {
      let v = c ^ inv
      if (i === 0) v &= 0x7f
      x = (x << 8n) | BigInt(v)
    }
    if (inv === 0xff) x = -x - 1n
    if (x > BigInt(Number.MAX_SAFE_INTEGER) || x < -BigInt(Number.MAX_SAFE_INTEGER)) throw new ArchiveError(ERR_HEADER)
    return Number(x)
  }
  const nul = b.indexOf(0)
  const text = dec.decode(nul < 0 ? b : b.subarray(0, nul)).replace(/^[ \0]+|[ \0]+$/g, "")
  if (text === "") return 0
  if (!/^[0-7]+$/.test(text)) throw new ArchiveError(ERR_HEADER)
  return parseInt(text, 8)
}

const MAX_SPECIAL_FILE_SIZE = 1 << 20

const parsePAX = (body: Uint8Array): Record<string, string> => {
  const out: Record<string, string> = {}
  let rest = body
  while (rest.length > 0) {
    const sp = rest.indexOf(0x20)
    if (sp < 1) throw new ArchiveError(ERR_HEADER)
    const n = Number(dec.decode(rest.subarray(0, sp)))
    if (!Number.isInteger(n) || n < sp + 2 || n > rest.length || rest[n - 1] !== 0x0a) {
      throw new ArchiveError(ERR_HEADER)
    }
    const kv = dec.decode(rest.subarray(sp + 1, n - 1))
    const eq = kv.indexOf("=")
    if (eq < 1) throw new ArchiveError(ERR_HEADER)
    out[kv.slice(0, eq)] = kv.slice(eq + 1)
    rest = rest.subarray(n)
  }
  return out
}

/** A tar reader over a stream of bytes. */
export class TarReader {
  #remaining = 0
  #pad = 0

  constructor(readonly src: ByteReader) {}

  async #block(): Promise<Uint8Array | undefined> {
    const b = await this.src.read(BLOCK)
    if (b.length === 0) return undefined
    if (b.length < BLOCK) throw new ArchiveError(UNEXPECTED_EOF)
    return b
  }

  async #skip(n: number): Promise<void> {
    while (n > 0) {
      const got = await this.src.readSome(Math.min(n, 1 << 16))
      if (got.length === 0) throw new ArchiveError(UNEXPECTED_EOF)
      n -= got.length
    }
  }

  async #special(size: number): Promise<Uint8Array> {
    if (size < 0 || size > MAX_SPECIAL_FILE_SIZE) throw new ArchiveError(ERR_HEADER)
    const body = await this.src.read(size)
    if (body.length < size) throw new ArchiveError(UNEXPECTED_EOF)
    await this.#skip(padding(size))
    return body
  }

  /** The next header, or undefined at the end of the archive. */
  async next(): Promise<TarHeader | undefined> {
    await this.#skip(this.#remaining + this.#pad)
    this.#remaining = 0
    this.#pad = 0
    let pax: Record<string, string> = {}
    let gnuName: string | undefined
    let gnuLink: string | undefined
    for (;;) {
      const b = await this.#block()
      if (b === undefined) return undefined
      if (isZero(b)) {
        const second = await this.#block()
        if (second === undefined || isZero(second)) return undefined
        throw new ArchiveError(ERR_HEADER)
      }
      const want = numeric(b.subarray(148, 156))
      const sums = checksum(b)
      if (want !== sums.unsigned && want !== sums.signed) throw new ArchiveError(ERR_HEADER)
      const magic = dec.decode(b.subarray(257, 263))
      const version = dec.decode(b.subarray(263, 265))
      const ustar = magic === "ustar\0" && version === "00"
      let typeflag = String.fromCharCode(b[156] ?? 0)
      let size = numeric(b.subarray(124, 136))
      if (size < 0) throw new ArchiveError(ERR_HEADER)
      if (typeflag === TYPE_PAX || typeflag === TYPE_PAX_GLOBAL) {
        const records = parsePAX(await this.#special(size))
        if (typeflag === TYPE_PAX_GLOBAL) {
          return { name: field(b, 0, 100), typeflag, mode: 0, size: 0, mtime: 0, paxRecords: records }
        }
        pax = { ...pax, ...records }
        continue
      }
      if (typeflag === TYPE_GNU_LONGNAME || typeflag === TYPE_GNU_LONGLINK) {
        const body = await this.#special(size)
        const nul = body.indexOf(0)
        const text = dec.decode(nul < 0 ? body : body.subarray(0, nul))
        if (typeflag === TYPE_GNU_LONGNAME) gnuName = text
        else gnuLink = text
        continue
      }
      let name = field(b, 0, 100)
      const prefix = ustar ? field(b, 345, 155) : ""
      if (prefix !== "") name = prefix + "/" + name
      if (gnuName !== undefined) name = gnuName
      let linkname = gnuLink ?? field(b, 157, 100)
      if (pax["path"] !== undefined) name = pax["path"]
      if (pax["linkpath"] !== undefined) linkname = pax["linkpath"]
      const paxSize = pax["size"]
      if (paxSize !== undefined) {
        if (!/^[0-9]+$/.test(paxSize)) throw new ArchiveError(ERR_HEADER)
        size = Number(paxSize)
      }
      if (typeflag === "\0") typeflag = name.endsWith("/") ? TYPE_DIR : TYPE_REG
      const headerOnly = !["0", "7"].includes(typeflag)
      this.#remaining = headerOnly ? 0 : size
      this.#pad = headerOnly ? 0 : padding(size)
      return {
        name,
        typeflag,
        mode: numeric(b.subarray(100, 108)),
        size,
        mtime: numeric(b.subarray(136, 148)),
        linkname,
        paxRecords: pax
      }
    }
  }

  /** Some of the current entry's body: none at its end. */
  async readSome(max: number): Promise<Uint8Array> {
    if (this.#remaining === 0) return new Uint8Array(0)
    const got = await this.src.readSome(Math.min(max, this.#remaining))
    if (got.length === 0) throw new ArchiveError(UNEXPECTED_EOF)
    this.#remaining -= got.length
    return got
  }
}

/** Reads a whole archive into memory, for tests and small files: each entry and its body. */
export const readAll = async (
  path: string
): Promise<Array<{ readonly header: TarHeader; readonly body: Uint8Array }>> => {
  const fd = fs.openSync(path, fs.constants.O_RDONLY)
  const gz = new GzipReader(fileSource(fd))
  try {
    const tr = new TarReader(gz.bytes)
    const out: Array<{ header: TarHeader; body: Uint8Array }> = []
    for (;;) {
      const h = await tr.next()
      if (h === undefined) return out
      const parts: Array<Uint8Array> = []
      for (;;) {
        const c = await tr.readSome(1 << 16)
        if (c.length === 0) break
        parts.push(c.slice())
      }
      out.push({ header: h, body: new Uint8Array(Buffer.concat(parts)) })
    }
  } finally {
    gz.close()
    fs.closeSync(fd)
  }
}

/** Writes entries as a backup's archive at path, for tests that craft one. Bodies set each size. */
export const pack = (
  path: string,
  entries: ReadonlyArray<{ readonly header: TarHeader; readonly body: Uint8Array }>
): void => {
  const parts: Array<Uint8Array> = []
  for (const e of entries) {
    const reg = e.header.typeflag === TYPE_REG
    const h = reg ? { ...e.header, size: e.body.length } : e.header
    parts.push(headerBlocks(h))
    if (reg) parts.push(e.body, entryPadding(e.body.length))
  }
  parts.push(END)
  fs.writeFileSync(path, zlib.gzipSync(Buffer.concat(parts)), { mode: 0o600 })
}
