// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The files beside a database (internal/store/wal_files.go): whose -wal sits beside it, its token, and
 * the private copies a read-only open reads when the root's own files can't be read as they are.
 */
import { tmpdir } from "node:os"
import { privatePath } from "../windows/access.ts"
import { dlopen } from "bun:ffi"
import { Config, Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { canonical, clean, hash } from "../root/canonical.ts"
import { inUse } from "../root/lock.ts"
import { InUseError, StoreError, WALRefusedError } from "./errors.ts"
import { fileID, readAt, readFile } from "./heldFile.ts"

/**
 * The suffixes of every file that belongs with a database. Whatever replaces, removes or tightens a
 * database does the same to these: a -wal left beside another database can damage it.
 */
export const OWNER_SUFFIX = "-wal-owner"
export const SIDECARS: ReadonlyArray<string> = ["-wal", "-shm", "-journal", OWNER_SUFFIX, OWNER_SUFFIX + ".tmp"]

const errnoOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

const exists = (p: string): boolean => {
  try {
    fs.statSync(p)
    return true
  } catch {
    return false
  }
}

/**
 * Removes the record of whose -wal sits beside the database at path. An older version of LocalBase
 * doesn't keep that record, so after one has run, a -wal it left in a crash is its own but doesn't
 * match: removing the record is what lets it open, as the refusal says. A rollback does this.
 */
export const forgetWALOwner = (path: string): Effect.Effect<void, StoreError> =>
  Effect.try({
    try: () => {
      try {
        fs.unlinkSync(path + OWNER_SUFFIX)
      } catch (e) {
        if (errnoOf(e) !== "ENOENT") throw e
      }
    },
    catch: (cause) => new StoreError({ message: cause instanceof Error ? cause.message : String(cause), cause })
  })

/** Byte 18 of a database, its write version, when it is in write-ahead logging. */
const WAL_HEADER_MODE = 2

/**
 * Where the database header holds application_id, which this uses as a token for the database:
 * unlike an inode, it can't be reused by a new file, and it goes with the file when it's copied. It's
 * read from the bytes of the main file, because SQLite would answer from the -wal being judged.
 */
export const TOKEN_OFFSET = 68

/** The token in the main file's own header, 0 if it has none. It throws as the read does. */
export const fileToken = (path: string): number =>
  readFile(path, (fd) => {
    const b = readAt(fd, 4, TOKEN_OFFSET)
    if (b.length < 4) return 0 // a new, empty file
    return new DataView(b.buffer, b.byteOffset, 4).getUint32(0)
  })

const tryFileToken = (path: string): number | undefined => {
  try {
    return fileToken(path)
  } catch {
    return undefined
  }
}

/** No commits are waiting in a -wal, so nobody else is writing and nothing needs judging. */
export const walIsEmpty = (path: string): boolean => {
  try {
    return fs.statSync(path + "-wal").size === 0
  } catch {
    return true
  }
}

/** What the owner file says: the database's token, and which -wal is its own, or that it stopped cleanly. */
export interface OwnerRecord {
  readonly token: number
  /** A file's device and inode, OWNER_CLEAN_STOP, or "-" if there's no telling. */
  readonly wal: string
}

export const OWNER_CLEAN_STOP = "stopped"

const ownerText = (o: OwnerRecord): string => `${o.token} ${o.wal}`

/** The owner file; it throws when it can't be read or doesn't parse. */
export const readOwner = (path: string): OwnerRecord => {
  const b = fs.readFileSync(path + OWNER_SUFFIX, "utf8")
  const space = b.indexOf(" ")
  const token = space < 0 ? b : b.slice(0, space)
  const n = /^\d+$/.test(token) ? Number(token) : NaN
  if (space < 0 || !Number.isInteger(n) || n > 0xffffffff) {
    throw new Error(`the owner file can't be read: ${JSON.stringify(b)}`)
  }
  return { token: n, wal: b.slice(space + 1) }
}

/** Writes the owner file by rename, unless it already says this. Failing leaves it unable to tell. */
export const writeOwner = (path: string, o: OwnerRecord): void => {
  const owner = path + OWNER_SUFFIX
  try {
    if (fs.readFileSync(owner, "utf8") === ownerText(o)) return
  } catch {
    // write it
  }
  const tmp = owner + ".tmp"
  try {
    fs.writeFileSync(tmp, ownerText(o), { mode: 0o600 })
  } catch {
    return
  }
  try {
    fs.renameSync(tmp, owner)
  } catch {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // it stays unable to tell, as in claimWAL
    }
  }
}

