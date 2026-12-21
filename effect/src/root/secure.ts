// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A root is private to the account that runs LocalBase, and what is in it decides who can sign in
 * and what gets executed. So before anything in a root is used, the directory is closed to everyone
 * else, and a root that someone else could already have written to is refused: tightening a mode
 * afterwards does not undo a file planted while it was open (internal/root/secure.go).
 */
import { privatePath } from "../windows/access.ts"
import { CString, dlopen, read } from "bun:ffi"
import { Data, Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { FileSystemError } from "../safefile/safefile.ts"
import { chmodDirectory, currentUid, etc, MARKER_NAME, type Options, ownerOf, RESTORE_JOURNAL_NAME } from "./files.ts"

/** What makes a root unsafe to use, and what to run about it. */
export class UnsafeRootError extends Data.TaggedError("UnsafeRootError")<{
  readonly path: string
  readonly problem: string
  readonly fix: string
}> {
  override get message(): string {
    // With no file to name, what's wrong is the whole sentence.
    return this.path === "" ? this.problem : `Refusing to use ${this.path}: ${this.problem}. ${this.fix}`
  }
}

export const OTHER_USER_OWNS = "another user owns it"
export const OTHERS_CAN_WRITE = "other users can change it"
export const RUNNING_AS_ROOT = "this command is running as root, and it belongs to another user"

/** Quotes s to paste into a shell. */
export const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

const errno = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

type GetPwUid = (uid: number) => unknown

let getpwuid: GetPwUid | null | undefined

/** getpwuid from libc, loaded on first use; null where it can't be. */
const loadGetPwUid = (): GetPwUid | null => {
  if (getpwuid !== undefined) return getpwuid
  const lib = process.platform === "darwin" ? "libc.dylib" : process.platform === "linux" ? "libc.so.6" : undefined
  try {
    getpwuid = lib === undefined ? null : dlopen(lib, { getpwuid: { args: ["u32"], returns: "ptr" } }).symbols.getpwuid
  } catch {
    getpwuid = null
  }
  return getpwuid
}

/** The account name of uid (Go's user.LookupId), or undefined. pw_name is struct passwd's first field everywhere. */
export const userName = (uid: number): string | undefined => {
  if (!Number.isInteger(uid) || uid < 0 || uid > 0xffffffff) return undefined
  const lookup = loadGetPwUid()
  if (lookup === null) return undefined
  const entry = lookup(uid)
  if (typeof entry !== "number" || entry === 0) return undefined
  const name = read.ptr(entry, 0)
  if (name === 0) return undefined
  // A narrow cast: read.ptr returns the pointer as a number, which CString takes as its Pointer.
  const s = new CString(name as Parameters<typeof read.ptr>[0]).toString()
  return s === "" ? undefined : s
}

/** How to name a user to sudo. */
export const runAs = (uid: number): string => userName(uid) ?? `'#${uid}'`

/**
 * Explains a path another user owns. Running as root is usually sudo out of habit, and would leave
 * files the owner cannot read, so that gets its own answer.
 */
const ownedByOther = (path: string, owner: number, isDir: boolean, o: Options): UnsafeRootError => {
  if (currentUid(o) === 0) {
    return new UnsafeRootError({
      path,
      problem: RUNNING_AS_ROOT,
      fix: `Run local-base without sudo, as the user who owns it: sudo -u ${runAs(owner)} local-base ...`
    })
  }
  const chown = isDir ? "sudo chown -R " : "sudo chown "
  return new UnsafeRootError({
    path,
    problem: OTHER_USER_OWNS,
    fix: `If it is yours, run: ${chown}"$(id -un)" ${shellQuote(path)}. If you did not put it there, remove it.`
  })
}

/** Explains a path other users can change. */
const writableByOthersError = (path: string): UnsafeRootError =>
  new UnsafeRootError({
    path,
    problem: OTHERS_CAN_WRITE,
    fix: `If you trust it, run: chmod go-w ${shellQuote(path)}. If you did not put it there, remove it.`
  })

/** The fields of an lstat result these checks read. */
export interface ModeInfo {
  readonly mode: number
  readonly gid: number
}

/**
 * Whether anyone but the owner could change a file or directory, going by its mode. Others always
 * count. A group counts unless it is provably the owner's alone, because a group usually means
 * other people: on macOS a file's group is normally staff, the primary group of every local
 * account. Pass an lstat result: a symbolic link's own mode means nothing.
 */
export const writableByOthers = (info: ModeInfo, o: Options = {}): boolean => {
  const perm = info.mode & 0o777
  if ((perm & 0o002) !== 0) return true
  if ((perm & 0o020) === 0) return false
  return !groupIsPrivate(info.gid, o)
}

/**
 * Calls fn on each entry of an account file until it answers false, and says whether the file was
 * read to its end. An entry starting with + or - pulls accounts in from elsewhere, so nothing can be
 * concluded from such a file.
 */
const readAccounts = (path: string, fn: (fields: Array<string>) => boolean): boolean => {
  let text: string
  try {
    text = fs.readFileSync(path, "utf8")
  } catch {
    return false
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (line === "" || line[0] === "#") continue
    if (line[0] === "+" || line[0] === "-") return false
    if (!fn(line.split(":"))) return false
  }
  return true
}

/**
 * Whether users and groups come only from local files. Without a configuration file they do (musl
 * has no name service switch).
 */
const accountsAreLocal = (o: Options): boolean => {
  let text: string
  try {
    text = fs.readFileSync(etc(o.nsswitch, "/etc/nsswitch.conf"), "utf8")
  } catch (e) {
    return errno(e) === "ENOENT"
  }
  for (const raw of text.split("\n")) {
    const line = raw.split("#")[0] ?? ""
    const colon = line.indexOf(":")
    if (colon < 0) continue
    const key = line.slice(0, colon).trim()
    if (key !== "passwd" && key !== "group") continue
    for (const source of line
      .slice(colon + 1)
      .split(/\s+/)
      .filter((s) => s !== "")) {
      if (source.startsWith("[")) continue
      if (source === "files" || source === "compat" || source === "systemd" || source === "altfiles") continue
      return false
    }
  }
  return true
}

/**
 * Whether a group is provably this user's alone: it is their primary group, it has their name,
 * nobody else is listed in it or has it as a primary group, and accounts come only from local
 * files. Anything that can't be established this way is a no, macOS included, whose accounts
 * aren't in these files.
 */
const groupIsPrivate = (gid: number, o: Options): boolean => {
  if (!accountsAreLocal(o)) return false
  const want = String(gid)
  const uid = String(currentUid(o))
  let me = ""
  let ok = readAccounts(etc(o.passwd, "/etc/passwd"), (f) => {
    // name:password:uid:gid:...
    if (f.length < 4) return false
    if (f[2] === uid) {
      me = f[0] ?? ""
      return f[3] === want
    }
    return f[3] !== want // someone else's primary group
  })
  if (!ok || me === "") return false
  let found = false
  ok = readAccounts(etc(o.group, "/etc/group"), (f) => {
    // name:password:gid:members
    if (f.length < 4) return false
    if (f[2] !== want) return true
    found = true
    if (f[0] !== me) return false
    return (f[3] ?? "").split(",").every((member) => member === "" || member === me)
  })
  return ok && found
}

/**
 * The files a root trusts, relative to it. Files LocalBase writes are 0600, so one that others can
 * write did not come from here. The database is not checked for that: older versions created it
 * under the umask, and it is tightened where it opens.
 */
const TRUSTED_FILES = [
  MARKER_NAME,
  RESTORE_JOURNAL_NAME,
  "ui-access.json",
  "email-delivery.json",
  "catalog-feed.json",
  join("credentials", "auth-profiles.json"),
  join("runtime", "ui-csrf.key"),
  join("service", "manifest.json")
]
const DATABASE_FILES = ["local-base.db", "local-base.db-wal", "local-base.db-shm"]
const TRUSTED_DIRS = ["credentials", "runtime", "service", "bin", "backends.d", "catalog.d"]
/** Every entry of these is read as configuration, and a backend names a program. */
const TRUSTED_LISTINGS = ["backends.d", "catalog.d"]

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/** lstat, or undefined for a missing path. */
const lstatOrMissing = (path: string): Effect.Effect<fs.Stats | undefined, FileSystemError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(fs.lstatSync(path))
    } catch (e) {
      return errno(e) === "ENOENT" ? Effect.succeed(undefined) : Effect.fail(FileSystemError.from(path, e))
    }
  })

