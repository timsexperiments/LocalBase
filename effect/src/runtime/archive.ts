// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unpacking a managed runtime's release archive into its staging directory
 * (internal/runtime/runtime_install.go extractTarGz, extractZip): every entry below the stripped
 * components, nothing that escapes the package, links only when they stay inside it.
 */
import * as fs from "node:fs"
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import * as zlib from "node:zlib"
import { failure, type RuntimeError } from "./errors.ts"

const BLOCK = 512
const latin = new TextDecoder("latin1")
const utf8 = new TextDecoder()

const cString = (b: Uint8Array): string => {
  const end = b.indexOf(0)
  return utf8.decode(end < 0 ? b : b.subarray(0, end))
}

const tarNumber = (b: Uint8Array): number => {
  if (b.length > 0 && ((b[0] ?? 0) & 0x80) !== 0) {
    let n = BigInt((b[0] ?? 0) & 0x7f)
    for (let i = 1; i < b.length; i++) n = (n << 8n) | BigInt(b[i] ?? 0)
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("archive/tar: invalid tar header")
    return Number(n)
  }
  const text = latin.decode(b).replace(/\0.*$/s, "").trim()
  if (text === "") return 0
  if (!/^[0-7]+$/.test(text)) throw new Error("archive/tar: invalid tar header")
  return parseInt(text, 8)
}

const paxRecords = (b: Uint8Array): Map<string, string> => {
  const out = new Map<string, string>()
  const text = utf8.decode(b)
  let i = 0
  while (i < text.length) {
    const sp = text.indexOf(" ", i)
    if (sp < 0) break
    const len = parseInt(text.slice(i, sp), 10)
    if (!Number.isFinite(len) || len <= 0) throw new Error("archive/tar: invalid tar header")
    const rec = text.slice(sp + 1, i + len - 1)
    const eq = rec.indexOf("=")
    if (eq > 0) out.set(rec.slice(0, eq), rec.slice(eq + 1))
    i += len
  }
  return out
}

interface TarEntry {
  readonly name: string
  /** '0' regular, '2' symlink, '5' directory, or another type flag */
  readonly type: string
  readonly linkname: string
  readonly mode: number
  readonly body: Uint8Array
}

/** Go's archive/tar reader, for what a release archive holds. */
const tarEntries = (data: Uint8Array): Array<TarEntry> => {
  const out: Array<TarEntry> = []
  let p = 0
  let longName: string | undefined
  let longLink: string | undefined
  let pax: Map<string, string> | undefined
  for (;;) {
    if (p + BLOCK > data.length) {
      if (p >= data.length) return out
      throw new Error("unexpected EOF")
    }
    const h = data.subarray(p, p + BLOCK)
    if (h.every((c) => c === 0)) return out
    p += BLOCK
    let type = h[156] ?? 0
    let size = tarNumber(h.subarray(124, 136))
    let name = cString(h.subarray(0, 100))
    let linkname = cString(h.subarray(157, 257))
    const mode = tarNumber(h.subarray(100, 108))
    if (latin.decode(h.subarray(257, 263)) === "ustar\0") {
      const prefix = cString(h.subarray(345, 500))
      if (prefix !== "") name = `${prefix}/${name}`
    }
    if (type === 0x78 || type === 0x67 || type === 0x4c || type === 0x4b) {
      if (p + size > data.length) throw new Error("unexpected EOF")
      const body = data.subarray(p, p + size)
      p += Math.ceil(size / BLOCK) * BLOCK
      if (type === 0x78) pax = paxRecords(body)
      if (type === 0x4c) longName = cString(body)
      if (type === 0x4b) longLink = cString(body)
      continue
    }
    if (longName !== undefined) name = longName
    if (longLink !== undefined) linkname = longLink
    if (pax !== undefined) {
      name = pax.get("path") ?? name
      linkname = pax.get("linkpath") ?? linkname
      const s = pax.get("size")
      if (s !== undefined && /^\d+$/.test(s)) size = parseInt(s, 10)
    }
    longName = undefined
    longLink = undefined
    pax = undefined
    if (type === 0) type = name.endsWith("/") ? 0x35 : 0x30
    const hasBody = type !== 0x35 && type !== 0x32 && type !== 0x31
    const bodySize = hasBody ? size : 0
    if (p + bodySize > data.length) throw new Error("unexpected EOF")
    out.push({ name, type: String.fromCharCode(type), linkname, mode, body: data.subarray(p, p + bodySize) })
    p += Math.ceil(bodySize / BLOCK) * BLOCK
  }
}