/**
 * Records that the last connection closed and took the -wal with it: any -wal with commits found
 * beside this database from now on isn't its own.
 */
export const markCleanStop = (path: string): void => {
  try {
    fs.statSync(path + "-wal")
    return // another process still has it open
  } catch (e) {
    if (errnoOf(e) !== "ENOENT") return // this can't tell
  }
  const token = tryFileToken(path)
  if (token !== undefined && token !== 0) writeOwner(path, { token, wal: OWNER_CLEAN_STOP })
}

/**
 * Writes a random token, unless another process got there first, and checkpoints so that it reaches
 * the main file's header. On a connection of its own, as Go's setToken takes one from the pool.
 */
export const setToken = (sql: SqlClient.SqlClient) =>
  Effect.scoped(
    Effect.gen(function* () {
      const conn = yield* sql.reserve
      const exec = (s: string) => conn.executeUnprepared(s, [], undefined)
      yield* exec("BEGIN IMMEDIATE")
      const set = Effect.gen(function* () {
        const rows = yield* exec("PRAGMA application_id")
        const current = Number((rows[0] as { application_id?: unknown } | undefined)?.application_id ?? 0)
        if (current === 0) {
          // application_id is signed, and a value of 0 means none.
          const token = ((randomBytes(4).readUInt32BE(0) >>> 1) | 1) >>> 0
          yield* exec(`PRAGMA application_id = ${token}`)
        }
      })
      yield* set.pipe(Effect.tapError(() => Effect.ignore(exec("ROLLBACK")))) // the error is what matters
      yield* exec("COMMIT")
      yield* exec("PRAGMA wal_checkpoint(TRUNCATE)")
    })
  )

/**
 * Gives a database its token if it has none, and records whose -wal this is. It runs on a clean,
 * writable open only, the -wal having been empty when it began: with commits in it, this can't know
 * whose they are. Failing here only leaves checkWALBelongs unable to tell until the next open, so
 * nothing here stops the open.
 */
export const claimWAL = (sql: SqlClient.SqlClient, path: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    let token = tryFileToken(path)
    if (token === undefined) return
    if (token === 0) {
      const ok = yield* setToken(sql).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
      if (!ok) return
      token = tryFileToken(path)
      if (token === undefined || token === 0) return // another process's commits kept the checkpoint from finishing
    }
    let walID = "-"
    try {
      walID = fileID(path + "-wal")
    } catch {
      // no telling
    }
    writeOwner(path, { token, wal: walID })
  })

/** The refusal of a -wal that may not be this database's: the operator-approved text. */
export const walRefusal = (path: string): WALRefusedError => {
  const wal = path + "-wal"
  const owner = path + OWNER_SUFFIX
  return new WALRefusedError({
    message: `${wal} holds writes that may belong to a different copy of this database, so LocalBase didn't open it: replaying them could replace or damage this database. If they don't belong here, move ${wal} somewhere safe and try again. If they do, as after copying a whole root, remove ${owner} and try again. Removing ${owner} is safe only then.`
  })
}

/**
 * Refuses a -wal with commits in it that isn't this database's. A -wal says nothing of which
 * database it belongs to, and SQLite would replay it into this one and damage it ("Mispairing
 * database files and hot journals", https://www.sqlite.org/howtocorrupt.html). It can't see a root
 * with no owner file yet, an older copy of the same database put back under its own later -wal, or a
 * different -wal that lands on the recorded inode number after a crash.
 */
export const walBelongs = (path: string): WALRefusedError | undefined => {
  const wal = path + "-wal"
  try {
    if (fs.statSync(wal).size === 0) return undefined
  } catch {
    return undefined
  }
  if (!exists(path + OWNER_SUFFIX)) return undefined // no record, as on a root that hasn't opened with this build
  let recorded: OwnerRecord
  try {
    recorded = readOwner(path)
  } catch {
    return walRefusal(path)
  }
  const token = tryFileToken(path)
  if (token === undefined) return undefined
  if (token !== recorded.token) return walRefusal(path)
  // After a clean stop the record names no file, so no -wal can match it, whatever inode it has.
  if (recorded.wal !== "-") {
    try {
      if (fileID(wal) !== recorded.wal) return walRefusal(path)
    } catch {
      // gone since: nothing to replay
    }
  }
  return undefined
}

/** The check every open makes, for a caller that has to open a database its own way. */
export const checkWALBelongs = (path: string): Effect.Effect<void, WALRefusedError> => {
  const refused = walBelongs(path)
  return refused === undefined ? Effect.void : Effect.fail(refused)
}

