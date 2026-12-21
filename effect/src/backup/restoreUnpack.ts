// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reading a whole backup into a private directory (internal/backup/restore_unpack.go). Every entry must be
 * one the manifest lists, of the size and hash it says, and within limits that are constants.
 */
import { Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as J from "../models/gojson.ts"
import { type BackupError, failure, messageOf, type Refused, refuse } from "./errors.ts"
import {
  FILES_PREFIX,
  holdable,
  isSettingsFile,
  MANIFEST_ENTRY,
  MAX_ENTRIES,
  MAX_MANIFEST_BYTES,
  MAX_SETTINGS_TOTAL_BYTES,
  MAX_TOTAL_BYTES,
  maxBytesOf
} from "./layout.ts"
import { decodeManifest, type File, FORMAT, type Manifest } from "./manifest.ts"
import { GzipReader, type TarReader, TarReader as Tar, TYPE_REG } from "./tar.ts"

const SHA256_HEX = /^[0-9a-f]{64}$/
const NEWER = /^localbase\.backup\/v[0-9]+$/

const probeCodec = J.struct<{ format: string }>("", 'struct { Format string "json:\\"format\\"" }', {
  format: J.field(J.string)
})

/**
 * read runs one call into the archive reader, which reports a damaged archive by rejecting, as Go's
 * archive/tar and compress/gzip return an error. Each caller says what that means for a backup.
 */
const read = <A>(f: () => Promise<A>, why: (e: unknown) => Refused): Effect.Effect<A, Refused> =>
  Effect.tryPromise({ try: f, catch: why })

/** The same for the archive's synchronous calls. */
const readSync = <A>(f: () => A, why: (e: unknown) => Refused): Effect.Effect<A, Refused> =>
  Effect.try({ try: f, catch: why })

/** A failure of this machine rather than of the backup: Go returns the os error as it is. */
const sys = <A>(f: () => A): Effect.Effect<A, BackupError> =>
  Effect.try({ try: f, catch: (e) => failure(messageOf(e), e) })

const damaged = (e: unknown): Refused => refuse("The backup is damaged: %v", e)
const notABackup = (e: unknown): Refused => refuse("This is not a LocalBase backup: %v", e)

const readManifest = (tr: TarReader) =>
  Effect.gen(function* () {
    const h = yield* read(() => tr.next(), notABackup)
    if (h === undefined) return yield* refuse("This is not a LocalBase backup: %v", "EOF")
    if (h.name !== MANIFEST_ENTRY || h.typeflag !== TYPE_REG) {
      return yield* refuse("This is not a LocalBase backup: it does not start with a manifest.")
    }
    if (h.size > MAX_MANIFEST_BYTES) return yield* refuse("The manifest is larger than a backup's can be.")
    const parts: Array<Uint8Array> = []
    let size = 0
    for (;;) {
      const c = yield* read(() => tr.readSome(MAX_MANIFEST_BYTES + 1 - size), damaged)
      if (c.length === 0) break
      parts.push(c.slice())
      size += c.length
      if (size > MAX_MANIFEST_BYTES) break
    }
    if (size > MAX_MANIFEST_BYTES) return yield* refuse("The manifest is larger than a backup's can be.")
    const raw = new Uint8Array(Buffer.concat(parts))
    const probe = J.unmarshal(raw, probeCodec)
    if (probe.err !== undefined) return yield* refuse("This is not a LocalBase backup: its manifest can't be read.")
    const format = probe.value.format
    if (format !== FORMAT) {
      if (NEWER.test(format)) {
        return yield* refuse(
          "This backup is in the format %s, and this version reads %s. Upgrade LocalBase to restore it.",
          format,
          FORMAT
        )
      }
      return yield* refuse("This is not a LocalBase backup: unknown format %q.", format)
    }
    const m = decodeManifest(raw)
    if (m.err !== undefined) return yield* refuse("The manifest can't be read: %v", m.err)
    return m.value
  })

/** checkManifestFiles checks what a manifest lists, before anything is read: by path, with the total. */
export const checkManifestFiles = (
  m: Manifest
): Effect.Effect<{ readonly byPath: Map<string, File>; readonly total: number }, Refused> =>
  Effect.gen(function* () {
    if (m.files.length > MAX_ENTRIES) return yield* refuse("The backup lists more files than a backup can hold.")
    const byPath = new Map<string, File>()
    let total = 0
    let settings = 0
    for (const f of m.files) {
      if (!holdable(f.path)) return yield* refuse("The backup lists a file a backup can't hold: %q.", f.path)
      if (byPath.has(f.path)) return yield* refuse("The backup lists %q twice.", f.path)
      if (f.size < 0 || f.size > maxBytesOf(f.path)) {
        return yield* refuse("The backup lists %q with a size a backup can't hold.", f.path)
      }
      if (isSettingsFile(f.path)) {
        settings += f.size
        if (settings > MAX_SETTINGS_TOTAL_BYTES) {
          return yield* refuse("The backup lists more settings than a backup can hold.")
        }
      }
      if (!SHA256_HEX.test(f.sha256)) return yield* refuse("The backup lists %q with no usable checksum.", f.path)
      total += f.size
      if (total > MAX_TOTAL_BYTES) return yield* refuse("The backup is larger than a backup can be.")
      byPath.set(f.path, f)
    }
    if (!byPath.has("local-base.db")) return yield* refuse("The backup holds no database.")
    return { byPath, total }
  })

const checkRoom = (dir: string, need: number) =>
  Effect.gen(function* () {
    const st = yield* sys(() => fs.statfsSync(dir))
    const free = Number(st.bavail) * Number(st.bsize)
    if (free < need) return yield* refuse("This needs %d bytes of disk, and %d are free.", need, free)
  })

/** mkdirPrivate makes directories that are 0700 from their first moment, whatever the umask. */
export const mkdirPrivate = (dir: string): void => {
  try {
    if (fs.statSync(dir).isDirectory()) return
  } catch {
    // made below
  }
  mkdirPrivate(dirname(dir))
  try {
    fs.mkdirSync(dir, 0o700)
  } catch (e) {
    if (!(typeof e === "object" && e !== null && "code" in e && e.code === "EEXIST")) throw e
  }
  fs.chmodSync(dir, 0o700)
}

const writeEntry = (tr: TarReader, to: string, f: File) =>
  Effect.acquireUseRelease(
    sys(() => {
      mkdirPrivate(dirname(to))
      return fs.openSync(to, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    }),
    (fd) =>
      Effect.gen(function* () {
        yield* sys(() => fs.fchmodSync(fd, 0o600))
        const h = createHash("sha256")
        let n = 0
        for (;;) {
          const c = yield* read(() => tr.readSome(1 << 16), damaged)
          if (c.length === 0) break
          h.update(c)
          yield* sys(() => {
            for (let off = 0; off < c.length;) off += fs.writeSync(fd, c, off)
          })
          n += c.length
        }
        if (n !== f.size) return yield* refuse("%q is not the size the manifest says.", f.path)
        if (h.digest("hex") !== f.sha256) return yield* refuse("%q does not match its checksum.", f.path)
        yield* sys(() => fs.fsyncSync(fd))
      }),
    (fd) => Effect.sync(() => fs.closeSync(fd))
  )

const unpack = (gz: GzipReader, dir: string) =>
  Effect.gen(function* () {
    const tr = new Tar(gz.bytes)
    const m = yield* readManifest(tr)
    const { byPath, total } = yield* checkManifestFiles(m)
    yield* checkRoom(dir, total)
    const seen = new Set<string>()
    for (;;) {
      const h = yield* read(() => tr.next(), damaged)
      if (h === undefined) break
      if (h.typeflag !== TYPE_REG) return yield* refuse("The backup holds %q, which is not a plain file.", h.name)
      for (const key of Object.keys(h.paxRecords ?? {})) {
        if (key.startsWith("GNU.sparse.")) return yield* refuse("The backup holds %q as a sparse file.", h.name)
      }
      if (!h.name.startsWith(FILES_PREFIX)) return yield* refuse("The backup holds %q, which it should not.", h.name)
      const rel = h.name.slice(FILES_PREFIX.length)
      const f = byPath.get(rel)
      if (f === undefined) {
        return yield* refuse("The backup holds %q, which its manifest does not list.", h.name)
      }
      if (seen.has(rel)) return yield* refuse("The backup holds %q twice.", h.name)
      seen.add(rel)
      if (h.size !== f.size) return yield* refuse("%q is not the size the manifest says.", rel)
      yield* writeEntry(tr, join(dir, ...rel.split("/")), f)
    }
    for (const rel of byPath.keys()) {
      if (!seen.has(rel)) return yield* refuse("The backup is missing %q, which its manifest lists.", rel)
    }
    // A tar ends with zeros. Anything else, or another gzip stream, was added to the file.
    let n = 0
    for (;;) {
      const c = yield* read(() => gz.bytes.readSome(1 << 16), damaged)
      if (c.length === 0) break
      for (const b of c) {
        n++
        if (b !== 0 || n > 1 << 20) return yield* refuse("The backup has data after its end.")
      }
    }
    const { trailing } = yield* readSync(() => gz.finish(), damaged)
    if (trailing) return yield* refuse("The backup has data after its end.")
    return m
  })

/**
 * extract reads a whole backup from fd into dir. Every entry must be one the manifest lists, of the size
 * and hash it says, and within limits that are constants.
 */
export const extract = (fd: number, dir: string): Effect.Effect<Manifest, Refused | BackupError> =>
  Effect.acquireUseRelease(
    readSync(() => new GzipReader(fd), notABackup),
    (gz) => unpack(gz, dir),
    (gz) => Effect.sync(() => gz.close())
  ).pipe(Effect.withSpan("backup.extract"))
