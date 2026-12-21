// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Root operations (internal/lease, TS service/ownership.ts): commands that change a root (configure,
 * service start, access and model management) hold a lease, the directory
 * `<coordination>/<rootHash>.operation.lock` with an `owner.json`. A short mutation lock
 * (`<lease>.mutation`, taken by renaming a candidate directory into place) serializes edits of the
 * owner record. The format is the one the Go and TS CLIs share, so every build excludes the others.
 *
 * The file system calls are Node's synchronous ones inside effects, as in safefile: a check and the
 * change it guards happen back to back.
 */
import { homedir } from "node:os"
import { privatePath } from "../windows/access.ts"
import { Config, Data, Duration, Effect } from "effect"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import { FileSystemError, fullSync } from "../safefile/safefile.ts"
import { decode, isoMillis, marshal, parseRFC3339 } from "./record.ts"

/** How long a handed-off lease waits for the gateway to claim it. */
export const HANDOFF_TTL_MS = 10_000

/** How long a lease waits for another operation (Go's operationWaitLimit). */
export const OPERATION_WAIT_LIMIT_MS = 10_000

const OPERATION_OWNER = {
  version: "int",
  operationId: "string",
  operation: "string",
  root: "string",
  rootHash: "string",
  pid: "int",
  startedAt: "string",
  handoffToken: "string",
  handoffExpiresAt: "string"
} as const

interface OperationOwner {
  readonly version: number
  readonly operationId: string
  readonly operation: string
  readonly root: string
  readonly rootHash: string
  readonly pid: number
  readonly startedAt: string
  readonly handoffToken: string
  readonly handoffExpiresAt: string
}

/** The record as Go writes it: field order kept, the handoff fields left out when empty. */
const ownerJSON = (o: OperationOwner) => ({
  version: o.version,
  operationId: o.operationId,
  operation: o.operation,
  root: o.root,
  rootHash: o.rootHash,
  pid: o.pid,
  startedAt: o.startedAt,
  ...(o.handoffToken === "" ? {} : { handoffToken: o.handoffToken }),
  ...(o.handoffExpiresAt === "" ? {} : { handoffExpiresAt: o.handoffExpiresAt })
})

const valid = (o: OperationOwner): boolean =>
  o.version === 1 &&
  o.operationId !== "" &&
  o.operation !== "" &&
  Buffer.byteLength(o.operation) <= 64 &&
  o.root !== "" &&
  o.pid > 0 &&
  o.startedAt !== "" &&
  (o.handoffToken === "") === (o.handoffExpiresAt === "")

const MUTATION_OWNER = { version: "int", token: "string", pid: "int" } as const

/** A lease failure other than {@link OperationBusyError}; the message is Go's. */
export class LeaseError extends Data.TaggedError("LeaseError")<{ readonly message: string }> {}

/**
 * Why a lease was not granted when something else holds the root: waiting longer may work (Go's
 * ErrOperationBusy).
 */
export class OperationBusyError extends Data.TaggedError("OperationBusyError")<{ readonly message: string }> {}

/** The points of this module a test reaches into; `{}` is how it runs. */
export interface Options {
  /** How a written record is synced; safefile's fullSync (Go's (*os.File).Sync) by default. */
  readonly sync?: (fd: number, path: string) => void
  /** How long a lease waits for another operation, in ms; 0 or unset is {@link OPERATION_WAIT_LIMIT_MS}. */
  readonly wait?: number
}

/** The wait a lease uses: {@link OPERATION_WAIT_LIMIT_MS}, or the shorter one a test set. */
export const waitLimit = (o: Options): number => (o.wait !== undefined && o.wait > 0 ? o.wait : OPERATION_WAIT_LIMIT_MS)

/** sha256 of the canonical path: names a root's operation lease, and its service unit. */
export const hash = (dir: string): string => createHash("sha256").update(dir).digest("hex")

const env = (name: string): Effect.Effect<string> => Config.String(name).pipe(Effect.orElseSucceed(() => ""))

/**
 * Where operation leases live: `$XDG_RUNTIME_DIR/local-base`, else a per-user runtime directory.
 */
export const coordinationDir: Effect.Effect<string> = Effect.gen(function* () {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || homedir(), "LocalBase", "runtime")
  const xdg = yield* env("XDG_RUNTIME_DIR")
  if (xdg !== "" && isAbsolute(xdg)) return join(xdg, "local-base")
  const home = yield* env("HOME")
  return process.platform === "darwin"
    ? join(home, "Library", "Application Support", "LocalBase", "runtime")
    : join(home, ".local", "state", "local-base", "runtime")
})