/** Whether a database's own header says it's in write-ahead logging. No file reads as not. */
export const inWAL = (path: string): boolean => {
  try {
    return readFile(path, (fd) => {
      const header = readAt(fd, 20, 0)
      if (header.length < 20) return false
      return (
        new TextDecoder("latin1").decode(header.subarray(0, 15)) === "SQLite format 3" && header[18] === WAL_HEADER_MODE
      )
    })
  } catch {
    return false
  }
}

// The private copies.

export const STAGE_PREFIX = "localbase-read-"
/** How old a copy with no living owner is before anyone else removes it. */
export const STAGE_MAX_AGE_MS = 60 * 60 * 1000
/** A file in a copy's folder, locked for as long as its process holds the copy. */
export const STAGE_LOCK_NAME = ".owner"

const env = (name: string): Effect.Effect<string> => Config.String(name).pipe(Effect.orElseSucceed(() => ""))

/** os.UserCacheDir: the user's cache folder, or undefined where there is none. */
const userCacheDir: Effect.Effect<string | undefined> = Effect.gen(function* () {
  if (process.platform === "win32") return process.env.LOCALAPPDATA || undefined
  if (process.platform === "darwin") {
    const home = yield* env("HOME")
    return home === "" ? undefined : join(home, "Library", "Caches")
  }
  const xdg = yield* env("XDG_CACHE_HOME")
  if (xdg !== "") return isAbsolute(xdg) ? xdg : undefined
  const home = yield* env("HOME")
  return home === "" ? undefined : join(home, ".cache")
})

/** os.TempDir: $TMPDIR, or /tmp. */
const tempDir: Effect.Effect<string> = Effect.map(env("TMPDIR"), (t) =>
  process.platform === "win32" ? tmpdir() : t === "" ? "/tmp" : t
)

/** Where a copy goes: the user's cache folder, or the temp folder if there's none. */
export const stageParent: Effect.Effect<string> = Effect.gen(function* () {
  const cache = yield* userCacheDir
  if (cache !== undefined) {
    const parent = join(cache, "local-base")
    try {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
      return parent
    } catch {
      // the temp folder
    }
  }
  return yield* tempDir
})

/** Everywhere a copy could be, since the cache folder can come and go. */
export const stageParents: Effect.Effect<ReadonlyArray<string>> = Effect.gen(function* () {
  const cache = yield* userCacheDir
  const parents = cache === undefined ? [] : [join(cache, "local-base")]
  return [...parents, yield* tempDir]
})

/** Which root a copy came from, so that one root's uninstall leaves another's alone. */
export const stageTag = (rootDir: string): Effect.Effect<string> =>
  canonical(rootDir).pipe(
    Effect.orElseSucceed(() => clean(rootDir)),
    Effect.map((dir) => hash(dir).slice(0, 16))
  )

const LOCK_EX = 2
const LOCK_NB = 4
const LOCK_UN = 8

type Flock = (fd: number, op: number) => number
let flockFn: Flock | null | undefined

/** flock(2) from libc; null where it can't be loaded. */
const flock = (): Flock | null => {
  if (flockFn !== undefined) return flockFn
  const lib = process.platform === "darwin" ? "libc.dylib" : process.platform === "linux" ? "libc.so.6" : undefined
  try {
    flockFn = lib === undefined ? null : dlopen(lib, { flock: { args: ["i32", "i32"], returns: "i32" } }).symbols.flock
  } catch {
    flockFn = null
  }
  return flockFn
}

/** Takes an exclusive lock on fd without waiting: whether it got it. */
export const tryLock = (fd: number): boolean => {
  const f = flock()
  return f !== null && f(fd, LOCK_EX | LOCK_NB) === 0
}

/** Each copy's lock file, kept open until its copy is removed. */
const heldStages = new Map<string, number>()

const holdStage = (stage: string): void => {
  let fd: number
  try {
    fd = fs.openSync(
      join(stage, STAGE_LOCK_NAME),
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    )
  } catch {
    return // stageOwnerGone goes by the pid instead
  }
  if (!tryLock(fd)) {
    fs.closeSync(fd) // the same
    return
  }
  heldStages.set(stage, fd)
}

/** Whether pid names a live process: kill(pid, 0) not answering ESRCH. */
const processGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return false
  } catch (e) {
    return errnoOf(e) === "ESRCH"
  }
}

/**
 * Whether the process holding a copy has ended, given the folder's name after the prefix. A copy with
 * no lock file goes by its pid, which a new process can reuse: then it counts as held until that
 * process ends. Anything that can't be told counts as held.
 */
