// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a backup is made of, for writing one and for reading one: the paths a backup may hold, its limits, its working
 * directories and how they're cleaned up.
 */
import { compareBytes } from "../shared/order.ts"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { basename, dirname, isAbsolute, join, posix, relative } from "node:path"
import * as backends from "../backends/backends.ts"
import { RESTORE_JOURNAL_NAME } from "../root/files.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { RECORD_NAME } from "../secrets/record.ts"
import { NAMES_HERE } from "../shared/fileName.ts"
import { ID_PATTERN as VOICE_ID, MAX_UPLOAD_BYTES as VOICE_MAX_BYTES } from "../voices/voices.ts"
import { BackupError, failure, messageOf } from "./errors.ts"
import type { File } from "./manifest.ts"
import { ownedByMe } from "./secrets.ts"

export const MANIFEST_ENTRY = "manifest.json"
export const FILES_PREFIX = "files/"
export const BEFORE_PREFIX = ".before-restore-"
/**
 * Names a working directory, so one a killed run leaves is obvious. It holds what a backup holds, secrets
 * included, for as long as it exists.
 */
export const TEMPORARY_PREFIX = ".local-base-temporary-"

/** Said before a restore asks, and in every manifest. */
export const SIGN_OUT_LINE =
  "A restore signs everyone out. Active API keys keep working, except as said here, and revoked ones stay revoked."
export const REVOKED_LINE =
  "A key revoked, or a user removed or disabled, on the root being replaced stays that way, whatever this backup says."
/** For where a file could bring in an administrator's key unnoticed. */
export const HELD_KEY_LINE =
  "On a root with no keys, a key that can do more than make requests stays out, unless you name it with --bring-back-key."
/** What REVOKED_LINE doesn't cover: a key rotated because its secret got out. */
export const CHANGED_KEY_LINE =
  "On a root with keys of its own, a key changed there keeps its current secret and permissions, and a key missing there stays out, unless you name it with --bring-back-key."

// These limits are constants, because a backup is input from someone else: none of them is ever taken
// from a manifest.
export const MAX_MANIFEST_BYTES = 8 << 20
export const MAX_FILE_BYTES = 8 * 2 ** 30
export const MAX_TOTAL_BYTES = 16 * 2 ** 30
export const MAX_ENTRIES = 20000
// What a backup can really hold. A compressed file can list far more than it weighs, and these files
// are read into memory, so each is held to what a root writes.
export const MAX_SETTINGS_FILE_BYTES = 8 << 20
export const MAX_SETTINGS_TOTAL_BYTES = 64 << 20
// What a database can really hold. Usage piles up, and nothing here reads it.
export const MAX_DATABASE_ROWS = 100_000
export const MAX_DATABASE_TABLE_BYTES = 16 << 20
export const MAX_DATABASE_VALUE_BYTES = 1 << 20
export const MAX_PATH_LENGTH = 512

/** All a backup holds, and all a restore accepts. */
export const INCLUDED_FILES: ReadonlyArray<string> = [
  "local-base.db",
  "ui-access.json",
  "email-delivery.json",
  "credentials/auth-profiles.json"
]
export const INCLUDED_DIRS: ReadonlyArray<string> = ["catalog.d", "backends.d", "voices"]

/** Why each other thing a root holds stays out. */
export const NOT_INCLUDED_TOP: Readonly<Record<string, string>> = {
  models: "Large, and downloaded again. Restore lists which to install",
  runs: "Replies in progress. No prompt or reply ever goes in a backup",
  research: "Questions and reports, which are kept for a day. None ever goes in a backup",
  logs: "Not settings, and they stay on the computer they describe",
  bin: "Downloaded again, and programs should not travel in a data file",
  runtime: "Tied to this machine and this process",
  service: "Tied to this machine. `start` writes it again",
  cache: "Fetched again",
  "catalog-feed.json": "Restore leaves the catalog feed off. Turn it on again if you use it",
  ".localbase-root.json": "Restore makes its own, since a marker names one root",
  [RECORD_NAME]: "Says which key this root's secrets are encrypted with. That key stays on this computer",
  "local-base.db-wal": "Part of the database, which is copied whole",
  "local-base.db-shm": "Part of the database, which is copied whole",
  "local-base.db-journal": "SQLite's record of a write in progress. The copy holds only finished writes",
  "local-base.db-wal-owner": "Says which database a -wal belongs to. A restored database writes its own",
  "local-base.db-wal-owner.tmp": "Left by a process stopped while writing that note",
  [RESTORE_JOURNAL_NAME]: "Left by a restore that did not finish"
}

