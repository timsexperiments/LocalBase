// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Verifying installed files. `.checksums.json` remembers what each file was when it last verified, so
 * an unchanged file is not hashed again; a SQLite lock beside it serializes writers across processes.
 */
import { Database } from "bun:sqlite"
import { Duration, Effect, Option, Schema } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { IntegrityError, sha256File } from "../acquire/download.ts"
import type { Artifact } from "../catalog/spec.ts"
import { FileSystemError, writePrivateChecked } from "../safefile/safefile.ts"
import { errorText } from "../shared/errors.ts"
import { printable } from "../termsafe/termsafe.ts"
import { CheckError, InstallError, LockTimeoutError } from "./reason.ts"

/** What hashes a file for verifying: {@link sha256File} by default. */
export type Hash = (path: string) => Effect.Effect<string, FileSystemError>

/** What a file was when it was verified. */
const Identity = Schema.Struct({
  size: Schema.Number,
  mtimeMs: Schema.Number,
  ctimeMs: Schema.Number,
  dev: Schema.Number,
  ino: Schema.Number
})
type Identity = typeof Identity.Type

const CacheEntry = Schema.Struct({
  authoritativeSha256: Schema.String,
  expectedSizeBytes: Schema.Number,
  file: Identity
})

const CacheFile = Schema.Struct({ version: Schema.Literal(1), entries: Schema.Record(Schema.String, CacheEntry) })
type CacheFile = typeof CacheFile.Type

const CACHE_NAME = ".checksums.json"
const LOCK_NAME = ".checksums.json.lock.db"
const LOCK_WAIT_MS = 10_000

const millis = (ns: bigint): number => Number(ns / 1_000_000_000n) * 1e3 + Number(ns % 1_000_000_000n) / 1e6

const identityOf = (st: fs.BigIntStats): Identity => ({
  size: Number(st.size),
  mtimeMs: millis(st.mtimeNs),
  ctimeMs: millis(st.ctimeNs),
  dev: Number(st.dev),
  ino: Number(st.ino)
})

const identity = (path: string) =>
  Effect.try({
    try: () => identityOf(fs.statSync(path, { bigint: true })),
    catch: (e) => FileSystemError.from(path, e)
  })

const SAME_CONTENT = ["size", "mtimeMs", "dev", "ino"] as const
const UNCHANGED = [...SAME_CONTENT, "ctimeMs"] as const

const matches = (a: Identity, b: Identity, keys: ReadonlyArray<keyof Identity>) => keys.every((k) => a[k] === b[k])

/** An unreadable or malformed cache is an empty one: it costs a rehash. */
const readCache = (dir: string): CacheFile => {
  const empty: CacheFile = { version: 1, entries: {} }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(join(dir, CACHE_NAME), "utf8"))
    return Option.getOrElse(Schema.decodeUnknownOption(CacheFile)(raw), () => empty)
  } catch {
    return empty
  }
}

const entryOf = (c: CacheFile, a: Artifact) => {
  const e = Object.hasOwn(c.entries, a.filename) ? c.entries[a.filename] : undefined
  return e !== undefined &&
    e.authoritativeSha256.toLowerCase() === a.sha256.toLowerCase() &&
    e.expectedSizeBytes === a.expectedSizeBytes
    ? e
    : undefined
}

const putEntry = (dir: string, c: CacheFile, a: Artifact, file: Identity) => {
  const entry = { authoritativeSha256: a.sha256.toLowerCase(), expectedSizeBytes: a.expectedSizeBytes, file }
  const next: CacheFile = { version: 1, entries: { ...c.entries, [a.filename]: entry } }
  return writePrivateChecked(join(dir, CACHE_NAME), JSON.stringify(next, null, 2))
}

const busy = (e: unknown) => /SQLITE_BUSY|database is locked/.test(`${errorText(e)} ${String(Object(e).code)}`)

const sqliteFailure = (cause: unknown) => new InstallError({ message: errorText(cause), cause })

const openLock = (path: string) =>
  Effect.try({
    try: () => {
      const db = new Database(path, { create: true, readwrite: true })
      try {
        db.run("PRAGMA busy_timeout = 0")
      } catch (e) {
        db.close()
        throw e
      }
      try {
        fs.chmodSync(path, 0o600)
      } catch {
        // the lock works whatever the file's mode
      }
      return db
    },
    catch: sqliteFailure
  })

