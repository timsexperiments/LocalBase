// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The files that hold the keys to stored secrets. By default each key is a private file of its own, named by
 * its id, in a folder of this user's outside every root, so a copy of a root doesn't hold its key.
 * LOCALBASE_SECRETS_KEY_FILE names one file instead, for a container. No key is ever replaced or removed.
 */
import { Data, Effect } from "effect"
import * as fs from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { environment, platformVariable, readVariable } from "../conf/environment.ts"
import { errorText } from "../shared/errors.ts"
import { fullSync, removeAbandonedWrites } from "../safefile/safefile.ts"
import { privatePath } from "../windows/access.ts"
import { importKey, type Key, KEY_BYTES } from "./envelope.ts"

/** Why secrets can't be encrypted or opened, and what to do. It never holds a key or a secret. */
export class SecretKeyError extends Data.TaggedError("SecretKeyError")<{
  readonly message: string
  /**
   * Set only when putting something right can't bring the secret back from what is here: its key is gone, another is in
   * the key's place, or the stored value is damaged. Without it, the key may be all right and only out of reach.
   */
  readonly lost?: "missing" | "wrong" | "damaged"
}> {}

const problem = (message: string, lost?: "wrong") => new SecretKeyError({ message, ...(lost && { lost }) })

/** Where this process looks for keys. */
export interface Place {
  /** The one file that LOCALBASE_SECRETS_KEY_FILE names, or "". */
  readonly mounted: string
  readonly folder: string
}

export const keyPlace = Effect.gen(function* () {
  const mounted = yield* readVariable(environment.secretsKeyFile).pipe(Effect.mapError((e) => problem(e.message)))
  const home = (yield* platformVariable("HOME")) || homedir()
  const folder =
    process.platform === "win32"
      ? join((yield* platformVariable("LOCALAPPDATA")) || join(homedir(), "AppData", "Local"), "LocalBase", "keys")
      : process.platform === "darwin"
        ? join(home, "Library", "Application Support", "LocalBase", "keys")
        : join(home, ".local", "state", "local-base", "keys")
  return { mounted: mounted === "" ? "" : resolve(mounted), folder } satisfies Place
})

export const keyPath = (place: Place, id: string): string => place.mounted || join(place.folder, `${id}.key`)

const codeOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : ""

/** A path with the links in the part of it that exists followed. */
const real = (path: string): string => {
  try {
    return fs.realpathSync.native(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(real(parent), path.slice(parent.length))
  }
}

const inside = (path: string, dir: string): boolean => {
  const rel = relative(real(dir), real(path))
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
}

/** The file system a path is on, or will be. */
const deviceOf = (path: string): number => {
  try {
    return fs.statSync(path).dev
  } catch {
    const parent = dirname(path)
    return parent === path ? -1 : deviceOf(parent)
  }
}

const OVERLAY = 0x794c7630

const inContainer = (): boolean => {
  if (process.platform !== "linux") return false
  if (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) return true
  try {
    return fs.statfsSync("/").type === OVERLAY
  } catch {
    return false
  }
}

/** Whether a container keeps the data and would lose the key: the folder is in its own layer, the root isn't. */
export const losesKey = (container: boolean, folder: number, root: number, layer: number): boolean =>
  container && folder === layer && root !== layer

/** Why a key can't be kept here, or undefined. */
export const unsuitable = (place: Place, rootDir: string): SecretKeyError | undefined => {
  const name = environment.secretsKeyFile.name
  const at = place.mounted || place.folder
  if (inside(at, rootDir)) {
    return problem(
      `The key to stored secrets would be inside the data directory, at ${at}, so a copy of one would hold the other. Set ${name} to a file somewhere else.`
    )
  }
  if (place.mounted !== "") return undefined
  if (losesKey(inContainer(), deviceOf(place.folder), deviceOf(rootDir), deviceOf("/"))) {
    return problem(
      `This container would lose the key to stored secrets when it is replaced. Mount a folder for it, apart from the data, and set ${name} to a file in it: LocalBase makes the file.`
    )
  }
  const folder = existing(dirname(place.mounted || join(place.folder, "key")))
  try {
    if (!fs.statSync(folder).isDirectory()) return cantMake(at, "ENOTDIR")
    if (process.platform !== "win32") fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK)
  } catch (e) {
    return cantMake(at, codeOf(e))
  }
  return undefined
}