/**
 * Where backups go unless told otherwise: beside the root and not in it, so uninstall leaves them, and a
 * backup never holds a backup.
 */
export const defaultDir = (rootDir: string): string => rootDir + "-backups"

export const lstat = (p: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(p)
  } catch {
    return undefined
  }
}

/** An estimate for the report: what can't be read counts as nothing, and the walk never stops. */
export const sizeOf = (p: string): number => {
  const info = lstat(p)
  if (info === undefined) return 0
  if (info.isFile()) return info.size
  if (!info.isDirectory()) return 0
  let total = 0
  let names: Array<string> = []
  try {
    names = fs.readdirSync(p)
  } catch {
    return 0
  }
  for (const n of names) total += sizeOf(join(p, n))
  return total
}

/** The most a file in a backup can be, by what it is. */
export const maxBytesOf = (rel: string): number => {
  if (rel === "local-base.db") return MAX_FILE_BYTES
  if (rel.startsWith("voices/")) return VOICE_MAX_BYTES
  return MAX_SETTINGS_FILE_BYTES
}

/** Whether a file counts toward what a restore reads into memory. */
export const isSettingsFile = (rel: string): boolean => rel !== "local-base.db" && !rel.startsWith("voices/")

/** Normalizes a slash-separated relative path: no empty or "." parts, and ".." resolved. */
const cleanSlash = (p: string): string => {
  const out = posix.normalize(p)
  return out.length > 1 && out.endsWith("/") ? out.slice(0, -1) : out
}

/**
 * Every path a backup may hold, for writing one and for reading one. They must not disagree: a file one
 * writes and the other refuses makes a backup that can never be restored. Each directory holds only what its
 * reader reads. Anything else there is listed as unknown.
 */
export const holdable = (rel: string): boolean => {
  if (
    rel.length === 0 ||
    Buffer.byteLength(rel) > MAX_PATH_LENGTH ||
    /[\\\0\r\n]/.test(rel) ||
    rel.startsWith("/") ||
    cleanSlash(rel) !== rel
  ) {
    return false
  }
  if (INCLUDED_FILES.includes(rel)) return true
  const slash = rel.lastIndexOf("/")
  const dir = slash < 0 ? "" : rel.slice(0, slash)
  const name = rel.slice(slash + 1)
  switch (dir) {
    case "catalog.d":
    case "backends.d":
      return name.endsWith(".json") && !name.startsWith(".") && NAMES_HERE.allows(name)
    case "voices":
      return name.endsWith(".wav") && VOICE_ID.test(name.slice(0, -4))
  }
  return false
}

/**
 * Why a custom backend's file is not usable, or the definition. The gateway skips such
 * a file, and a restore refuses it.
 */
export const backendProblem = (file: string, builtin: backends.Registry): backends.Definition | BackupError => {
  const d = backends.readCustomSync(file)
  if (d instanceof backends.BackendError) return failure(d.message, d)
  if (basename(file) !== d.id + ".json") return failure(`it should be named ${d.id}.json`)
  if (builtin.get(d.id) !== undefined) return failure(`it has the id of a built-in backend, ${d.id}`)
  return d
}

export const jsonFilesIn = (dir: string): Array<string> => {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .sort(compareBytes)
      .map((n) => join(dir, n))
  } catch {
    return []
  }
}