/** Refuses an entry another user owns, or (unless writableIsFine) one others can change. */
export const checkEntry = (
  path: string,
  writableIsFine: boolean,
  o: Options
): Effect.Effect<void, UnsafeRootError | FileSystemError> =>
  Effect.gen(function* () {
    const info = yield* lstatOrMissing(path)
    if (info === undefined) return
    if (process.platform === "win32") {
      if (!privatePath(path)) return yield* windowsAccessError(path)
      return
    }
    const uid = ownerOf(o, path, info.uid)
    if (uid !== currentUid(o)) return yield* ownedByOther(path, uid, info.isDirectory(), o)
    // A symbolic link's own mode means nothing; its owner is what was checked.
    if (!writableIsFine && !info.isSymbolicLink() && writableByOthers(info, o)) {
      return yield* writableByOthersError(path)
    }
  })

const windowsAccessError = (path: string) =>
  new UnsafeRootError({
    path,
    problem: "Windows ownership or permissions are not private",
    fix: "Use a private folder under %LOCALAPPDATA% accessible only to your account, Administrators and SYSTEM."
  })
/** Refuses a directory this user does not own. It changes nothing. */
const checkOwner = (dir: string, info: fs.Stats, o: Options): Effect.Effect<void, UnsafeRootError> => {
  if (process.platform === "win32") return privatePath(dir) ? Effect.void : Effect.fail(windowsAccessError(dir))
  const uid = ownerOf(o, dir, info.uid)
  return uid !== currentUid(o) ? Effect.fail(ownedByOther(dir, uid, true, o)) : Effect.void
}