/** The files of one root's lease. `mutationWait` bounds the wait for the mutation lock (tests shorten it). */
export interface OpPaths {
  readonly dir: string
  readonly lock: string
  readonly owner: string
  readonly mutation: string
  mutationWait: number
}

export const operationPaths = (canonicalRoot: string): Effect.Effect<OpPaths> =>
  Effect.map(coordinationDir, (dir) => {
    const lock = join(dir, `${hash(canonicalRoot)}.operation.lock`)
    return { dir, lock, owner: join(lock, "owner.json"), mutation: `${lock}.mutation`, mutationWait: 10_000 }
  })

const errno = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

/**
 * 1 present, 0 absent, -1 unknown (EPERM). The pid is cut to kill(2)'s 32-bit pid_t first, as the
 * kernel cuts the int Go passes; process.kill refuses a pid outside that range instead of asking.
 */
export const presence = (pid: number): 1 | 0 | -1 => {
  try {
    process.kill(pid | 0, 0)
    return 1
  } catch (e) {
    return errno(e) === "ESRCH" ? 0 : -1
  }
}

/** os.Stat(path) fails with ENOENT: other failures (ENOTDIR, EACCES) are not a lease mid-creation. */
const ownerMissing = (path: string): boolean => {
  try {
    fs.statSync(path)
    return false
  } catch (e) {
    return errno(e) === "ENOENT"
  }
}

const readRecord = <F extends Record<string, "string" | "int">>(path: string, fields: F, goType: string) => {
  let raw: string
  try {
    raw = fs.readFileSync(path, "utf8")
  } catch {
    return undefined
  }
  const r = decode(raw, fields, goType)
  return r.ok ? r.value : undefined
}

/** The owner record of a lease, if it can be read (valid or not). */
const readOwner = (path: string): OperationOwner | undefined =>
  readRecord(path, OPERATION_OWNER, "lease.operationOwner")

export const isDir = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

const removeAll = (p: string): void => fs.rmSync(p, { recursive: true, force: true })

const removeQuietly = (p: string): void => {
  try {
    removeAll(p)
  } catch {
    // os.RemoveAll's error, ignored as Go ignores it
  }
}

/** Runs a synchronous call, failing with its errno. */
const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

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

/** Writes v as JSON beside path, synced, then renames it into place. */
export const writeJSONAtomic = (path: string, v: unknown, o: Options = {}): Effect.Effect<void, FileSystemError> =>
  sys(path, () => {
    const tmp = `${path}.${randomUUID()}.tmp`
    try {
      syncWrite(tmp, marshal(v), o)
      fs.renameSync(tmp, path)
    } finally {
      try {
        fs.unlinkSync(tmp)
      } catch {
        // renamed into place, or never made
      }
    }
  })

const ensurePrivateDir = (p: string): Effect.Effect<void, FileSystemError | LeaseError> =>
  Effect.gen(function* () {
    yield* sys(p, () => fs.mkdirSync(p, { recursive: true, mode: 0o700 }))
    const info = yield* sys(p, () => fs.lstatSync(p))
    if (!info.isDirectory()) {
      return yield* new LeaseError({ message: `Service coordination path is not a private directory: ${p}.` })
    }
    if (
      process.platform === "win32" ? !privatePath(p) : process.getuid !== undefined && info.uid !== process.getuid()
    ) {
      return yield* new LeaseError({ message: `Service coordination path is not owned by the current user: ${p}.` })
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) yield* sys(p, () => fs.chmodSync(p, 0o700))
  })

const nowISO = () => isoMillis(Date.now())