export const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/** survey sorts every entry of a root into what a backup holds and what it leaves out. */
export const TEMPORARY_RE = /^\.local-base-temporary-(backup|restore)-([0-9]+)-[0-9]+$/

/** Makes a private working directory, named for what made it and its process. */
export const newTemporary = (dir: string, kind: string) =>
  sys(dir, () => {
    for (;;) {
      const path = join(dir, `${TEMPORARY_PREFIX}${kind}-${process.pid}-${Math.floor(Math.random() * 4294967296)}`)
      try {
        fs.mkdirSync(path, 0o700)
      } catch (e) {
        if (typeof e === "object" && e !== null && "code" in e && e.code === "EEXIST") continue
        throw e
      }
      try {
        fs.chmodSync(path, 0o700)
      } catch (e) {
        fs.rmSync(path, { recursive: true, force: true })
        throw e
      }
      return path
    }
  })

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return typeof e === "object" && e !== null && "code" in e && e.code === "EPERM"
  }
}

/**
 * abandoned lists working directories in dir whose process is gone. A process that is killed can't clean
 * up, so these are found afterwards, by whoever looks next.
 */
export const abandonedIn = (dir: string): Array<string> => {
  let names: Array<string>
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: Array<string> = []
  for (const name of names.sort(compareBytes)) {
    const m = TEMPORARY_RE.exec(name)
    if (m === null) continue
    const info = lstat(join(dir, name))
    if (info === undefined || !info.isDirectory() || !ownedByMe(info)) continue
    const pid = Number(m[2])
    if (!Number.isSafeInteger(pid)) continue
    if (alive(pid)) continue // that process is still working
    out.push(join(dir, name))
  }
  return out
}

/** What a backup is called in its working directory, until it is linked to its own name. */
export const WORKING_NAME = "archive"

/**
 * Takes away the working name of a finished backup whose process was killed before it could. A file with two names
 * is refused, since the other may be someone's way to change it. No data goes: it is the same file.
 */
export const dropWorkingName = (file: string, info: fs.Stats): void => {
  for (const dir of abandonedIn(dirname(file))) {
    const name = join(dir, WORKING_NAME)
    const other = lstat(name)
    if (!other?.isFile() || other.dev !== info.dev || other.ino !== info.ino) continue
    try {
      fs.unlinkSync(name)
    } catch {
      // Then the file is refused, which says what to do.
    }
  }
}

/** Lists what killed runs left around a root, for doctor. It removes nothing. */
export const abandoned = (rootDir: string): Array<string> => [
  ...abandonedIn(dirname(rootDir)),
  ...abandonedIn(defaultDir(rootDir))
]

/** Removes what killed runs left in these places, and says so. */
export const sweep = (...places: ReadonlyArray<string>): Array<string> => {
  const said: Array<string> = []
  for (const place of new Set(places)) {
    for (const path of abandonedIn(place)) {
      try {
        fs.rmSync(path, { recursive: true, force: true })
      } catch (e) {
        said.push(
          "An interrupted run left private files at " +
            path +
            ", and they could not be removed. They may hold secrets: " +
            messageOf(e)
        )
        continue
      }
      said.push("Removed private files an interrupted run left at " + path + ".")
    }
  }
  return said
}

export const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

export const inside = (p: string, dir: string): boolean => {
  const rel = relative(dir, p)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../")
}

/** UTC as "20060102-150405". */
export const stampOf = (d: Date): string => {
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
}

/** Reads a file's size and SHA-256. */
export const describe = (path: string, rel: string) =>
  sys(path, (): File => {
    const fd = fs.openSync(path, fs.constants.O_RDONLY)
    try {
      const h = createHash("sha256")
      const buf = new Uint8Array(1 << 16)
      let size = 0
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null)
        if (n === 0) break
        h.update(buf.subarray(0, n))
        size += n
      }
      return { path: rel, size, sha256: h.digest("hex") }
    } finally {
      fs.closeSync(fd)
    }
  })
