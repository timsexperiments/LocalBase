// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A LocalBase data directory and the paths inside it (internal/root). The layout and marker are the
 * ones the Go and TS builds share, so a root created by either can be served by the other.
 */
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { decode, marshal } from "../lease/record.ts"
import { FileSystemError, fullSync } from "../safefile/safefile.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import { canonical, canonicalOrSelf, hash, home, RootError } from "./canonical.ts"
import { MARKER_NAME, type Options } from "./files.ts"
import type { Owner } from "./lock.ts"
import { unfinishedRestore } from "./restore.ts"
import { checkBeforeReading, closeDirectory, secure, UnsafeRootError } from "./secure.ts"

export {
  canonical,
  clean,
  defaultRoot,
  defaultRootNote,
  evalSymlinks,
  hash,
  isDefault,
  resolve,
  RootError
} from "./canonical.ts"
export { MARKER_NAME, type Options, RESTORE_JOURNAL_NAME } from "./files.ts"
export { restoreRunning, unfinishedRestore } from "./restore.ts"
export {
  OTHER_USER_OWNS,
  OTHERS_CAN_WRITE,
  RUNNING_AS_ROOT,
  runAs,
  shellQuote,
  UnsafeRootError,
  writableByOthers
} from "./secure.ts"

/** A validated, canonical LocalBase data directory. */
export class Root {
  /** The owner record this process wrote when it took the gateway lock. */
  instance: Owner | undefined = undefined

  constructor(readonly dir: string) {}

  get db(): string {
    return join(this.dir, "local-base.db")
  }
  get catalogDir(): string {
    return join(this.dir, "catalog.d")
  }
  get logsDir(): string {
    return join(this.dir, "logs")
  }
  get voicesDir(): string {
    return join(this.dir, "voices")
  }
  get runtimesDir(): string {
    return join(this.dir, "bin", "runtimes")
  }
  modelsDir(kind: string): string {
    return join(this.dir, "models", kind)
  }
}

const MARKER = { version: "int", root: "string", rootHash: "string", identity: "string" } as const

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/** {@link openForUndo} with a test's options. */
export const openForUndoWith = Effect.fn("root.openForUndo")(function* (dir: string, o: Options) {
  const c = yield* canonical(dir)
  yield* checkBeforeReading(c, o)
  let raw: string
  try {
    raw = fs.readFileSync(join(c, MARKER_NAME), "utf8")
  } catch (e) {
    const err = FileSystemError.from(join(c, MARKER_NAME), e)
    if (err.code === "ENOENT") {
      return yield* new RootError({ message: `${c} is not an initialized LocalBase root; run \`local-base init\`` })
    }
    return yield* err
  }
  const m = decode(raw, MARKER, "root.marker", true)
  if (!m.ok) return yield* new RootError({ message: `invalid root marker in ${c}: ${m.problem}` })
  if (m.value.version !== 1 || m.value.root !== c || m.value.rootHash !== hash(c)) {
    return yield* new RootError({
      message: `root marker in ${c} belongs to ${goQuote(m.value.root)}; refusing to use a copied or moved root`
    })
  }
  yield* secure(c, o)
  return new Root(c)
})

/** {@link open} with a test's options. */
export const openWith = Effect.fn("root.open")(function* (dir: string, o: Options) {
  const r = yield* openForUndoWith(dir, o)
  yield* unfinishedRestore(r.dir)
  return r
})

/** Validates an existing root's marker, and that the root can be trusted. */
export const open = (dir: string) => openWith(dir, {})

/** {@link open} for the one command that finishes an interrupted restore. Every other check still applies. */
export const openForUndo = (dir: string) => openForUndoWith(dir, {})

/**
 * The v0.1.0 installer writes licenses/ into the default data directory, so a root holding only
 * that real directory is one nobody has used yet.
 */
const onlyLicenses = (entries: ReadonlyArray<fs.Dirent>): boolean =>
  entries.length === 1 && entries[0]?.name === "licenses" && entries[0].isDirectory()

/** syncfile.Write: a 0600 file, written, synced, closed. */
const syncWrite = (path: string, data: string, o: Options): void => {
  const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600)
  try {
    const bytes = Buffer.from(data)
    for (let off = 0; off < bytes.length;) off += fs.writeSync(fd, bytes, off)
    ;(o.sync ?? fullSync)(fd, path)
  } finally {
    fs.closeSync(fd)
  }
}

/** {@link init} with a test's options. */
export const initWith = Effect.fn("root.init")(function* (dir: string, o: Options) {
  const c = yield* canonical(dir)
  const h = yield* home
  if (c === "/" || (h !== "" && c === (yield* canonicalOrSelf(h)))) {
    return yield* new RootError({ message: `Refusing LocalBase operation for protected directory: ${c}.` })
  }
  const opened = yield* Effect.result(openWith(c, o))
  if (opened._tag === "Success") return opened.success
  if (opened.failure instanceof UnsafeRootError) return yield* opened.failure
  let entries: Array<fs.Dirent> = []
  try {
    entries = fs.readdirSync(c, { withFileTypes: true })
  } catch {
    // missing, made below
  }
  if (entries.length > 0 && !onlyLicenses(entries)) {
    return yield* new RootError({ message: `Refusing to initialize nonempty LocalBase root: ${c}.` })
  }
  yield* sys(c, () => fs.mkdirSync(c, { recursive: true, mode: 0o700 }))
  // The directory may have been there already, and open to others.
  yield* closeDirectory(c, o)
  const marker = marshal({ version: 1, root: c, rootHash: hash(c), identity: randomUUID() })
  const tmp = join(c, `${MARKER_NAME}.tmp`)
  yield* sys(tmp, () => syncWrite(tmp, marker, o)).pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        try {
          fs.unlinkSync(tmp)
        } catch {
          // never made
        }
      })
    )
  )
  yield* sys(tmp, () => fs.renameSync(tmp, join(c, MARKER_NAME)))
  return new Root(c)
})

/**
 * Creates the directory and marker if absent and returns the root. A nonempty directory without a
 * marker, / and the home directory are refused.
 */
export const init = (dir: string) => initWith(dir, {})

/** A random UUID (v4). */
export const newId = (): string => randomUUID()
export {
  clearStale,
  GatewayLockError,
  healthURL,
  inUse,
  lock,
  lockAs,
  lockScoped,
  type Owner,
  type OwnerState,
  ownerState,
  ownerStateOf
} from "./lock.ts"
export { tightenPermissions } from "./permissions.ts"
