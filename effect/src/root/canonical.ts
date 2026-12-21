// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where a root is, and its canonical path (internal/root/root.go): `--root`, else `$LOCALBASE_ROOT`,
 * else `~/.local/share/local-base`, with symlinks resolved through the deepest existing ancestor as
 * Go's filepath.EvalSymlinks resolves them.
 */
import { Config, Data, Effect } from "effect"
import * as fs from "node:fs"
import { basename, isAbsolute, join, normalize, parse, sep } from "node:path"
import * as lease from "../lease/lease.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { goQuote } from "../termsafe/termsafe.ts"

/** A root that can't be used, for a reason other than trust ({@link UnsafeRootError}); the message is Go's. */
export class RootError extends Data.TaggedError("RootError")<{ readonly message: string }> {}

const env = (name: string): Effect.Effect<string> => Config.String(name).pipe(Effect.orElseSucceed(() => ""))

/** The user profile on Windows, $HOME elsewhere, or "" when it is unset. */
export const home: Effect.Effect<string> = env(process.platform === "win32" ? "USERPROFILE" : "HOME")

/** Use the non-roaming app data directory on Windows and ~/.local/share/local-base on Unix. */
export const defaultRoot: Effect.Effect<string> = Effect.map(
  process.platform === "win32" ? env("LOCALAPPDATA") : home,
  (h) =>
    h === ""
      ? ""
      : process.platform === "win32"
        ? join(h, "LocalBase", "data")
        : join(h, ".local", "share", "local-base")
)

/** The root from an explicit flag, then LOCALBASE_ROOT, then the default. */
export const resolve = (flagValue: string): Effect.Effect<string> =>
  flagValue !== ""
    ? Effect.succeed(flagValue)
    : Effect.flatMap(env("LOCALBASE_ROOT"), (v) => (v !== "" ? Effect.succeed(v) : defaultRoot))

/** sha256 of the canonical path; it names the service unit, and the root's operation lease. */
export const hash = lease.hash

/** filepath.Clean for an absolute path. */
export const clean = (p: string): string => {
  const n = normalize(p)
  return n.length > parse(n).root.length && n.endsWith(sep) ? n.slice(0, -1) : n
}

const errno = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

const enotdir = (path: string) =>
  Object.assign(new Error(`ENOTDIR: not a directory, lstat '${path}'`), { code: "ENOTDIR", path })

/**
 * Go's filepath.EvalSymlinks for an absolute path: each component in turn, a link replaced by its
 * target. Unlike realpath(3) it keeps each name as spelled, so on a case-insensitive volume
 * `/users/x` stays `/users/x`, as the marker Go wrote records it. Throws the lstat or readlink error.
 */
export const evalSymlinks = (input: string): string => {
  if (process.platform === "win32") return fs.realpathSync.native(input)
  let path = input
  let volLen = path.startsWith("/") ? 1 : 0
  let vol = path.slice(0, volLen)
  let dest = vol
  let linksWalked = 0
  for (let start = volLen, end = volLen; start < path.length; start = end) {
    while (start < path.length && path[start] === "/") start++
    end = start
    while (end < path.length && path[end] !== "/") end++
    if (end === start) break
    const part = path.slice(start, end)
    if (part === ".") continue
    if (part === "..") {
      let r = dest.length - 1
      for (; r >= volLen; r--) if (dest[r] === "/") break
      if (r < volLen || dest.slice(r + 1) === "..") {
        if (dest.length > volLen) dest += "/"
        dest += ".."
      } else {
        dest = dest.slice(0, r)
      }
      continue
    }
    if (dest.length > 0 && !dest.endsWith("/")) dest += "/"
    dest += part
    const info = fs.lstatSync(dest)
    if (!info.isSymbolicLink()) {
      if (!info.isDirectory() && end < path.length) throw enotdir(dest)
      continue
    }
    if (++linksWalked > 255) throw new Error("EvalSymlinks: too many links")
    const link = fs.readlinkSync(dest)
    path = link + path.slice(end)
    if (link.startsWith("/")) {
      dest = "/"
      end = 1
      vol = "/"
      volLen = 1
    } else {
      let r = dest.length - 1
      for (; r >= volLen; r--) if (dest[r] === "/") break
      dest = r < volLen ? vol : dest.slice(0, r)
      end = 0
    }
  }
  return dest === "" ? "." : clean(dest)
}

/**
 * Resolves symlinks in the deepest existing ancestor and keeps the missing suffix, like the TS
 * canonicalLocalBaseRoot (on macOS /tmp is /private/tmp, and the marker records the resolved path).
 */
const resolveExistingAncestor = (p: string): Effect.Effect<string, FileSystemError> =>
  Effect.suspend(() => {
    const suffix: Array<string> = []
    let probe = p
    for (;;) {
      try {
        return Effect.succeed(join(evalSymlinks(probe), ...suffix))
      } catch (e) {
        if (errno(e) !== "ENOENT") return Effect.fail(FileSystemError.from(probe, e))
      }
      const parent = clean(join(probe, ".."))
      if (parent === probe) return Effect.succeed(p)
      suffix.unshift(basename(probe))
      probe = parent
    }
  })

/** The canonical form of a root path (symlinks resolved through the deepest existing ancestor). */
export const canonical = (dir: string): Effect.Effect<string, RootError | FileSystemError> => {
  if (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(dir))
    return Effect.fail(new RootError({ message: "Use an absolute local drive path for the Windows data directory" }))
  if (!isAbsolute(dir)) return Effect.fail(new RootError({ message: `root ${goQuote(dir)} must be an absolute path` }))
  if (/[\0\r\n]/.test(dir)) return Effect.fail(new RootError({ message: "root must not contain NUL or line breaks" }))
  return resolveExistingAncestor(clean(dir))
}

/** {@link canonical}, or the path as written when it can't be made canonical. */
export const canonicalOrSelf = (dir: string): Effect.Effect<string> =>
  canonical(dir).pipe(Effect.orElseSucceed(() => dir))

/**
 * Whether dir is the default root, however its path is spelled. What LOCALBASE_ROOT names isn't the
 * default, even when a command would use it.
 */
export const isDefault = (dir: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const def = yield* defaultRoot
    if (def === "") return false
    // A path that can't be made canonical is compared as written, so a guard on the default root
    // doesn't let a spelling it can't resolve through.
    return (yield* canonicalOrSelf(dir)) === (yield* canonicalOrSelf(def))
  })

/**
 * What a message about stopping a gateway adds when the root is the default one, so the reader
 * knows which LocalBase it means.
 */
export const defaultRootNote = (dir: string): Effect.Effect<string> =>
  Effect.map(isDefault(dir), (yes) => (yes ? " This is the default root, the one your installed LocalBase uses." : ""))
