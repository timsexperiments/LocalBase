// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Root operations: commands that change a root (configure, service start, access and model management) hold a lease,
 * the lock `<coordination>/<rootHash>.operation.db` (lock.ts). `<rootHash>.operation.json` beside it says who took it
 * last and for what. It is for messages: only the lock decides who holds a root.
 */
import { homedir } from "node:os"
import { linuxRuntimeDir, platformVariable } from "../conf/environment.ts"
import { privatePath } from "../windows/access.ts"
import { Data, Duration, Effect, Result, Schema } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { isAbsolute, join } from "node:path"
import { FileSystemError, writePrivateAtomicWith } from "../safefile/safefile.ts"
import { marshal } from "../shared/json.ts"
import { clearOlder, holds, isLocked, olderOwner, presence, tryLock, unlock } from "./lock.ts"
import { integer, recordDecoder, text } from "./record.ts"

export { presence }

/** How long other operations let the gateway that a service start launched go first. */
export const HANDOFF_TTL_MS = 10_000

/** How long a lease waits for another operation. */
export const OPERATION_WAIT_LIMIT_MS = 10_000

/** How often it looks. */
const LOOK_MS = 25

const decodeHolder = recordDecoder(
  Schema.Struct({ pid: integer, operation: text, startedAt: text, nextToken: text, nextUntil: integer })
)

/** Who took a lease last. nextToken is the gateway that goes before others until nextUntil. */
type Recorded = Result.Result.Success<ReturnType<typeof decodeHolder>>

/** A lease failure other than {@link OperationBusyError}. */
export class LeaseError extends Data.TaggedError("LeaseError")<{ readonly message: string }> {}

/** Why a lease was not granted when something else holds the root: waiting longer may work. */
export class OperationBusyError extends Data.TaggedError("OperationBusyError")<{ readonly message: string }> {}

export interface Options {
  /** How long a lease waits for another operation, in ms; 0 or unset is {@link OPERATION_WAIT_LIMIT_MS}. */
  readonly wait?: number
}

/** The wait a lease uses: {@link OPERATION_WAIT_LIMIT_MS}, or the one it was given. */
export const waitLimit = (o: Options): number => (o.wait !== undefined && o.wait > 0 ? o.wait : OPERATION_WAIT_LIMIT_MS)

/** sha256 of the canonical path: names a root's operation lease, and its service unit. */
export const hash = (dir: string): string => createHash("sha256").update(dir).digest("hex")

/**
 * Where operation leases live: the session's runtime directory, else a per-user one. Every process of an
 * account has to agree on it, or a command and the service's gateway don't see each other's leases.
 */
export const coordinationDir: Effect.Effect<string> = Effect.gen(function* () {
  if (process.platform === "win32")
    return join((yield* platformVariable("LOCALAPPDATA")) || homedir(), "LocalBase", "runtime")
  const session = process.platform === "linux" ? yield* linuxRuntimeDir : yield* platformVariable("XDG_RUNTIME_DIR")
  if (isAbsolute(session)) return join(session, "local-base")
  const home = yield* platformVariable("HOME")
  return process.platform === "darwin"
    ? join(home, "Library", "Application Support", "LocalBase", "runtime")
    : join(home, ".local", "state", "local-base", "runtime")
})

/** The files of one root's lease. */
export interface OpPaths {
  readonly dir: string
  readonly lock: string
  readonly record: string
  /** Where versions before this one kept theirs. */
  readonly older: string
}

export const operationPaths = (canonicalRoot: string): Effect.Effect<OpPaths> =>
  Effect.map(coordinationDir, (dir) => {
    const base = join(dir, `${hash(canonicalRoot)}.operation`)
    return { dir, lock: `${base}.db`, record: `${base}.json`, older: `${base}.lock` }
  })

const readRecord = (p: OpPaths): Recorded | undefined => {
  try {
    return Result.getOrUndefined(decodeHolder(fs.readFileSync(p.record, "utf8")))
  } catch {
    return undefined
  }
}

/** Says who holds a lease. It isn't synced, and a full disk doesn't stop the operation: nothing depends on it. */
const writeRecord = (p: OpPaths, operation: string, nextToken = "", nextUntil = 0): Effect.Effect<void> => {
  const record: Recorded = { pid: process.pid, operation, startedAt: new Date().toISOString(), nextToken, nextUntil }
  return Effect.ignore(writePrivateAtomicWith(p.record, marshal(record), { sync: () => {} }))
}

/** Runs a synchronous call, failing with its errno. */
const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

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

/** A held root operation. */
export class Lease {
  private held = true

  constructor(readonly paths: OpPaths) {}

  /** Ends the lease, and lets the gateway that a service start launched, which has serviceToken, go before others. */
  handoff(serviceToken: string): Effect.Effect<void> {
    return Effect.suspend(() =>
      this.held
        ? Effect.andThen(
            writeRecord(this.paths, "service-start-handoff", serviceToken, Date.now() + HANDOFF_TTL_MS),
            this.release
          )
        : Effect.void
    )
  }

