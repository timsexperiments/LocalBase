// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Opens, reads and writes this user's own plain files without letting anything planted at a path (a link, a
 * FIFO, another user's file, a second hard link) redirect a write or a truncate.
 *
 * The file system calls are Node's synchronous ones, run inside effects: each check and the open it guards
 * happen back to back, with nothing else of this process in between.
 */
import { privatePath } from "../windows/access.ts"
import { dlopen } from "bun:ffi"
import { Data, Effect } from "effect"
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { basename, dirname, isAbsolute, join, parse, sep } from "node:path"

const HARD_LINK_PROBLEM = "it has another hard link"

/**
 * A log or checkpoint path that cannot be trusted: something other than this user's own plain file,
 * which could send a write or a truncate somewhere else.
 */
export class UnsafeFileError extends Data.TaggedError("UnsafeFileError")<{
  readonly path: string
  readonly problem: string
  readonly message: string
}> {
  static make(path: string, problem: string): UnsafeFileError {
    const message =
      problem === HARD_LINK_PROBLEM
        ? `Refusing to use ${path}: ${problem}. That means a second name points at the same file, which a backup made with \`ln\` does. Delete the other name, or replace it with a real copy (\`cp\`), then try again.`
        : `Refusing to use ${path}: ${problem}. Remove it, check who can write to ${dirname(path)}, then try again.`
    return new UnsafeFileError({ path, problem, message })
  }
}

/** A file system call that failed. `code` is the errno name ("ENOENT" for a missing file). */
export class FileSystemError extends Data.TaggedError("FileSystemError")<{
  readonly path: string
  readonly code: string
  readonly message: string
  readonly cause?: unknown
}> {
  static from(path: string, cause: unknown): FileSystemError {
    const code =
      typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
        ? cause.code
        : "EUNKNOWN"
    const message = cause instanceof Error ? cause.message : String(cause)
    return new FileSystemError({ path, code, message, cause })
  }
}

export const isNotExist = (e: unknown): boolean => e instanceof FileSystemError && e.code === "ENOENT"

/**
 * The points in this module a test reaches into. The empty object is how the module runs, and the
 * plain exported functions pass that.
 */
export interface Options {
  /** Whose files count as ours; process.getuid by default. */
  readonly uid?: () => number
  /** Runs between the checks and the open: a swap the checks can't see. */
  readonly beforeOpen?: () => void
  /** Runs between the open and the re-checks: a swap after the open. */
  readonly afterOpen?: () => void
  /** How a written file is synced; {@link fullSync} by default. */
  readonly sync?: (fd: number, path: string) => void
}

const currentUid = (o: Options) => (o.uid ? o.uid() : (process.getuid?.() ?? -1))

const errno = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

/** Runs a synchronous call, failing with its errno. */
const sys = <A>(path: string, f: () => A) =>
  Effect.try({ try: f, catch: (e) => (e instanceof UnsafeFileError ? e : FileSystemError.from(path, e)) })

/** lstat, or undefined for a missing file. */
const lstatOrMissing = (path: string): fs.BigIntStats | undefined => {
  try {
    return fs.lstatSync(path, { bigint: true })
  } catch (e) {
    if (errno(e) === "ENOENT") return undefined
    throw e
  }
}

/** Why info is not this user's own plain file. */
const problemWith = (path: string, info: fs.BigIntStats, o: Options): string | undefined => {
  if (info.isSymbolicLink()) return "it is a symbolic link"
  if (!info.isFile()) return "it is not a regular file"
  if (process.platform === "win32") {
    if (!privatePath(path)) return "Windows ownership or permissions are not private"
  } else if (Number(info.uid) !== currentUid(o)) return "another user owns it"
  if (info.nlink > 1n) return HARD_LINK_PROBLEM
  return undefined
}

const ensureOwnedRegular = (path: string, info: fs.BigIntStats, o: Options): void => {
  const problem = problemWith(path, info, o)
  if (problem !== undefined) throw UnsafeFileError.make(path, problem)
}

const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino

/** Reports an unsafe file at path; a missing one is fine. */
export const checkOwnedRegular = Effect.fnUntraced(function* (path: string) {
  yield* sys(path, () => {
    const info = lstatOrMissing(path)
    if (info !== undefined) ensureOwnedRegular(path, info, {})
  })
})

/** For a writer that must not yield between its checks, such as the log sink. */
export const openOwnedRegularSync = (path: string, flags: number, o: Options = {}): number => {
  const before = lstatOrMissing(path)
  if (before !== undefined) ensureOwnedRegular(path, before, o)
  else if ((flags & fs.constants.O_CREAT) === 0) fs.lstatSync(path) // the missing file's own error
  o.beforeOpen?.()
  // O_NOFOLLOW covers a link planted after the check above, which could otherwise truncate its
  // target before any later check runs. O_NONBLOCK: a FIFO swapped in after the check must not hang
  // the open.
  let fd: number
  try {
    fd = fs.openSync(path, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
  } catch (e) {
    const code = errno(e)
    if (code === "ELOOP" || code === "EMLINK") throw UnsafeFileError.make(path, "it is a symbolic link")
    throw e
  }
  try {
    o.afterOpen?.()
    const opened = fs.fstatSync(fd, { bigint: true })
    ensureOwnedRegular(path, opened, o)
    const after = fs.lstatSync(path, { bigint: true })
    ensureOwnedRegular(path, after, o)
    if (!sameFile(opened, after) || (before !== undefined && !sameFile(before, after))) {
      throw UnsafeFileError.make(path, "it changed while being opened")
    }
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600)
    return fd
  } catch (e) {
    fs.closeSync(fd)
    throw e
  }
}