/** safeTarget: an entry's path under dir after stripping, or undefined for one that escapes. */
export const safeTarget = (dir: string, name: string, strip: number): string | undefined => {
  const cleaned = posix.normalize(name.replace(/\\/g, "/").replace(/^\.\//, ""))
  const clean = cleaned.length > 1 ? cleaned.replace(/\/$/, "") : cleaned
  const parts = clean.split("/")
  if (parts.length <= strip) return undefined
  const rel = posix.join(...parts.slice(strip))
  if (
    process.platform === "win32" &&
    rel
      .split("/")
      .some((p) => p.includes(":") || /[ .]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))
  )
    return undefined
  if (rel === "." || rel.startsWith("../") || rel === ".." || posix.isAbsolute(clean)) return undefined
  return join(dir, ...rel.split("/"))
}

/**
 * Whether a path below dir passes through a link already made. It asks the disk, not a list of the
 * links, because a disk may not care about case.
 */
const goesThroughLink = (dir: string, target: string): boolean => {
  const rel = relative(dir, dirname(target))
  if (rel.startsWith("..") || isAbsolute(rel)) return true
  let p = dir
  for (const part of rel === "" ? [] : rel.split(sep)) {
    p = join(p, part)
    let st: fs.Stats
    try {
      st = fs.lstatSync(p)
    } catch {
      return false // not made yet, so nothing below it is either
    }
    if (st.isSymbolicLink()) return true
  }
  return false
}

/** Follows the links an archive made, once they all exist; one that leads nowhere leads nowhere outside. */
const linksStayInside = (dir: string, links: ReadonlyArray<string>): RuntimeError | undefined => {
  const pkg = fs.realpathSync(dir)
  for (const link of links) {
    let to: string
    try {
      to = fs.realpathSync(link)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === "ENOENT") continue
      return failure(`archive link ${link.split(sep).pop()}: ${(e as Error).message}`)
    }
    if (!to.startsWith(pkg + sep)) return failure(`archive link ${link.split(sep).pop()} points outside the package`)
  }
  return undefined
}

