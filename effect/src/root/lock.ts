// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The gateway lock (internal/root/lock.go, in_use.go): the directory `runtime/gateway.lock` with an
 * `owner.json`, as the TS gateway writes it. Writing the same shape keeps the builds mutually
 * exclusive on one root and lets any CLI report who owns it.
 */
import { Data, Effect } from "effect"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import * as lease from "../lease/lease.ts"
import { decode, isoMillis, marshal } from "../lease/record.ts"
import { FileSystemError } from "../safefile/safefile.ts"
import { canonicalOrSelf, hash } from "./canonical.ts"
import type { Root } from "./root.ts"

/** Why the gateway lock was not taken; the message is Go's. */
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
}

const OWNER = {
  version: "int",
  instanceId: "string",
  root: "string",
  rootHash: "string",
  pid: "int",
  startedAt: "string",
  host: "string",
  port: "int",
  instanceToken: "string",
  serviceId: "string",
  serviceToken: "string"
} as const

/** The record as Go writes it: field order kept, the service fields left out when empty. */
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
  ...(o.serviceId === "" ? {} : { serviceId: o.serviceId }),
  ...(o.serviceToken === "" ? {} : { serviceToken: o.serviceToken })
})

const readOwner = (path: string): { readonly ok: true; readonly owner: Owner } | { readonly ok: false } => {
  try {
    const r = decode(fs.readFileSync(path, "utf8"), OWNER, "root.gatewayOwner")
    return r.ok ? { ok: true, owner: r.value } : { ok: false }
  } catch {
    return { ok: false }
  }
}

const processAlive = (pid: number): boolean => pid > 0 && lease.presence(pid) !== 0

const lockDirOf = (dir: string) => join(dir, "runtime", "gateway.lock")
const lockDir = (r: Root) => lockDirOf(r.dir)

const removeAll = (p: string) => fs.rmSync(p, { recursive: true, force: true })

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/**
 * Removes the gateway lock only while its owner record is still this gateway's, as the TS gateway's
 * release does. A lock taken over meanwhile belongs to the gateway that took it.
 */
const releaseIfOurs = (dir: string, ownerPath: string, token: string): Effect.Effect<void> =>
  Effect.sync(() => {
    const o = readOwner(ownerPath)
    if (!o.ok || o.owner.instanceToken !== token) return
    try {
      removeAll(dir)
    } catch {
      // os.RemoveAll's error, ignored as Go ignores it
    }
  })

/**
 * {@link lock} for a managed service, recording its id and token (both or neither) so `status` can
 * tell the service from a foreground gateway. Succeeds with the release.
 */
export const lockAs = Effect.fn("root.lock")(function* (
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
  for (let attempt = 0; attempt < 2; attempt++) {
    let mkdirError: unknown
    try {
      fs.mkdirSync(dir, 0o700)
    } catch (e) {
      mkdirError = e
    }
    if (mkdirError === undefined) {
      const owner: Owner = {
        version: 2,
        instanceId: randomUUID(),
        root: r.dir,
        rootHash: hash(r.dir),
        pid: process.pid,
        startedAt: isoMillis(Date.now()),
        host,
        port,
        instanceToken: randomUUID(),
        serviceId,
        serviceToken
      }
      yield* sys(ownerPath, () => fs.writeFileSync(ownerPath, marshal(ownerJSON(owner)), { mode: 0o600 })).pipe(
        Effect.tapError(() => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true })))
      )
      r.instance = owner
      return releaseIfOurs(dir, ownerPath, owner.instanceToken)
    }
    const err = FileSystemError.from(dir, mkdirError)
    if (err.code !== "EEXIST") return yield* err
    const o = readOwner(ownerPath)
    if (o.ok && processAlive(o.owner.pid)) {
      return yield* new GatewayLockError({
        message: `another LocalBase gateway (pid ${o.owner.pid}) is serving ${r.dir}`
      })
    }
    if (!o.ok) {
      // A lock directory without a readable owner may be mid-creation.
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs < 10_000) {
          return yield* new GatewayLockError({ message: `another LocalBase gateway is starting on ${r.dir}` })
        }
      } catch {
        // gone meanwhile
      }
    }
    yield* sys(dir, () => removeAll(dir))
  }
  return yield* new GatewayLockError({ message: `could not take the gateway lock on ${r.dir}` })
})

/**
 * Takes the gateway lock for the life of the process, as the TS gateway does. A lock left by a dead
 * process is removed. Succeeds with the release.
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
      return fs.existsSync(dir)
        ? { state: "unknown", owner: undefined, detail: "gateway ownership is being initialized" }
        : { state: "missing", owner: undefined, detail: "" }
    }
    return { state: "invalid", owner: undefined, detail: err.message }
  }
  const o = decode(raw, OWNER, "root.gatewayOwner")
  if (!o.ok || o.value.version !== 2 || o.value.pid <= 0 || o.value.root !== rootDir) {
    return { state: "invalid", owner: undefined, detail: "gateway owner record is invalid" }
  }
  return { state: processAlive(o.value.pid) ? "active" : "stale", owner: o.value, detail: "" }
}

/** Removes a lock left by a dead owner. */
export const clearStale = (r: Root): Effect.Effect<void, FileSystemError> =>
  Effect.suspend(() => (ownerState(r).state === "stale" ? sys(lockDir(r), () => removeAll(lockDir(r))) : Effect.void))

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