export const stageOwnerGone = (path: string, name: string): boolean => {
  const dash = name.indexOf("-")
  const pidText = dash < 0 ? name : name.slice(0, dash)
  const pid = /^[+-]?\d+$/.test(pidText) ? Number(pidText) : NaN
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  if (process.platform === "win32") return processGone(pid)
  let fd: number
  try {
    fd = fs.openSync(join(path, STAGE_LOCK_NAME), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (e) {
    if (errnoOf(e) !== "ENOENT") return false
    return processGone(pid)
  }
  try {
    if (tryLock(fd)) {
      flock()?.(fd, LOCK_UN) // closing lets go as well
      return true
    }
    return false
  } finally {
    fs.closeSync(fd) // only read
  }
}

/**
 * Whether this entry is a real folder of this user's, with the name a copy has: its name after the
 * prefix. A symlink with that name isn't one, and in a shared temp folder another user's isn't this
 * user's to touch.
 */
const ownStage = (path: string, entry: fs.Dirent): string | undefined => {
  if (!entry.name.startsWith(STAGE_PREFIX) || !entry.isDirectory()) return undefined
  try {
    const info = fs.lstatSync(path)
    if (!info.isDirectory() || (process.platform === "win32" ? !privatePath(path) : info.uid !== process.getuid?.()))
      return undefined
  } catch {
    return undefined
  }
  return entry.name.slice(STAGE_PREFIX.length)
}

const readDir = (dir: string): Array<fs.Dirent> => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  } catch {
    return []
  }
}

/**
 * Removes copies a crash left: they can hold secrets. Only ones past STAGE_MAX_AGE_MS whose process
 * has gone, named as this code names them.
 */
export const sweepStages = (parent: string, now: number): void => {
  for (const e of readDir(parent)) {
    const path = join(parent, e.name)
    const name = ownStage(path, e)
    if (name === undefined) continue
    let mtime: number
    try {
      mtime = fs.lstatSync(path).mtimeMs
    } catch {
      continue
    }
    if (now - mtime < STAGE_MAX_AGE_MS) continue
    if (stageOwnerGone(path, name)) removeAll(path)
  }
}

/** Go's os.MkdirTemp: a new private folder named prefix and random digits. */
const makeTempDir = (parent: string, prefix: string): string => {
  for (;;) {
    const p = join(parent, prefix + String(randomBytes(4).readUInt32BE(0)))
    try {
      fs.mkdirSync(p, { mode: 0o700 })
      return p
    } catch (e) {
      if (errnoOf(e) !== "EEXIST") throw e
    }
  }
}