/** writeEntry: a file that keeps its mode, never written through a link. */
const writeEntry = (target: string, body: Uint8Array, mode: number) => {
  fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const fd = fs.openSync(
    target,
    fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
    (mode & 0o777) | 0o600
  )
  try {
    fs.writeSync(fd, body)
  } finally {
    fs.closeSync(fd)
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** extractTarGz: unpacks a .tar.gz into dir. */
export const extractTarGz = (archive: string, dir: string, strip: number): RuntimeError | undefined => {
  let entries: Array<TarEntry>
  try {
    entries = tarEntries(zlib.gunzipSync(fs.readFileSync(archive)))
  } catch (e) {
    return failure(message(e))
  }
  const links: Array<string> = []
  try {
    for (const h of entries) {
      const target = safeTarget(dir, h.name, strip)
      if (target === undefined) continue
      if (goesThroughLink(dir, target)) return failure(`archive entry ${h.name} goes through a link`)
      switch (h.type) {
        case "5":
          fs.mkdirSync(target, { recursive: true, mode: 0o700 })
          break
        case "0":
          writeEntry(target, h.body, h.mode)
          break
        case "2": {
          // Only links that stay inside the package, as written.
          const t = join(dirname(target), h.linkname)
          if (!t.startsWith(dir + sep) || isAbsolute(h.linkname)) {
            return failure(`archive link ${h.name} points outside the package`)
          }
          fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
          fs.symlinkSync(h.linkname, target)
          links.push(target)
          break
        }
      }
    }
  } catch (e) {
    return failure(message(e))
  }
  return linksStayInside(dir, links)
}

const S_IFMT = 0o170000
const S_IFLNK = 0o120000
const BAD_ZIP = "zip: not a valid zip file"

const readAt = (fd: number, offset: number, size: number) => {
  const buf = Buffer.allocUnsafe(size)
  for (let at = 0; at < size;) {
    const n = fs.readSync(fd, buf, at, size - at, offset + at)
    if (n === 0) throw Error(BAD_ZIP)
    at += n
  }
  return buf
}

// Read only the central directory records and local headers. Windows CUDA archives can
// exceed 500 MB compressed and a single DLL can exceed that size when inflated.
function* zipEntries(fd: number) {
  const size = fs.fstatSync(fd).size
  const tailLen = Math.min(size, 22 + 0xffff)
  const tail = readAt(fd, size - tailLen, tailLen)
  let end = tailLen - 22
  while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tailLen))
    end--
  if (end < 0) throw Error(BAD_ZIP)
  const count = tail.readUInt16LE(end + 10)
  const directory = tail.readUInt32LE(end + 16)
  const limit = directory + tail.readUInt32LE(end + 12)
  if (limit > size - tailLen + end) throw Error(BAD_ZIP)
  let pos = directory
  for (let i = 0; i < count; i++) {
    const row = readAt(fd, pos, 46)
    if (row.readUInt32LE(0) !== 0x02014b50) throw Error(BAD_ZIP)
    const nameLen = row.readUInt16LE(28)
    const name = readAt(fd, pos + 46, nameLen).toString("utf8")
    pos += 46 + nameLen + row.readUInt16LE(30) + row.readUInt16LE(32)
    if (pos > limit) throw Error(BAD_ZIP)
    const creator = row[5]
    const mode = creator === 3 || creator === 19 ? row.readUInt32LE(38) >>> 16 : 0o644
    if ((mode & S_IFMT) === S_IFLNK) throw Error("archive entry " + name + " is a link")
    const offset = row.readUInt32LE(42)
    const local = readAt(fd, offset, 30)
    if (local.readUInt32LE(0) !== 0x04034b50) throw Error(BAD_ZIP)
    const start = offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    const compressed = row.readUInt32LE(20)
    if (start + compressed > directory) throw Error(BAD_ZIP)
    yield {
      name,
      mode,
      start,
      compressed,
      method: row.readUInt16LE(10),
      size: row.readUInt32LE(24),
      crc: row.readUInt32LE(16)
    }
  }
}

/** Extract verified ZIPs into a fresh staging directory. Never let a companion overwrite a runtime file. */
export async function extractZip(archive: string, dir: string, strip: number, signal?: AbortSignal): Promise<void> {
  const fd = fs.openSync(archive, "r")
  try {
    for (const e of zipEntries(fd)) {
      signal?.throwIfAborted()
      const target = safeTarget(dir, e.name, strip)
      if (!target) continue
      if (goesThroughLink(dir, target)) throw Error("archive entry " + e.name + " goes through a link")
      if (e.name.endsWith("/")) {
        fs.mkdirSync(target, { recursive: true, mode: 0o700 })
        continue
      }
      if (e.method !== 0 && e.method !== 8) throw Error("zip: unsupported compression algorithm")
      fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      let n = 0,
        crc = 0
      const check = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          n += chunk.length
          if (n > e.size) return done(Error(BAD_ZIP))
          crc = zlib.crc32(chunk, crc)
          done(null, chunk)
        },
        flush(done) {
          if (n !== e.size) return done(Error("zip: unexpected EOF"))
          if (crc >>> 0 !== e.crc) return done(Error("zip: checksum error"))
          done()
        }
      })
      const source =
        e.compressed === 0
          ? Readable.from([])
          : fs.createReadStream(archive, { start: e.start, end: e.start + e.compressed - 1 })
      const output = fs.createWriteStream(target, { flags: "wx", mode: (e.mode & 0o777) | 0o600 })
      if (e.method === 8)
        await pipeline(source, zlib.createInflateRaw({ chunkSize: 128 * 1024 }), check, output, { signal })
      else await pipeline(source, check, output, { signal })
    }
  } finally {
    fs.closeSync(fd)
  }
}