/** Runs fn holding the owner-record mutation lock. */
const withMutation = <A, E, R>(
  p: OpPaths,
  fn: Effect.Effect<A, E, R>
): Effect.Effect<A, E | FileSystemError | LeaseError, R> =>
  Effect.gen(function* () {
    const deadline = Date.now() + p.mutationWait
    while (Date.now() < deadline) {
      const token = randomUUID()
      const candidate = `${p.mutation}.${token}.candidate`
      yield* sys(candidate, () => fs.mkdirSync(candidate, 0o700))
      yield* writeJSONAtomic(join(candidate, "owner.json"), { version: 1, token, pid: process.pid }).pipe(
        Effect.tapError(() => Effect.sync(() => removeQuietly(candidate)))
      )
      let renameError: unknown
      try {
        fs.renameSync(candidate, p.mutation)
      } catch (e) {
        renameError = e
      }
      if (renameError === undefined) {
        return yield* fn.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (readRecord(join(p.mutation, "owner.json"), MUTATION_OWNER, "lease.mutationOwner")?.token === token)
                removeQuietly(p.mutation)
            })
          )
        )
      }
      const code = errno(renameError)
      removeQuietly(candidate)
      if (code !== "EEXIST" && code !== "ENOTEMPTY") return yield* FileSystemError.from(p.mutation, renameError)
      const o = readRecord(join(p.mutation, "owner.json"), MUTATION_OWNER, "lease.mutationOwner")
      if (o !== undefined && o.version === 1 && o.pid > 0 && presence(o.pid) === 0) {
        const abandoned = `${p.mutation}.${o.token}.abandoned`
        let moved = false
        try {
          fs.renameSync(p.mutation, abandoned)
          moved = true
        } catch {
          // someone else got there first
        }
        if (
          moved &&
          readRecord(join(abandoned, "owner.json"), MUTATION_OWNER, "lease.mutationOwner")?.token === o.token
        ) {
          removeQuietly(abandoned)
          continue
        }
      }
      yield* Effect.sleep(Duration.millis(10))
    }
    return yield* new LeaseError({ message: `Timed out serializing LocalBase operation ownership for ${p.lock}.` })
  })

/**
 * Removes the lease of operationId when its owner is gone (or its handoff expired). Run it holding
 * the mutation lock.
 */
const removeAbandonedLocked = (p: OpPaths, operationId: string): Effect.Effect<boolean, FileSystemError | LeaseError> =>
  Effect.gen(function* () {
    const o = readOwner(p.owner)
    if (o === undefined || !valid(o) || o.operationId !== operationId) return false
    if (o.handoffExpiresAt !== "") {
      const t = parseRFC3339(o.handoffExpiresAt)
      if (t !== undefined && t > Date.now()) return false
    } else if (presence(o.pid) !== 0) {
      return false
    }
    const abandoned = `${p.lock}.${operationId}.abandoned`
    try {
      fs.renameSync(p.lock, abandoned)
    } catch (e) {
      if (errno(e) === "ENOENT") return false
      return yield* FileSystemError.from(p.lock, e)
    }
    if (readOwner(join(abandoned, "owner.json"))?.operationId !== operationId) {
      return yield* new LeaseError({ message: `Operation ownership changed while reclaiming ${p.lock}.` })
    }
    removeQuietly(abandoned)
    return true
  })

/** A held root operation. */
export class Lease {
  handedOff = false
  /**
   * How a release removes the lease, and how often (ms) it tries again; tests replace them. remove
   * throws when it fails.
   */
  remove: (path: string) => void = removeAll
  retry = 1000

  constructor(
    readonly id: string,
    readonly paths: OpPaths,
    readonly claimed = false
  ) {}

  /** Passes the lease to the gateway a service start launches: the gateway holding serviceToken claims it within 10 s. */
  handoff(serviceToken: string): Effect.Effect<void, FileSystemError | LeaseError> {
    if (this.claimed) {
      return Effect.fail(new LeaseError({ message: "Cannot hand off claimed LocalBase operation ownership." }))
    }
    const lease = this
    const paths = this.paths
    return withMutation(
      paths,
      Effect.gen(function* () {
        const o = readOwner(paths.owner)
        if (o === undefined || !valid(o) || o.operationId !== lease.id || o.handoffToken !== "") {
          return yield* new LeaseError({
            message: `Cannot hand off LocalBase operation ownership for ${basename(paths.lock)}.`
          })
        }
        const handed: OperationOwner = {
          ...o,
          operation: "service-start-handoff",
          handoffToken: serviceToken,
          handoffExpiresAt: isoMillis(Date.now() + HANDOFF_TTL_MS)
        }
        yield* writeJSONAtomic(paths.owner, ownerJSON(handed))
        lease.handedOff = true
      })
    ).pipe(Effect.withSpan("lease.handoff"))
  }

