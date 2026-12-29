// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The gateway lock, `runtime/gateway.db` (lease/lock.ts): it keeps one gateway per root. `runtime/gateway.json` beside
 * it lets any command report who that is. Only the lock says whether a gateway runs.
 */
import { Data, Effect, Result, Schema } from "effect"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import * as lease from "../lease/lease.ts"
import { clearOlder, holds, isLocked, olderOwner, tryLock, unlock } from "../lease/lock.ts"
import { integer, recordDecoder, text } from "../lease/record.ts"
import { processCommand } from "../runtime/survivors.ts"
import { marshal } from "../shared/json.ts"
import { FileSystemError, writePrivateAtomicWith } from "../safefile/safefile.ts"
import { canonicalOrSelf, hash } from "./canonical.ts"
import type { Root } from "./root.ts"

export class GatewayLockError extends Data.TaggedError("GatewayLockError")<{ readonly message: string }> {}

/** The recorded gateway owner of a root. serviceId and serviceToken are "" for a foreground gateway. */
export interface Owner {
  readonly version: number
  readonly instanceId: string
  readonly root: string
  readonly rootHash: string
  readonly pid: number
  readonly startedAt: string
  readonly host: string
  readonly port: number
  readonly instanceToken: string
  readonly serviceId: string
  readonly serviceToken: string
  /** 1 if the gateway can read encrypted secrets. A version from before leaves it out. */
  readonly secrets: number
}

const decodeOwner = recordDecoder(
  Schema.Struct({
    version: integer,
    instanceId: text,
    root: text,
    rootHash: text,
    pid: integer,
    startedAt: text,
    host: text,
    port: integer,
    instanceToken: text,
    serviceId: text,
    serviceToken: text,
    secrets: integer
  })
)

/** The record as written: field order kept, the service fields left out when empty. */
const ownerJSON = (o: Owner) => ({
  version: o.version,
  instanceId: o.instanceId,
  root: o.root,
  rootHash: o.rootHash,
  pid: o.pid,
  startedAt: o.startedAt,
  host: o.host,
  port: o.port,
  instanceToken: o.instanceToken,
  secrets: o.secrets,
  ...(o.serviceId === "" ? {} : { serviceId: o.serviceId }),
  ...(o.serviceToken === "" ? {} : { serviceToken: o.serviceToken })
})

/** The files of a root's gateway lock. */
export const gatewayPaths = (rootDir: string) => {
  const runtime = join(rootDir, "runtime")
  return {
    runtime,
    lock: join(runtime, "gateway.db"),
    record: join(runtime, "gateway.json"),
    /** Where versions before this one kept theirs. */
    older: join(runtime, "gateway.lock")
  }
}

/** Whether a process can be a gateway: the command line of one always says `serve`. */
const isGateway = (pid: number) => /(^|\s)serve(\s|$)/.test(processCommand(pid) ?? "serve")

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/** How long a taken lock is asked for again: a command that only looks at it can be in the way for an instant. */
const TRY_MS = 250

/**
 * {@link lock} for a managed service, recording its id and token (both or neither) so `status` can
 * tell the service from a foreground gateway. Succeeds with the release.
 */
export const lockAs = Effect.fnUntraced(function* (
  r: Root,
  host: string,
  port: number,
  serviceId: string,
  serviceToken: string
) {
  if ((serviceId === "") !== (serviceToken === "")) {
    serviceId = ""
    serviceToken = ""
  }
  const paths = gatewayPaths(r.dir)
  yield* sys(paths.runtime, () => fs.mkdirSync(paths.runtime, { recursive: true, mode: 0o700 }))
  const owner: Owner = {
    version: 2,
    instanceId: randomUUID(),
    root: r.dir,
    rootHash: hash(r.dir),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    host,
    port,
    instanceToken: randomUUID(),
    serviceId,
    serviceToken,
    secrets: 1
  }
  const refuse = (message: string) => new GatewayLockError({ message })
  const take = Effect.try({
    try: () => tryLock(paths.lock),
    catch: (e) => refuse(e instanceof Error ? e.message : String(e))
  })
  const deadline = Date.now() + TRY_MS
  for (;;) {
    const last = Date.now() > deadline
    if (yield* take) break
    if (last || holds(paths.lock)) {
      const { owner: by } = ownerState(r)
      return yield* refuse(`another LocalBase gateway${by === undefined ? "" : ` (pid ${by.pid})`} is serving ${r.dir}`)
    }
    yield* Effect.sleep(10)
  }
  const release = Effect.sync(() => {
    if (r.instance !== owner) return
    r.instance = undefined
    try {
      fs.rmSync(paths.record, { force: true })
    } catch {
      // without the lock it says nothing
    }
    unlock(paths.lock)
  })
  const older = olderOwner(paths.older, isGateway)
  if (older !== undefined) {
    unlock(paths.lock)
    return yield* refuse(
      older > 0
        ? `a gateway of an older LocalBase version (pid ${older}) is serving ${r.dir}. Stop it first: where it runs, or with local-base stop if it is the service. If that process is something else, as in a container whose gateway was killed, delete the folder ${paths.older}, then try again`
        : `a gateway of an older LocalBase version was serving ${r.dir}. If none runs any more, delete the folder ${paths.older}, then try again`
    )
  }
  clearOlder(paths.older, isGateway)
  r.instance = owner
  yield* writePrivateAtomicWith(paths.record, marshal(ownerJSON(owner)), { sync: () => {} }).pipe(
    Effect.tapError(() => release)
  )
  return release
}, Effect.uninterruptible)