/** The part of a path that is there. */
const existing = (path: string): string => {
  const parent = dirname(path)
  return parent === path || fs.existsSync(path) ? path : existing(parent)
}

const cantMake = (path: string, why: string) =>
  problem(
    `A key to encrypt secrets with can't be made at ${path} (${why}). Make that folder writable, or set ${environment.secretsKeyFile.name} to a file that can be.`
  )

const decode = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  const s = text.trim()
  const raw = /^[0-9a-fA-F]{64}$/.test(s)
    ? Buffer.from(s, "hex")
    : /^[A-Za-z0-9+/]{43}=$/.test(s)
      ? Buffer.from(s, "base64")
      : undefined
  return raw?.length === KEY_BYTES ? new Uint8Array(raw) : undefined
}

/** Why a key file can't be trusted, or undefined. A mounted one is often another user's, and readable by all. */
const untrusted = (path: string, info: fs.Stats, mounted: boolean): SecretKeyError | undefined => {
  if (!info.isFile()) return problem(`${path} should hold the key to stored secrets, and it isn't a file.`)
  if (process.platform === "win32") {
    return privatePath(fs.realpathSync(path))
      ? undefined
      : problem(
          `Other users can reach ${path}, the key to stored secrets, so it isn't used. In its Properties, under Security, leave only yourself, SYSTEM and Administrators.`
        )
  }
  if (mounted) {
    return (info.mode & 0o002) === 0
      ? undefined
      : problem(
          `Any user can change ${path}, the key to stored secrets, so it isn't used. Run: chmod o-w ${quote(path)}`
        )
  }
  if (info.uid !== process.getuid?.()) {
    return problem(`Another user owns ${path}, the key to stored secrets, so it isn't used.`)
  }
  return (info.mode & 0o077) === 0
    ? undefined
    : problem(
        `Other users can reach ${path}, the key to stored secrets, so it isn't used. Run: chmod 600 ${quote(path)}`
      )
}

const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

/** The link on the way to a path that leads nowhere, such as to a disk that isn't mounted, or undefined. */
export const brokenLink = (path: string): string | undefined => {
  try {
    if (!fs.lstatSync(path).isSymbolicLink()) return undefined
  } catch (e) {
    const parent = dirname(path)
    return parent === path || codeOf(e) !== "ENOENT" ? undefined : brokenLink(parent)
  }
  return fs.existsSync(path) ? undefined : path
}

/** How long a reader waits for a process that is still writing a key, on a disk without hard links. */
const UNFINISHED_MS = 2000

/** The key in a file, or undefined if there is none. */
const readFile = (path: string, mounted: boolean): Effect.Effect<Key | undefined, SecretKeyError> =>
  Effect.gen(function* () {
    const deadline = Date.now() + UNFINISHED_MS
    for (;;) {
      const read = yield* Effect.try({
        try: () => {
          // A mounted secret is a link in Kubernetes. Anywhere else a link was planted.
          const nofollow = mounted ? 0 : fs.constants.O_NOFOLLOW
          let fd: number
          try {
            fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | nofollow)
          } catch (e) {
            if (codeOf(e) !== "ENOENT") throw e
            const link = brokenLink(path)
            if (link === undefined) return undefined
            throw problem(
              `The key to stored secrets should be at ${path}, but ${link} is a link to something that isn't there now. Put that back, such as a disk that isn't mounted. If it is gone for good, remove the link.`
            )
          }
          try {
            const info = fs.fstatSync(fd)
            const bad = untrusted(path, info, mounted)
            if (bad !== undefined) throw bad
            return { text: fs.readFileSync(fd, "utf8"), new: Date.now() - info.mtimeMs < UNFINISHED_MS }
          } finally {
            fs.closeSync(fd)
          }
        },
        catch: (e) =>
          e instanceof SecretKeyError
            ? e
            : problem(`The key to stored secrets can't be read from ${path} (${codeOf(e) || "unknown error"}).`)
      })
      if (read === undefined) return undefined
      const raw = decode(read.text)
      if (raw !== undefined) return yield* Effect.promise(() => importKey(raw))
      if (read.new && read.text.length < 44 && Date.now() < deadline) yield* Effect.sleep(50)
      else
        return yield* problem(
          `${path} doesn't hold a key to stored secrets. It should be 32 random bytes in base64.`,
          "wrong"
        )
    }
  })