  /**
   * Ends the lease unless it was handed off. It never fails: when the removal can't happen now, it
   * keeps trying in the background, so the root frees itself as soon as it can.
   */
  get release(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.handedOff) return Effect.void
      // Once this lease is known to be ours, a partial removal cannot change that, though it may
      // already have taken the owner record.
      let mine = false
      const releaseNow = (): boolean => {
        if (!mine) {
          if (readOwner(this.paths.owner)?.operationId !== this.id) return true
          mine = true
        }
        try {
          this.remove(this.paths.lock)
          return true
        } catch {
          return false
        }
      }
      const attempt = Effect.suspend(() =>
        releaseNow() ? Effect.void : Effect.fail(new LeaseError({ message: "release failed" }))
      )
      return withMutation(this.paths, attempt).pipe(
        Effect.catch(() => {
          // The mutation lock needs disk space and removing a lease does not. A lease left here
          // would stay with this live process, nothing could reclaim it, and every operation on
          // the root would time out until the process exited.
          if (releaseNow()) return Effect.void
          // Even a removal can fail on a full copy-on-write volume, so it keeps trying.
          const retry: Effect.Effect<void> = Effect.suspend(() =>
            releaseNow() ? Effect.void : Effect.andThen(Effect.sleep(Duration.millis(this.retry)), retry)
          )
          return Effect.asVoid(Effect.forkDetach(Effect.andThen(Effect.sleep(Duration.millis(this.retry)), retry)))
        })
      )
    }).pipe(Effect.withSpan("lease.release"))
  }
}

/**
 * Takes the operation lease of a canonical root, waiting up to 10 s for another operation to
 * finish.
 */
export const acquireOperation = (canonicalRoot: string, operation: string) =>
  acquireOperationWith(canonicalRoot, operation, {})

/** {@link acquireOperation} with a test's options. */
export const acquireOperationWith = Effect.fn("lease.acquireOperation")(function* (
  canonicalRoot: string,
  operation: string,
  opts: Options
) {
  const p = yield* operationPaths(canonicalRoot)
  yield* ensurePrivateDir(p.dir)
  const deadline = Date.now() + waitLimit(opts)
  let invalidSince = 0
  while (Date.now() < deadline) {
    let mkdirError: unknown
    try {
      fs.mkdirSync(p.lock, 0o700)
    } catch (e) {
      mkdirError = e
    }
    if (mkdirError === undefined) {
      const owner: OperationOwner = {
        version: 1,
        operationId: randomUUID(),
        operation,
        root: canonicalRoot,
        rootHash: hash(canonicalRoot),
        pid: process.pid,
        startedAt: nowISO(),
        handoffToken: "",
        handoffExpiresAt: ""
      }
      yield* writeJSONAtomic(p.owner, ownerJSON(owner), opts).pipe(
        Effect.tapError(() => Effect.sync(() => removeQuietly(p.lock)))
      )
      return new Lease(owner.operationId, p)
    }
    if (errno(mkdirError) !== "EEXIST") return yield* FileSystemError.from(p.lock, mkdirError)
    const reclaimed = yield* withMutation(
      p,
      Effect.suspend(() => {
        const o = readOwner(p.owner)
        if (o !== undefined && valid(o) && o.root === canonicalRoot && o.rootHash === hash(canonicalRoot)) {
          return removeAbandonedLocked(p, o.operationId)
        }
        return Effect.succeed(false)
      })
    )
    if (reclaimed) continue
    const o = readOwner(p.owner)
    if (o === undefined || !valid(o)) {
      if (ownerMissing(p.owner)) {
        invalidSince = 0
        yield* Effect.sleep(Duration.millis(25))
        continue
      }
      if (invalidSince === 0) invalidSince = Date.now()
      if (Date.now() - invalidSince >= 250) {
        return yield* new LeaseError({
          message: `Cannot coordinate LocalBase operations for ${canonicalRoot}: operation metadata is invalid.`
        })
      }
      yield* Effect.sleep(Duration.millis(25))
      continue
    }
    invalidSince = 0
    yield* Effect.sleep(Duration.millis(50))
  }
  return yield* new OperationBusyError({
    message: `Timed out waiting to ${operation} LocalBase root ${canonicalRoot}; another LocalBase operation is still active or its owner cannot be verified.`
  })
})

/** The operation lease of a canonical root, released when the scope closes. */
export const operationScoped = (canonicalRoot: string, operation: string) =>
  Effect.acquireRelease(acquireOperation(canonicalRoot, operation), (l) => l.release)