  /** Ends the lease. Once is enough, and a second time does nothing. */
  get release(): Effect.Effect<void> {
    return Effect.sync(() => {
      if (this.held) unlock(this.paths.lock)
      this.held = false
    })
  }
}

/** Whether an unfinished service start keeps everyone but its gateway waiting. */
const isPromised = (p: OpPaths, token: string): boolean => {
  const next = readRecord(p)
  if (next === undefined || next.nextToken === "" || next.nextToken === token) return false
  const left = next.nextUntil - Date.now()
  return left > 0 && left <= HANDOFF_TTL_MS
}

/** Why a lease was not granted, after its wait. */
const busy = (p: OpPaths, canonicalRoot: string, operation: string): OperationBusyError => {
  const start = `Timed out waiting to ${operation} LocalBase root ${canonicalRoot}; `
  const older = olderOwner(p.older)
  if (older !== undefined) {
    return new OperationBusyError({
      message:
        start +
        (older > 0
          ? `an older version of LocalBase (process ${older}) is working on it. Let it finish or stop it, then try again. If that process is another program, delete the folder ${p.older}.`
          : `an older version of LocalBase was working on it. If none runs any more, delete the folder ${p.older}, then try again.`)
    })
  }
  const by = readRecord(p)
  const who = by === undefined || by.operation === "" ? "" : ` (${by.operation}, process ${by.pid})`
  return new OperationBusyError({ message: `${start}another LocalBase operation${who} is still active.` })
}

/**
 * Takes the operation lease of a canonical root, waiting up to 10 s for another operation to
 * finish.
 */
export const acquireOperation = (canonicalRoot: string, operation: string) =>
  acquireOperationWith(canonicalRoot, operation, {})

/** {@link acquireOperation} with another wait, or with the token of the gateway that a service start launched. */
export const acquireOperationWith = Effect.fnUntraced(function* (
  canonicalRoot: string,
  operation: string,
  opts: Options,
  token = ""
) {
  const p = yield* operationPaths(canonicalRoot)
  yield* ensurePrivateDir(p.dir)
  // Someone waiting can still stop, but a lock that was taken is always given to the caller.
  return yield* Effect.uninterruptibleMask((restore) => waitFor(p, canonicalRoot, operation, opts, token, restore))
})

const waitFor = Effect.fnUntraced(function* (
  p: OpPaths,
  canonicalRoot: string,
  operation: string,
  opts: Options,
  token: string,
  restore: <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
) {
  const deadline = Date.now() + waitLimit(opts)
  for (;;) {
    // Asked before the look, so that one follows even a pause of this process that lasts past the deadline.
    const last = Date.now() >= deadline
    const got = yield* Effect.try({
      try: () => {
        if (!tryLock(p.lock)) return false
        // Asked while holding the lock, so that no other new version decides the same at once.
        if (!isPromised(p, token) && olderOwner(p.older) === undefined) return true
        unlock(p.lock)
        return false
      },
      catch: (e) => new LeaseError({ message: e instanceof Error ? e.message : String(e) })
    })
    if (got) {
      clearOlder(p.older)
      yield* writeRecord(p, operation)
      return new Lease(p)
    }
    if (last) return yield* busy(p, canonicalRoot, operation)
    yield* restore(Effect.sleep(Duration.millis(LOOK_MS)))
  }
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

/** How long a gateway that a service start launched waits for that start to finish, which takes a while when busy. */
const START_WAIT_MS = 30_000

/** The lease a starting gateway holds until it owns the gateway lock. serviceToken is "" for `serve`. */
export const serveInitialization = (canonicalRoot: string, serviceToken: string) =>
  acquireOperationWith(
    canonicalRoot,
    "serve-initialize",
    serviceToken === "" ? {} : { wait: START_WAIT_MS },
    serviceToken
  )

/** Who holds a root's operation lease. pid 0 is someone unknown. */
export interface Holder {
  readonly pid: number
  readonly operation: string
  readonly held: boolean
}

/** Whether a root's operation lease is held, and by which process for which operation. */
export const held = (canonicalRoot: string): Effect.Effect<Holder> =>
  Effect.map(operationPaths(canonicalRoot), (p): Holder => {
    if (isLocked(p.lock)) {
      const { pid = 0, operation = "" } = readRecord(p) ?? {}
      return { pid: holds(p.lock) ? process.pid : pid === process.pid ? 0 : pid, operation, held: true }
    }
    const older = olderOwner(p.older)
    return { pid: older ?? 0, operation: "", held: older !== undefined }
  })

/** Whether a process holds a root's operation lease for this operation. */
export const running = (canonicalRoot: string, operation: string): Effect.Effect<boolean> =>
  Effect.map(held(canonicalRoot), (h) => h.held && h.operation === operation)