const syncFolder = (folder: string): void => {
  if (process.platform === "win32") return // a folder can't be opened there, and NTFS journals its names
  const fd = fs.openSync(folder, fs.constants.O_RDONLY)
  try {
    fullSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** Makes the folder of keys, private, and its new parents last through a power cut. */
const makeFolder = (folder: string): void => {
  const first = fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  if (process.platform !== "win32") fs.chmodSync(folder, 0o700)
  if (first === undefined) return
  for (let dir = dirname(folder); dir.length >= dirname(first).length; dir = dirname(dir)) {
    syncFolder(dir)
    if (dir === dirname(dir)) return
  }
}

/** Writes a new private file, whole and on the disk before its name is there. False if the name is taken. */
export const publishOnce = (path: string, data: string): boolean => {
  const write = (at: string) => {
    const fd = fs.openSync(at, "wx", 0o600)
    try {
      fs.writeFileSync(fd, data)
      fullSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  }
  const taken = (f: () => void): boolean => {
    try {
      f()
      return false
    } catch (e) {
      if (codeOf(e) === "EEXIST") return true
      throw e
    }
  }
  const temporary = `${path}.${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex")}.tmp`
  write(temporary)
  try {
    let lost: boolean
    try {
      lost = taken(() => fs.linkSync(temporary, path))
    } catch {
      lost = taken(() => write(path)) // no hard links here
    }
    if (!lost) syncFolder(dirname(path))
    return !lost
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

/** The key with an id. Without an id: the mounted one, if there is one. */
export const readKey = Effect.fnUntraced(function* (place: Place, id: string | undefined) {
  if (id === undefined && place.mounted === "") return undefined
  const path = keyPath(place, id ?? "")
  const key = yield* readFile(path, place.mounted !== "")
  if (key === undefined || id === undefined || key.id === id) return key
  return yield* problem(
    place.mounted !== ""
      ? `${path} is not the key that this root's secrets were encrypted with. Put the right key there.`
      : `The key to stored secrets at ${path} was changed. Put the right one back.`,
    "wrong"
  )
})

/** Makes a key and returns it once it is on the disk. Of two processes making a mounted one, both get the first's. */
export const createKey = Effect.fnUntraced(function* (place: Place, rootDir: string) {
  const bad = unsuitable(place, rootDir)
  if (bad !== undefined) return yield* bad
  const raw = crypto.getRandomValues(new Uint8Array(KEY_BYTES))
  const made = yield* Effect.promise(() => importKey(raw))
  const path = keyPath(place, made.id)
  const text = Buffer.from(raw).toString("base64") + "\n"
  yield* Effect.try({
    try: () => {
      if (place.mounted === "") makeFolder(place.folder)
      publishOnce(path, text)
      removeAbandonedWrites(path)
    },
    catch: (e) => cantMake(path, codeOf(e) || errorText(e))
  })
  // A file that isn't trusted where it was made is no use to anyone, and each open would leave another.
  const key = yield* readFile(path, place.mounted !== "").pipe(
    Effect.tapError(() => Effect.sync(() => remove(path, text)))
  )
  return key ?? (yield* problem(`The key to stored secrets at ${path} went as soon as it was made.`))
})

/** Removes a key file, if it is the one with this text. */
const remove = (path: string, text: string): void => {
  try {
    if (fs.readFileSync(path, "utf8") === text) fs.rmSync(path)
  } catch {
    // left where it is
  }
}

/** Removes a key that this process made and nothing was encrypted with. */
export const discardKey = (place: Place, key: Key): void => {
  if (place.mounted === "") fs.rmSync(keyPath(place, key.id), { force: true })
}