/** Copies a database or its -wal through readFile, into a new private file. */
const copyPrivate = (from: string, to: string): void =>
  readFile(from, (fd, size) => {
    const out = fs.openSync(to, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    try {
      const chunk = 1 << 20
      for (let off = 0; off < size; off += chunk) {
        const b = readAt(fd, Math.min(chunk, size - off), off)
        for (let w = 0; w < b.length;) w += fs.writeSync(out, b, w)
        if (b.length < Math.min(chunk, size - off)) break
      }
    } finally {
      fs.closeSync(out)
    }
  })

/** Go's `_ = os.RemoveAll(path)`: removes what it can, and a failure is ignored. */
const removeAll = (path: string): void => {
  try {
    fs.rmSync(path, { recursive: true, force: true })
  } catch {
    // as Go: what can't be removed stays, and nothing waits on it
  }
}

/** Removes a private copy: it can hold secrets. A crash leaves it, private, for sweepStages. */
export const removeStage = (stage: string): void => {
  if (stage === "") return
  removeAll(stage)
  const fd = heldStages.get(stage)
  if (fd !== undefined) {
    heldStages.delete(stage)
    fs.closeSync(fd) // nothing was written to it
  }
}

/** Where a notice that a copy was read goes. */
export type Notice = (line: string) => void

export const toStderr: Notice = (line) => {
  process.stderr.write(line + "\n")
}

export const NOTICE_COPY = "Read a copy of this root's database, as it stood just now."

const fsError = (cause: unknown) =>
  new StoreError({ message: cause instanceof Error ? cause.message : String(cause), cause })

/**
 * A private copy of the database and its -wal: stage is the folder to remove afterwards, read the
 * file to open. A copy of files someone is writing can be torn, so it's taken only with nobody
 * holding the root.
 */
export const privateCopy = (
  path: string,
  notice: Notice
): Effect.Effect<{ readonly stage: string; readonly read: string }, InUseError | StoreError> =>
  Effect.gen(function* () {
    if (yield* inUse(dirname(path))) return yield* new InUseError({})
    const parent = yield* stageParent
    const now = Date.now()
    for (const p of yield* stageParents) sweepStages(p, now)
    const tag = yield* stageTag(dirname(path))
    const stage = yield* Effect.try({
      try: () => makeTempDir(parent, `${STAGE_PREFIX}${process.pid}-${tag}-`),
      catch: fsError
    })
    holdStage(stage)
    const read = join(stage, basename(path))
    yield* Effect.try({
      try: () => {
        if (process.platform === "win32" && !privatePath(stage))
          throw Error("The Windows database copy directory is not private")
        copyPrivate(path, read)
        try {
          copyPrivate(path + "-wal", read + "-wal")
        } catch (e) {
          if (errnoOf(e) !== "ENOENT") throw e
        }
      },
      catch: fsError
    }).pipe(Effect.tapError(() => Effect.sync(() => removeStage(stage))))
    notice(NOTICE_COPY)
    return { stage, read }
  })

/**
 * The file to read for a read-only open. Opening a database in write-ahead logging with no process
 * attached makes a -shm and a -wal, which stay, and fails where they can't be made. So then this reads
 * a private copy of the database and its -wal. With a -shm there, a process is attached or left it,
 * and the file can be read as it is. stage is "" when there is no copy.
 */
export const readablePath = (
  path: string,
  notice: Notice
): Effect.Effect<{ readonly stage: string; readonly read: string }, InUseError | StoreError> => {
  if (!inWAL(path) || exists(path + "-shm")) return Effect.succeed({ stage: "", read: path })
  return privateCopy(path, notice)
}

/**
 * ReadablePath: the file a read of this database should open, by the same rule as openReadOnly, for a
 * command that reads it several times. done removes any copy.
 */
export const readablePathFor = (path: string) =>
  Effect.gen(function* () {
    yield* checkWALBelongs(path)
    const { stage, read } = yield* readablePath(path, toStderr)
    return { read, done: () => removeStage(stage) }
  })

/** PrivateCopy: a copy of this database and its -wal to read. done removes it. */
export const privateCopyFor = (path: string) =>
  Effect.map(privateCopy(path, toStderr), ({ stage, read }) => ({ read, done: () => removeStage(stage) }))

/** A private copy of a database, left by a read or still in use. */
export interface ReadCopy {
  readonly path: string
  readonly bytes: number
}

const stageBytes = (stage: string): number => {
  let total = 0
  for (const e of readDir(stage)) {
    try {
      const info = fs.lstatSync(join(stage, e.name))
      if (info.isFile()) total += info.size
    } catch {
      // gone
    }
  }
  return total
}

/**
 * This root's copies, of any age, in every place one could be. left are those whose process has
 * gone; reading are those held by another process, which removes them itself. This process's own are
 * in neither. Nothing here deletes anything.
 */
export const readCopies = (
  rootDir: string
): Effect.Effect<{ readonly left: ReadonlyArray<ReadCopy>; readonly reading: ReadonlyArray<ReadCopy> }> =>
  Effect.gen(function* () {
    const tag = `-${yield* stageTag(rootDir)}-`
    const left: Array<ReadCopy> = []
    const reading: Array<ReadCopy> = []
    for (const parent of yield* stageParents) {
      for (const e of readDir(parent)) {
        const path = join(parent, e.name)
        const name = ownStage(path, e)
        if (name === undefined || !name.includes(tag)) continue
        const dash = name.indexOf("-")
        if ((dash < 0 ? name : name.slice(0, dash)) === String(process.pid) && heldStages.has(path)) continue
        const found = { path, bytes: stageBytes(path) }
        if (stageOwnerGone(path, name)) left.push(found)
        else reading.push(found)
      }
    }
    return { left, reading }
  })

/**
 * Removes a copy readCopies found left. It looks again first, so a copy that has come into use since
 * stays. rmSync doesn't follow a symlink inside the folder.
 */
export const removeReadCopy = (c: ReadCopy): Effect.Effect<void, StoreError> =>
  Effect.try({
    try: () => {
      let info: fs.Stats
      try {
        info = fs.lstatSync(c.path)
      } catch (e) {
        if (errnoOf(e) === "ENOENT") return
        throw e
      }
      const base = basename(c.path)
      if (
        !base.startsWith(STAGE_PREFIX) ||
        !info.isDirectory() ||
        !stageOwnerGone(c.path, base.slice(STAGE_PREFIX.length))
      ) {
        throw new Error("it isn't a copy whose process has gone")
      }
      fs.rmSync(c.path, { recursive: true, force: true })
    },
    catch: fsError
  })