/** Runs effect holding the root's operation lease. */
export const withOperation = <A, E, R>(canonicalRoot: string, operation: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    acquireOperation(canonicalRoot, operation),
    () => effect,
    (l) => l.release
  )

type ClaimState = "claimed" | "missing" | "waiting"

const claimHandoff = (p: OpPaths, canonicalRoot: string, serviceToken: string) =>
  Effect.gen(function* () {
    if (!isDir(p.lock)) return { state: "missing" as ClaimState, lease: undefined }
    return yield* withMutation(
      p,
      Effect.gen(function* () {
        const waiting = { state: "waiting" as ClaimState, lease: undefined }
        if (!isDir(p.lock)) return { state: "missing" as ClaimState, lease: undefined }
        const o = readOwner(p.owner)
        if (
          o === undefined ||
          !valid(o) ||
          o.root !== canonicalRoot ||
          o.rootHash !== hash(canonicalRoot) ||
          o.handoffToken === ""
        ) {
          return waiting
        }
        const t = parseRFC3339(o.handoffExpiresAt)
        if (t === undefined || t <= Date.now()) {
          yield* removeAbandonedLocked(p, o.operationId)
          return { state: "missing" as ClaimState, lease: undefined }
        }
        if (o.handoffToken !== serviceToken) return waiting
        const claimed: OperationOwner = {
          version: 1,
          operationId: randomUUID(),
          operation: "serve-initialize",
          root: canonicalRoot,
          rootHash: hash(canonicalRoot),
          pid: process.pid,
          startedAt: nowISO(),
          handoffToken: "",
          handoffExpiresAt: ""
        }
        yield* writeJSONAtomic(p.owner, ownerJSON(claimed))
        return { state: "claimed" as ClaimState, lease: new Lease(claimed.operationId, p, true) }
      })
    )
  })

/**
 * The lease a starting gateway holds until it owns the gateway lock. A service-launched gateway
 * (serviceToken set) claims the lease its service start handed off.
 */
export const serveInitialization = Effect.fn("lease.serveInitialization")(function* (
  canonicalRoot: string,
  serviceToken: string
) {
  if (serviceToken === "") return yield* acquireOperation(canonicalRoot, "serve-initialize")
  const p = yield* operationPaths(canonicalRoot)
  const deadline = Date.now() + HANDOFF_TTL_MS
  while (Date.now() < deadline) {
    const { state, lease } = yield* claimHandoff(p, canonicalRoot, serviceToken)
    if (state === "claimed" && lease !== undefined) return lease
    if (state === "missing") return yield* acquireOperation(canonicalRoot, "serve-initialize")
    yield* Effect.sleep(Duration.millis(25))
  }
  return yield* new LeaseError({
    message: `Timed out waiting for LocalBase service start handoff for ${canonicalRoot}.`
  })
})

/** Who holds a root's operation lease. pid 0 is someone unknown: a lease whose record can't be read. */
export interface Holder {
  readonly pid: number
  readonly operation: string
  readonly held: boolean
}

/**
 * Whether a root's operation lease is held, and by which process for which operation. A lease
 * directory whose record can't be read is held by someone unknown (pid 0); a valid record is held
 * while its process is present.
 */
export const held = (canonicalRoot: string): Effect.Effect<Holder> =>
  Effect.map(operationPaths(canonicalRoot), (p): Holder => {
    if (!fs.existsSync(p.lock)) return { pid: 0, operation: "", held: false }
    const o = readOwner(p.owner)
    if (o === undefined || !valid(o)) return { pid: 0, operation: "", held: true }
    if (presence(o.pid) === 0) return { pid: 0, operation: "", held: false }
    return { pid: o.pid, operation: o.operation, held: true }
  })

/** Whether a live process holds a root's operation lease for this operation. What can't be read isn't running. */
export const running = (canonicalRoot: string, operation: string): Effect.Effect<boolean> =>
  Effect.map(operationPaths(canonicalRoot), (p) => {
    const o = readOwner(p.owner)
    return o !== undefined && valid(o) && o.operation === operation && presence(o.pid) !== 0
  })

/** Exposed for tests: the owner record at a lease's path, if it can be read. */
export const readOperationOwner = readOwner
/** Exposed for tests: whether a record is one the lease accepts. */
export const validOwner = valid