/** {@link openOwnedRegular} with the points a test reaches into. */
export const openOwnedRegularWith = (path: string, flags: number, o: Options) =>
  sys(path, () => openOwnedRegularSync(path, flags, o))

/**
 * Opens this user's own plain file without following a link, and checks the path still names what
 * it opened. The file ends up 0600. A missing file fails with ENOENT unless flags create it. Returns
 * a file descriptor the caller closes; keep using it rather than the path.
 */
export const openOwnedRegular = (path: string, flags: number) => openOwnedRegularWith(path, flags, {})

/** {@link openOwnedRegular}, closed when the scope closes. */
export const openOwnedRegularScoped = (path: string, flags: number) =>
  Effect.acquireRelease(openOwnedRegular(path, flags), (fd) => Effect.sync(() => fs.closeSync(fd)))

/** fs.readFileSync through {@link openOwnedRegular}. */
export const readOwnedRegular = Effect.fnUntraced(function* (path: string) {
  const fd = yield* openOwnedRegularScoped(path, fs.constants.O_RDONLY)
  return yield* sys(path, () => new Uint8Array(fs.readFileSync(fd)))
}, Effect.scoped)

/** fcntl's F_FULLFSYNC on macOS: flush the drive's cache too, not only the kernel's. */
const F_FULLFSYNC = 51

/**
 * fcntl from libc, on macOS only. Declared with two arguments: fcntl is variadic and F_FULLFSYNC
 * reads no third one, so none is passed.
 */
const fcntl =
  process.platform === "darwin"
    ? dlopen("libc.dylib", { fcntl: { args: ["i32", "i32"], returns: "i32" } }).symbols.fcntl
    : undefined

/**
 * On macOS F_FULLFSYNC, so the data is on the disk and not only in the drive's cache (Bun's fs.fsyncSync is a
 * plain fsync there); fsync where that fails, as on SMB mounts, and on every other system.
 */
export const fullSync = (fd: number): void => {
  if (fcntl !== undefined && fcntl(fd, F_FULLFSYNC) === 0) return
  fs.fsyncSync(fd)
}

const defaultSync = fullSync

const writeAll = (fd: number, data: Uint8Array) => {
  for (let off = 0; off < data.length;) off += fs.writeSync(fd, data, off)
}

/** A fresh temporary name beside path, created exclusively and private. */
const createTemp = (dir: string, prefix: string, suffix: string): { readonly fd: number; readonly path: string } => {
  for (let attempt = 0; ; attempt++) {
    const path = join(dir, prefix + randomBytes(8).toString("hex") + suffix)
    try {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW
      return { fd: fs.openSync(path, flags, 0o600), path }
    } catch (e) {
      if (errno(e) !== "EEXIST" || attempt >= 100) throw e
    }
  }
}

const removeQuietly = (path: string) => {
  try {
    fs.unlinkSync(path)
  } catch {
    // already gone, or published under its new name
  }
}

/** Removes this user's temporary files that writes of path left when their process was killed. */
export const removeAbandonedWrites = (path: string) => {
  const prefix = basename(path) + "."
  for (const name of fs.readdirSync(dirname(path))) {
    if (!name.startsWith(prefix) || !/^[0-9a-f]{16}\.tmp$/.test(name.slice(prefix.length))) continue
    const left = join(dirname(path), name)
    const info = fs.lstatSync(left, { throwIfNoEntry: false })
    if (info?.isFile() && info.uid === currentUid({})) removeQuietly(left)
  }
}

const toBytes = (data: Uint8Array | string) => (typeof data === "string" ? new TextEncoder().encode(data) : data)

/** {@link writePrivateAtomic} as a plain call that throws. */
export const writePrivateAtomicSync = (path: string, data: Uint8Array | string, o: Options = {}) => {
  const tmp = createTemp(dirname(path), basename(path) + ".", ".tmp")
  try {
    try {
      writeAll(tmp.fd, toBytes(data))
      // The data reaches the disk before the name does. Otherwise a crash can keep the rename and
      // lose the data, and a restore journal or a settings file is then there and empty.
      ;(o.sync ?? defaultSync)(tmp.fd, tmp.path)
    } finally {
      fs.closeSync(tmp.fd)
    }
    fs.renameSync(tmp.path, path)
  } finally {
    removeQuietly(tmp.path)
  }
}