/**
 * Refuses a directory this user does not own, and closes it to others. What decides is the mode it
 * has afterwards, since some volumes accept a chmod and ignore it. A directory others can still
 * change stops the root, unless the volume is read-only, where nobody can.
 */
export const closeDirectory = (dir: string, o: Options): Effect.Effect<void, UnsafeRootError | FileSystemError> =>
  Effect.gen(function* () {
    let info = yield* sys(dir, () => fs.statSync(dir))
    yield* checkOwner(dir, info, o)
    if (process.platform === "win32") return
    if ((info.mode & 0o077) === 0) return
    try {
      chmodDirectory(o, dir, 0o700)
    } catch (e) {
      if (errno(e) === "EROFS") return
    }
    info = yield* sys(dir, () => fs.statSync(dir))
    if (writableByOthers(info, o)) return yield* writableByOthersError(dir)
  })

/**
 * Gives a root someone else owns its own answer, which an unreadable marker would otherwise hide
 * behind "permission denied". A path that can't be examined is left for the read that follows.
 */
export const checkBeforeReading = (dir: string, o: Options): Effect.Effect<void, UnsafeRootError | FileSystemError> =>
  Effect.gen(function* () {
    let info: fs.Stats
    try {
      info = fs.statSync(dir)
    } catch {
      return
    }
    yield* checkOwner(dir, info, o)
    yield* checkEntry(join(dir, MARKER_NAME), false, o)
  })

/** Checks an existing root before anything in it is used. */
export const secure = (dir: string, o: Options): Effect.Effect<void, UnsafeRootError | FileSystemError> =>
  Effect.gen(function* () {
    yield* closeDirectory(dir, o)
    for (const name of TRUSTED_FILES) yield* checkEntry(join(dir, name), false, o)
    for (const name of DATABASE_FILES) yield* checkEntry(join(dir, name), true, o)
    for (const name of TRUSTED_DIRS) yield* checkEntry(join(dir, name), false, o)
    for (const name of TRUSTED_LISTINGS) {
      let entries: Array<string>
      try {
        entries = fs.readdirSync(join(dir, name)).sort()
      } catch {
        continue // a missing or unreadable listing is reported where it is read
      }
      for (const e of entries) yield* checkEntry(join(dir, name, e), false, o)
    }
  })
