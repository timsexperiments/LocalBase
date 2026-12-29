// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The gateway lock: the directory `runtime/gateway.lock` with an `owner.json`. It keeps one gateway per root
 * and lets any command report who owns it.
 */
import { Data, Effect, Result, Schema } from "effect"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import * as lease from "../lease/lease.ts"
import { integer, recordDecoder, text } from "../lease/record.ts"
import { directoryId, isEmptyDir, place, release, sweep, takeAway } from "../lease/place.ts"
import { processStart, stillRuns } from "../runtime/alive.ts"
import { processCommand } from "../runtime/survivors.ts"
import { marshal } from "../shared/json.ts"
import { FileSystemError } from "../safefile/safefile.ts"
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
  /** When that process started: another can have its id later. "" in a record from an older version. */
  readonly processStart: string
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
    processStart: text,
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
  ...(o.processStart === "" ? {} : { processStart: o.processStart }),
  startedAt: o.startedAt,
  host: o.host,
  port: o.port,
  instanceToken: o.instanceToken,
  secrets: o.secrets,
  ...(o.serviceId === "" ? {} : { serviceId: o.serviceId }),
  ...(o.serviceToken === "" ? {} : { serviceToken: o.serviceToken })
})

const readOwner = (path: string): Owner | undefined => {
  try {
    return Result.getOrUndefined(decodeOwner(fs.readFileSync(path, "utf8")))
  } catch {
    return undefined
  }
}

/**
 * Whether the gateway in a record still runs, and its process id isn't another program's by now. A record from an
 * older version doesn't say when it started, but a gateway's command line always says `serve`.
 */
const alive = ({ pid, processStart }: Owner): boolean =>
  pid > 0 &&
  stillRuns(pid, processStart) &&
  (processStart !== "" || /(^|\s)serve(\s|$)/.test(processCommand(pid) ?? "serve"))

const lockDirOf = (dir: string) => join(dir, "runtime", "gateway.lock")
const lockDir = (r: Root) => lockDirOf(r.dir)

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/**
 * Removes the gateway lock only while its owner record is still this gateway's. A lock taken over meanwhile
 * belongs to the gateway that took it.
 */
const releaseIfOurs = (dir: string, ownerPath: string, id: string): Effect.Effect<void> =>
  Effect.sync(() => {
    if (readOwner(ownerPath)?.instanceId !== id) return
    try {
      release(dir, id)
    } catch {
      // a failure to remove is ignored
    }
  })

/** Takes the lock from an owner known to be dead, unless someone else did since. */
const takeFromDead = (dir: string, o: Owner): boolean =>
  readOwner(join(dir, "owner.json"))?.instanceId === o.instanceId && takeAway(dir, o.instanceId)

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
  const runtimeDir = join(r.dir, "runtime")
  yield* sys(runtimeDir, () => fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 }))
  const dir = lockDir(r)
  const ownerPath = join(dir, "owner.json")
  sweep(dir)
  const owner: Owner = {
    version: 2,
    instanceId: randomUUID(),
    root: r.dir,
    rootHash: hash(r.dir),
    pid: process.pid,
    processStart: processStart(process.pid),
    startedAt: new Date().toISOString(),
    host,
    port,
    instanceToken: randomUUID(),
    serviceId,
    serviceToken,
    secrets: 1
  }
  const candidate = `${dir}.${owner.instanceId}.candidate`
  yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(candidate, { recursive: true, force: true })))
  yield* sys(candidate, () => {
    fs.mkdirSync(candidate, 0o700)
    fs.writeFileSync(join(candidate, "owner.json"), marshal(ownerJSON(owner)), { mode: 0o600 })
  })
  for (let attempt = 0; attempt < 3; attempt++) {
    if (yield* sys(dir, () => place(candidate, dir))) {
      r.instance = owner
      return releaseIfOurs(dir, ownerPath, owner.instanceId)
    }
    const id = directoryId(dir)
    const o = readOwner(ownerPath)
    if (o !== undefined && alive(o)) {
      return yield* new GatewayLockError({
        message: `another LocalBase gateway (pid ${o.pid}) is serving ${r.dir}`
      })
    }
    if (o === undefined) {
      // A lock directory without a readable owner may be mid-creation.
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs < 10_000) {
          return yield* new GatewayLockError({ message: `another LocalBase gateway is starting on ${r.dir}` })
        }
      } catch {
        // gone meanwhile
      }
    }
    if (o === undefined) takeAway(dir, id ?? "unowned")
    else takeFromDead(dir, o)
  }
  return yield* new GatewayLockError({ message: `could not take the gateway lock on ${r.dir}` })
}, Effect.scoped)

/**
 * Takes the gateway lock for the life of the process. A lock left by a dead process is removed. Succeeds with
 * the release.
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
 * What the lock directory says about the gateway owner: missing, unknown (being created), active
 * (process alive), stale (process gone) or invalid.
 */
export const ownerState = (r: Root): OwnerState => ownerStateOf(r.dir)

/** {@link ownerState} of the root at a canonical path. */
export const ownerStateOf = (rootDir: string): OwnerState => {
  const dir = lockDirOf(rootDir)
  let raw: string
  try {
    raw = fs.readFileSync(join(dir, "owner.json"), "utf8")
  } catch (e) {
    const err = FileSystemError.from(join(dir, "owner.json"), e)
    if (err.code === "ENOENT") {
      return fs.existsSync(dir) && !isEmptyDir(dir)
        ? { state: "unknown", owner: undefined, detail: "gateway ownership is being initialized" }
        : { state: "missing", owner: undefined, detail: "" }
    }
    return { state: "invalid", owner: undefined, detail: err.message }
  }
  const owner = Result.getOrUndefined(decodeOwner(raw))
  if (owner === undefined || owner.version !== 2 || owner.pid <= 0 || owner.root !== rootDir) {
    return { state: "invalid", owner: undefined, detail: "gateway owner record is invalid" }
  }
  return { state: alive(owner) ? "active" : "stale", owner, detail: "" }
}

/**
 * The process id of a gateway from before secrets were encrypted that runs on the root at a canonical path.
 */
export const olderGateway = (rootDir: string): number | undefined => {
  const { state, owner } = ownerStateOf(rootDir)
  return state === "active" && owner?.secrets === 0 ? owner.pid : undefined
}

/** Removes a lock left by a dead owner. */
export const clearStale = (r: Root): Effect.Effect<void> =>
  Effect.sync(() => {
    const { state, owner } = ownerState(r)
    if (state === "stale" && owner !== undefined) takeFromDead(lockDir(r), owner)
  })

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
    const { state, owner } = ownerStateOf(c)
    if (state === "active" && owner !== undefined && owner.pid !== process.pid) return true
    if (state === "unknown") return true
    const h = yield* lease.held(c)
    return h.held && h.pid !== process.pid
  })