/** {@link writePrivateAtomic} with the sync a test can see run, and fail. */
export const writePrivateAtomicWith = (path: string, data: Uint8Array | string, o: Options) =>
  Effect.try({
    try: () => writePrivateAtomicSync(path, data, o),
    catch: (e) => FileSystemError.from(path, e)
  })

/**
 * Replaces path with a new private file. The temporary name is fresh and exclusive, so nothing
 * planted can redirect the write, and the rename replaces a link at path rather than following it.
 */
export const writePrivateAtomic = (path: string, data: Uint8Array | string) => writePrivateAtomicWith(path, data, {})

/**
 * {@link writePrivateAtomic} for settings and caches: a planted link or other unsafe file at path
 * fails the write with a clear error instead of being quietly replaced, and whatever it points at
 * stays untouched.
 */
export const writePrivateChecked = Effect.fnUntraced(function* (path: string, data: Uint8Array | string) {
  yield* checkOwnedRegular(path)
  yield* writePrivateAtomicWith(path, data, {})
})

/**
 * Logs a refused write for a caller that otherwise ignores write failures, so a planted link there
 * can still be found. Path and reason only. Other errors stay as quiet as they were.
 */
export const warnRefusedWrite = (error: unknown): Effect.Effect<void> =>
  error instanceof UnsafeFileError
    ? Effect.logWarning(`A write was refused: ${error.message}`).pipe(
        Effect.annotateLogs({ event: "root.write-refused", path: error.path, problem: error.problem })
      )
    : Effect.void

// ---- publishing a new file

/** realDir given a relative directory. */
export class NotAbsoluteError extends Data.TaggedError("NotAbsoluteError")<{ readonly dir: string }> {
  override get message() {
    return "safefile: not an absolute directory"
  }
}

/** realDir finding a component that is missing, not a directory, or a link. */
export class NotRealDirError extends Data.TaggedError("NotRealDirError")<{ readonly dir: string }> {
  override get message() {
    return "safefile: not a real directory"
  }
}

/** What macOS keeps under /private and names by a link at the top. */
const darwinAliases = ["/var", "/tmp", "/etc"]

/**
 * Checks that every component of the absolute directory dir is a real directory, not a symlink, and
 * returns it, with macOS's /var, /tmp and /etc read as their /private targets.
 */
export const realDir = Effect.fnUntraced(function* (dir: string) {
  if (!isAbsolute(dir)) return yield* new NotAbsoluteError({ dir })
  let d = dir
  if (process.platform === "darwin") {
    const alias = darwinAliases.find((a) => d === a || d.startsWith(a + "/"))
    if (alias !== undefined) d = "/private" + d
  }
  let cur = parse(d).root
  for (const part of d.slice(cur.length).split(sep)) {
    if (part === "") continue
    cur = join(cur, part)
    const st = lstatOrMissingQuiet(cur)
    if (st === undefined || !st.isDirectory() || st.isSymbolicLink()) return yield* new NotRealDirError({ dir })
  }
  return cur
})

const lstatOrMissingQuiet = (path: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(path)
  } catch {
    return undefined
  }
}

/**
 * Where publishNew failed: "create" (the temporary file), "write" (writing or syncing it), "link"
 * (publishing it, most often because name is there already) or "sync" (the directory: the file is
 * published, but whether its name would survive a crash isn't known).
 */
export class PublishError extends Data.TaggedError("PublishError")<{
  readonly step: "create" | "write" | "link" | "sync"
  readonly code: string
  readonly cause: unknown
}> {
  override get message() {
    return `safefile: publish (${this.step}): ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`
  }
}

const step =
  (s: PublishError["step"]) =>
  (cause: unknown): PublishError =>
    new PublishError({ step: s, code: errno(cause) ?? "EUNKNOWN", cause })

/**
 * Writes data to a new private file name in dir, which realDir has checked, and never replaces one:
 * a private temporary file in dir (tmpPrefix, random hex, ".tmp"), created without following a link,
 * is written and synced, then hard-linked to name, and dir is synced. The temporary file is always
 * removed.
 */
export const publishNew = Effect.fnUntraced(function* (
  dir: string,
  name: string,
  tmpPrefix: string,
  data: Uint8Array | string
) {
  const tmp = join(dir, tmpPrefix + randomBytes(16).toString("hex") + ".tmp")
  const fd = yield* Effect.try({
    try: () =>
      fs.openSync(
        tmp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600
      ),
    catch: step("create")
  })
  yield* Effect.gen(function* () {
    yield* Effect.try({
      try: () => {
        try {
          writeAll(fd, toBytes(data))
          fullSync(fd)
        } finally {
          fs.closeSync(fd)
        }
      },
      catch: step("write")
    })
    yield* Effect.try({ try: () => fs.linkSync(tmp, join(dir, name)), catch: step("link") })
    yield* Effect.try({
      try: () => {
        const d = fs.openSync(dir, fs.constants.O_RDONLY)
        try {
          fullSync(d)
        } finally {
          fs.closeSync(d)
        }
      },
      catch: step("sync")
    })
  }).pipe(Effect.ensuring(Effect.sync(() => removeQuietly(tmp))))
})