/** Runs effect holding the exclusive SQLite lock of dir; the kernel releases it if the holder dies. */
export const withCacheLock = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) => {
  const path = join(dir, LOCK_NAME)
  return Effect.acquireUseRelease(
    openLock(path),
    (db) =>
      Effect.gen(function* () {
        const deadline = Date.now() + LOCK_WAIT_MS
        for (;;) {
          const began = yield* Effect.try({
            try: () => {
              db.run("BEGIN EXCLUSIVE")
              return true
            },
            catch: (e) => e
          }).pipe(Effect.catch((e) => (busy(e) ? Effect.succeed(false) : Effect.fail(sqliteFailure(e)))))
          if (began) break
          if (Date.now() > deadline) {
            return yield* new LockTimeoutError({
              message: `Timed out waiting for the checksum store lock at ${path}; another LocalBase process is holding it.`
            })
          }
          yield* Effect.sleep(Duration.millis(25))
        }
        return yield* effect.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              try {
                db.run("ROLLBACK")
              } catch {
                // nothing to roll back
              }
            })
          )
        )
      }),
    (db) => Effect.sync(() => db.close())
  )
}

/**
 * Updates the record after a rename, only if this is still the file that was hashed. The rename
 * changes ctime, so without this the next verify would hash the whole model again. Failing costs one
 * extra hash and nothing more.
 */
export const recordPublished = (path: string, a: Artifact, dir: string): Effect.Effect<void> =>
  withCacheLock(
    dir,
    Effect.gen(function* () {
      const c = readCache(dir)
      const e = entryOf(c, a)
      if (e === undefined) return
      const now = yield* identity(path)
      if (matches(now, e.file, SAME_CONTENT)) yield* putEntry(dir, c, a, now)
    })
  ).pipe(Effect.ignore)

const HARDWARE = "This can be a sign of faulty memory, a faulty processor or a faulty disk in this computer."

/** What a person is told when only the second read of a file was right. */
export const readsDiffered = (a: Artifact): string =>
  `LocalBase read ${printable(a.filename)} twice and got two different results. The second was right, so the file is kept. ${HARDWARE}`

/**
 * Checks a file's size and sha256 against the catalog. A file whose identity (size, times, device,
 * inode) matches a previous verification is trusted without rehashing ("cached-identity"). ctime is
 * part of it, since it is what notices a rewrite that restores size, inode and mtime.
 *
 * After a wrong hash the file is read once more, because the fault can be in the reading. It is damaged
 * when both reads agree. When only the second is right, the answer is "second-read"; when neither is and
 * they differ, nothing is known about the file.
 */
export const verifyWith = Effect.fn("install.verify")(function* (
  path: string,
  a: Artifact,
  dir: string,
  hash: Hash = sha256File
) {
  const id = yield* identity(path)
  if (id.size !== a.expectedSizeBytes) {
    return yield* new IntegrityError({
      message: `Size mismatch for ${printable(a.filename)}: expected ${a.expectedSizeBytes} bytes, got ${id.size} bytes.`,
      why: `it should be ${a.expectedSizeBytes} bytes, but is ${id.size}`
    })
  }
  const cached = entryOf(readCache(dir), a)
  if (cached !== undefined && matches(cached.file, id, UNCHANGED)) return "cached-identity"
  const digest = a.sha256.toLowerCase()
  const first = yield* hash(path)
  if (first !== digest) {
    // Before the second read, which can fail.
    yield* Effect.logWarning("A model file had a wrong checksum. It is read again.").pipe(
      Effect.annotateLogs({ event: "models.checksum-wrong", file: a.filename, expected: digest, first_read: first })
    )
  }
  const actual = first === digest ? first : yield* hash(path)
  if (actual !== digest && actual !== first) {
    const cause = new Error(`expected ${digest}, the first read gave ${first}, the second ${actual}`)
    return yield* CheckError.of(
      a.filename,
      "two reads gave two different checksums, neither of them right",
      HARDWARE,
      cause
    )
  }
  if (actual !== digest) {
    return yield* new IntegrityError({
      message: `Checksum mismatch for ${printable(a.filename)}!\n  Expected: ${printable(digest)}\n  Got:      ${actual}\n  File may be corrupted or tampered with. Delete it and retry.`,
      why: `its checksum should be ${printable(digest)}, but is ${actual}`
    })
  }
  if (first !== digest) {
    yield* Effect.logWarning(readsDiffered(a)).pipe(Effect.annotateLogs({ event: "models.reads-differed" }))
  }
  yield* withCacheLock(
    dir,
    Effect.suspend(() => putEntry(dir, readCache(dir), a, id))
  )
  return first === digest ? "sha256" : "second-read"
})

/** Whether a file is still what it was when it last verified, so an install keeps it without hashing or writing it. */
export const isVerified = (path: string, a: Artifact, dir: string): boolean => {
  const cached = entryOf(readCache(dir), a)
  if (cached === undefined) return false
  try {
    return matches(cached.file, identityOf(fs.statSync(path, { bigint: true })), UNCHANGED)
  } catch {
    return false
  }
}

export const verify = (path: string, a: Artifact, dir: string) => verifyWith(path, a, dir)