/**
 * Takes the gateway lock for the life of the process. Succeeds with the release.
 */
export const lock = (r: Root, host: string, port: number) => lockAs(r, host, port, "", "")

/** {@link lockAs}, released when the scope closes. */
export const lockScoped = (r: Root, host: string, port: number, serviceId = "", serviceToken = "") =>
  Effect.acquireRelease(lockAs(r, host, port, serviceId, serviceToken), (release) => release)

export type OwnerStateName = "missing" | "unknown" | "invalid" | "stale" | "active"

export interface OwnerState {
  readonly state: OwnerStateName
  readonly owner: Owner | undefined
  readonly detail: string
}

/**
 * What a root says about its gateway: missing, active, stale (its process ended without a release), unknown (it holds
 * the lock, and hasn't said yet who it is) or invalid (an older version's gateway, whose record can't be read).
 */
export const ownerState = (r: Root): OwnerState => ownerStateOf(r.dir)

const readOwner = (path: string, rootDir: string): Owner | undefined => {
  try {
    const o = Result.getOrUndefined(decodeOwner(fs.readFileSync(path, "utf8")))
    return o !== undefined && o.version === 2 && o.pid > 0 && o.root === rootDir ? o : undefined
  } catch {
    return undefined
  }
}

/** {@link ownerState} of the root at a canonical path. */
export const ownerStateOf = (rootDir: string): OwnerState => {
  const paths = gatewayPaths(rootDir)
  const locked = isLocked(paths.lock)
  const older = locked ? undefined : olderOwner(paths.older, isGateway)
  if (older === 0) return { state: "unknown", owner: undefined, detail: olderDetail(paths.older) }
  const owner = readOwner(older === undefined ? paths.record : join(paths.older, "owner.json"), rootDir)
  if (owner === undefined) {
    if (locked) return { state: "unknown", owner, detail: "gateway ownership is being initialized" }
    return older === undefined
      ? { state: "missing", owner, detail: "" }
      : { state: "invalid", owner, detail: "gateway owner record is invalid" }
  }
  return { state: locked || older !== undefined ? "active" : "stale", owner, detail: "" }
}

const olderDetail = (dir: string): string =>
  `a gateway of an older LocalBase version was here. If none runs any more, delete the folder ${dir}`

/**
 * The process id of a gateway from before secrets were encrypted that runs on the root at a canonical path.
 */
export const olderGateway = (rootDir: string): number | undefined => {
  const { state, owner } = ownerStateOf(rootDir)
  return state === "active" && owner?.secrets === 0 ? owner.pid : undefined
}

/** Removes the record of a gateway that ended without a release. */
export const clearStale = (r: Root): Effect.Effect<void> =>
  Effect.ignore(
    Effect.try(() => {
      const paths = gatewayPaths(r.dir)
      // Held for the removal, so that it can't be the record of a gateway that starts now.
      if (ownerState(r).state !== "stale" || !tryLock(paths.lock)) return
      try {
        fs.rmSync(paths.record, { force: true })
      } finally {
        unlock(paths.lock)
      }
    })
  )

/** The owner's /health URL (wildcard hosts mapped to loopback). */
export const healthURL = (o: Pick<Owner, "host" | "port">): string => {
  let h = o.host
  if (h === "0.0.0.0") h = "127.0.0.1"
  else if (h === "::" || h === "[::]") h = "[::1]"
  else if (h.includes(":") && !h.startsWith("[")) h = `[${h}]`
  return `http://${h}:${o.port}/health`
}

/**
 * Whether another live process holds this root: a gateway, or a command holding the operation
 * lease. This process doesn't count. What it can't tell counts as held, for a caller about to read
 * files someone may be writing.
 */
export const inUse = (dir: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const c = yield* canonicalOrSelf(dir)
    const { state } = ownerStateOf(c)
    if ((state === "active" || state === "unknown") && !holds(gatewayPaths(c).lock)) return true
    const h = yield* lease.held(c)
    return h.held && h.pid !== process.pid
  })
