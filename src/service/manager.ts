// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The user service manager's commands: starting, stopping, removing and inspecting a root's service with
 * launchctl or systemctl. Every command one operation runs goes through the Manager it was asked of,
 * so a test's Manager sees them all.
 */
import { powershell } from "../windows/system32.ts"
import { TASK_MANAGER, observeTask, taskOperation } from "../windows/task.ts"
import { Duration, Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { basename } from "node:path"
import { linuxRuntimeDir } from "../conf/environment.ts"
import * as lease from "../lease/lease.ts"
import { reason as errnoReason } from "../obs/sink.ts"
import { parseRFC3339 } from "../shared/time.ts"
import { isDefault } from "../root/canonical.ts"
import { clearStale, healthURL, type Owner, ownerState } from "../root/lock.ts"
import type { Root } from "../root/root.ts"
import { hash } from "../root/canonical.ts"
import * as Store from "../store/store.ts"
import { ServiceError, StillRunningError } from "./errors.ts"
import { domain, type Metadata, parseLaunchctl, parseLaunchdEnabled, serveCommand, target } from "./render.ts"
import {
  type Definition,
  fingerprint,
  manifestPath,
  metadataFor,
  newDefinition,
  readManifest,
  resolveInvocation,
  writeDefinition
} from "./service.ts"
import {
  answersReady,
  type Gateway,
  healthOK,
  type Inspection,
  readHealth,
  type Status,
  verifiedOwnerState
} from "./status.ts"

/**
 * How long a manager command, a stop or an ownership release may take. The service's definition gives the gateway 15
 * seconds to stop, for which `launchctl bootout` and `systemctl stop` wait, and a busy computer takes longer.
 */
export const MANAGER_TIMEOUT_MS = 45_000

/** How long a failed stop looks for what became of the service. */
const LOOK_MS = 10_000

/** What one manager command printed and exited with. */
export interface CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs one manager command; argv[0] is the executable. */
export type Runner = (argv: ReadonlyArray<string>) => Effect.Effect<CommandResult, ServiceError>

const collect = <E>(s: Stream.Stream<Uint8Array, E>) =>
  Stream.runFold(
    s,
    () => [] as Array<Uint8Array>,
    (acc, chunk) => {
      acc.push(chunk)
      return acc
    }
  ).pipe(Effect.map((parts) => Buffer.concat(parts).toString("utf8")))

/** The Runner that runs the system's commands, each within {@link MANAGER_TIMEOUT_MS}. */
export const systemRunner =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]): Runner =>
  (argv) => {
    const [cmd = "", ...args] = argv
    const cannotStart = new ServiceError({
      message: `Could not start ${cmd}. If the user service manager is unavailable, use "serve" instead, with the same --root.`
    })
    return Effect.scoped(
      Effect.gen(function* () {
        const runtimeDir = basename(cmd) === "systemctl" ? yield* linuxRuntimeDir : ""
        const options = runtimeDir === "" ? {} : { env: { XDG_RUNTIME_DIR: runtimeDir }, extendEnv: true }
        const handle = yield* spawner
          .spawn(ChildProcess.make(cmd, args, options))
          .pipe(Effect.mapError(() => cannotStart))
        const [stdout, stderr, code] = yield* Effect.all(
          [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
          {
            concurrency: "unbounded"
          }
        ).pipe(Effect.mapError(() => cannotStart))
        return { code: Number(code), stdout, stderr } satisfies CommandResult
      })
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(MANAGER_TIMEOUT_MS),
        orElse: () =>
          Effect.fail(
            new ServiceError({
              message: `${basename(cmd)} didn't answer within ${MANAGER_TIMEOUT_MS / 1000} seconds. This computer may be very busy.`
            })
          )
      })
    )
  }

/** Exists where systemd runs. */
export const SYSTEMD = "/run/systemd/system"

/** What to do when systemctl can't reach this user's manager. */
const systemdUnavailable = (rootDir: string): string =>
  fs.existsSync(SYSTEMD)
    ? `The systemd user manager for this account isn't running. Sign in as this user directly, not through su or sudo, or run "sudo loginctl enable-linger $USER", then try again. To run without a service: ${serveCommand(rootDir)}`
    : `This system doesn't run systemd, so there is no service to manage. Run LocalBase in the foreground, or from whatever starts your programs: ${serveCommand(rootDir)}`

export const executable = (m: Pick<Metadata, "manager">): string =>
  m.manager === TASK_MANAGER ? powershell() : m.manager === "launchd" ? "/bin/launchctl" : "/usr/bin/systemctl"

/** What the service manager reports. */
export interface Observation {
  readonly available: boolean
  readonly loaded: boolean
  readonly active: boolean
  readonly stopping: boolean
  readonly failed: boolean
  readonly enabled: boolean | undefined
  readonly state: string
  readonly pid: number
  readonly restarts: number | undefined
}

const UNOBSERVED: Observation = {
  available: false,
  loaded: false,
  active: false,
  stopping: false,
  failed: false,
  enabled: undefined,
  state: "",
  pid: 0,
  restarts: undefined
}

const stopped = (o: Observation, m: Metadata) => (m.manager === "launchd" ? !o.loaded : !o.active && !o.stopping)

const sleep = (ms: number) => Effect.sleep(Duration.millis(ms))

/**
 * Whether this is a test run: `bun test` runs a test file as main.
 * Nothing in the environment decides it (not NODE_ENV=test, which a user's shell may hold), so a
 * real run is never refused.
 */
const testing = () => /[._](test|spec)\.[cm]?[jt]sx?$/.test(Bun.main)

/**
 * Keeps a test run away from the installed service: a test that forgot its root would otherwise stop
 * the real gateway on this machine.
 */
export const refuseDefaultRootInTest = Effect.fnUntraced(function* (dir: string) {
  if (testing() && (yield* isDefault(dir))) {
    return yield* new ServiceError({
      message: `A test tried to manage the service on the default root ${dir}. Give it a scratch root.`
    })
  }
})

/**
 * Waits up to limitMs for the gateway to stop: its owner gone from the root, and nothing listening
 * on its backends' ports. It says which is left when it gives up.
 */
export const waitStopped = Effect.fnUntraced(function* (
  r: Root,
  ports: ReadonlyArray<number>,
  listening: (port: number) => Effect.Effect<boolean>,
  limitMs: number
) {
  const deadline = Date.now() + limitMs
  for (;;) {
    // A live process at the recorded PID counts as still running, proven or not: this sends it
    // nothing, and a gateway that is stopping stops answering for its identity before it exits, so
    // asking for proof would take a gateway still shutting down for one gone.
    const { state } = ownerState(r)
    const survivors: Array<string> = []
    const gone = state !== "active" && state !== "unknown"
    if (gone) {
      for (const p of ports) if (yield* listening(p)) survivors.push(String(p))
    }
    if (gone && survivors.length === 0) return
    if (Date.now() > deadline) {
      return yield* new StillRunningError({
        message: gone ? "something still listens on backend port " + survivors.join(", ") : "the gateway did not stop"
      })
    }
    yield* sleep(200)
  }
})

/** Whether anything of a service exists for the root: a definition, a manifest or an owner. */
export const hasEvidence = (r: Root): Effect.Effect<boolean> =>
  Effect.match(metadataFor(r.dir), {
    onFailure: () => false,
    onSuccess: (m) =>
      fs.existsSync(m.definitionPath) || fs.existsSync(manifestPath(r.dir)) || ownerState(r).state !== "missing"
  })

/**
 * Removes a file or an empty directory; fine if it's already gone. A failure gives its cause alone, since the
 * message it goes in names the path.
 */
const removeIfThere = (path: string): string | undefined => {
  try {
    fs.unlinkSync(path)
    return undefined
  } catch (e) {
    if (errnoOf(e) === "ENOENT") return undefined
    try {
      fs.rmdirSync(path)
      return undefined
    } catch (e1) {
      // Both failed: report rmdir's error unless the path isn't a directory.
      const err = errnoOf(e1) === "ENOTDIR" ? e : e1
      return errnoOf(err) === "ENOENT" ? undefined : errnoReason(err)
    }
  }
}

const errnoOf = (e: unknown): string => (typeof e === "object" && e !== null && "code" in e ? String(e.code) : "")

export class Manager {
  /** runner runs one manager command (tests: a fake that records what it was asked). */
  constructor(readonly runner: Runner) {}

  /** The Manager that runs the system's service manager. */
  static readonly make: Effect.Effect<Manager, never, ChildProcessSpawner.ChildProcessSpawner> = Effect.map(
    ChildProcessSpawner.ChildProcessSpawner,
    (spawner) => new Manager(systemRunner(spawner))
  )

  run(m: Metadata, ...args: Array<string>): Effect.Effect<CommandResult, ServiceError> {
    return this.runner([executable(m), ...args])
  }

  must(m: Metadata, ...args: Array<string>): Effect.Effect<void, ServiceError> {
    return Effect.flatMap(this.run(m, ...args), (r) => {
      if (r.code === 0) return Effect.void
      let detail = r.stderr.trim()
      if (detail === "") detail = r.stdout.trim()
      if (detail === "") detail = "exit code " + r.code
      return Effect.fail(
        new ServiceError({
          message: `${basename(executable(m))} could not manage the LocalBase service: ${detail}.`
        })
      )
    })
  }

  /** Whether systemd keeps this user's services running after sign-out and starts them at boot. */
  lingers(): Effect.Effect<boolean> {
    const uid = String(process.getuid?.() ?? "")
    return this.runner(["/usr/bin/loginctl", "show-user", uid, "--property=Linger", "--value"]).pipe(
      Effect.match({ onFailure: () => false, onSuccess: (r) => r.stdout.trim() === "yes" })
    )
  }

  /** What the service manager reports of m's service. */
  observe(m: Metadata): Effect.Effect<Observation, ServiceError> {
    const g = this
    return Effect.gen(function* () {
      if (m.manager === TASK_MANAGER) return yield* observeTask(g.runner, m)
      if (m.manager === "launchd") {
        const d = yield* Effect.result(g.run(m, "print", domain()))
        if (d._tag === "Failure") return yield* d.failure
        if (d.success.code !== 0) {
          return yield* new ServiceError({
            message: `The launchd GUI user domain is unavailable. Sign in to a macOS user session, or run LocalBase in the foreground: ${serveCommand(m.root)}`
          })
        }
        const r = yield* g.run(m, "print", target(m))
        let enabled: boolean | undefined
        const dis = yield* Effect.result(g.run(m, "print-disabled", domain()))
        if (dis._tag === "Success" && dis.success.code === 0)
          enabled = parseLaunchdEnabled(dis.success.stdout, m.serviceId)
        if (r.code !== 0) {
          if (r.code !== 113) {
            return yield* new ServiceError({
              message: `launchctl could not manage the LocalBase service: ${(r.stderr + r.stdout).trim()}.`
            })
          }
          return { ...UNOBSERVED, available: true, enabled, state: "unloaded" }
        }
        const parsed = parseLaunchctl(r.stdout)
        if (parsed instanceof ServiceError) return yield* parsed
        const running = parsed.state === "running" && parsed.pid > 0
        return {
          ...UNOBSERVED,
          available: true,
          enabled,
          loaded: true,
          state: parsed.state,
          pid: parsed.pid,
          active: running || parsed.state === "spawn scheduled",
          failed: parsed.lastExit !== undefined && parsed.lastExit !== 0 && !running
        }
      }
      const shown = yield* Effect.result(
        g.run(
          m,
          "--user",
          "show",
          m.unitName,
          "--property=LoadState,ActiveState,SubState,MainPID,ExecMainCode,ExecMainStatus,NRestarts",
          "--no-pager"
        )
      )
      if (shown._tag === "Failure" && fs.existsSync(SYSTEMD)) return yield* shown.failure
      if (shown._tag === "Failure" || shown.success.code !== 0) {
        return yield* new ServiceError({ message: systemdUnavailable(m.root) })
      }
      const rec = new Map<string, string>()
      for (const line of shown.success.stdout.trim().split("\n")) {
        const at = line.indexOf("=")
        if (at >= 0) rec.set(line.slice(0, at), line.slice(at + 1))
      }
      const get = (k: string) => rec.get(k) ?? ""
      const active = get("ActiveState")
      const atoi = (s: string) => (/^[+-]?[0-9]+$/.test(s) ? Number(s) : undefined)
      let enabled: boolean | undefined
      const e = yield* Effect.result(g.run(m, "--user", "is-enabled", m.unitName))
      if (e._tag === "Success") {
        const v = e.success.stdout.trim()
        if (e.success.code === 0 && ["enabled", "enabled-runtime", "linked", "linked-runtime"].includes(v))
          enabled = true
        else if (["disabled", "masked", "static", "indirect", "generated"].includes(v)) enabled = false
      }
      return {
        available: true,
        state: get("LoadState") + "/" + active + "/" + get("SubState"),
        loaded: get("LoadState") === "loaded",
        active: active === "active" || active === "activating" || active === "reloading",
        stopping: active === "deactivating",
        failed: active === "failed" || get("LoadState") === "error",
        pid: atoi(get("MainPID")) ?? 0,
        restarts: atoi(get("NRestarts")),
        enabled
      } satisfies Observation
    })
  }

  enable(m: Metadata) {
    if (m.manager === TASK_MANAGER) return Effect.asVoid(taskOperation(this.runner, m, "enable"))
    return m.manager === "launchd" ? this.must(m, "enable", target(m)) : this.must(m, "--user", "enable", m.unitName)
  }

  disable(m: Metadata): Effect.Effect<void, ServiceError> {
    if (m.manager === TASK_MANAGER) return Effect.asVoid(taskOperation(this.runner, m, "disable"))
    if (m.manager === "launchd") return this.must(m, "disable", target(m))
    return Effect.flatMap(this.run(m, "--user", "disable", m.unitName), (res) => {
      if (res.code === 0) return Effect.void
      const low = (res.stdout + "\n" + res.stderr).toLowerCase()
      if (low.includes("does not exist") || low.includes("not found")) return Effect.void
      return this.must(m, "--user", "disable", m.unitName)
    })
  }

  private startManager(d: Definition): Effect.Effect<void, ServiceError> {
    const g = this
    const m = d.metadata
    return Effect.gen(function* () {
      if (m.manager === TASK_MANAGER)
        return yield* Effect.asVoid(taskOperation(g.runner, m, "start", d.manifest.invocation.program))
      if (m.manager === "launchd") {
        yield* g.enable(m)
        return yield* g.must(m, "bootstrap", domain(), m.definitionPath)
      }
      yield* g.must(m, "--user", "daemon-reload")
      yield* g.enable(m)
      yield* g.must(m, "--user", "start", m.unitName)
    })
  }

  private stopManager(m: Metadata, alsoDisable: boolean): Effect.Effect<void, ServiceError> {
    const g = this
    return Effect.gen(function* () {
      const before = yield* g.observe(m)
      if (m.manager === TASK_MANAGER) {
        if (before.active) yield* taskOperation(g.runner, m, "stop")
      } else if (m.manager === "launchd") {
        if (before.loaded) yield* g.must(m, "bootout", target(m))
      } else if (before.loaded || before.active) {
        yield* g.must(m, "--user", "stop", m.unitName)
      }
      if (alsoDisable) yield* g.disable(m)
      const deadline = Date.now() + MANAGER_TIMEOUT_MS
      while (Date.now() < deadline) {
        const o = yield* Effect.result(g.observe(m))
        if (o._tag === "Success" && stopped(o.success, m)) return
        yield* sleep(50)
      }
      return yield* new ServiceError({
        message: `${m.manager} did not stop ${m.serviceId} within ${MANAGER_TIMEOUT_MS / 1000} seconds.`
      })
    })
  }

  private stopManaged(r: Root, m: Metadata, alsoDisable: boolean) {
    const g = this
    return Effect.gen(function* () {
      const man = readManifest(r.dir)
      const token =
        man.state === "valid" && man.manifest.root === r.dir && man.manifest.serviceId === m.serviceId
          ? man.manifest.serviceToken
          : ""
      yield* assertControllable(r, m, token, "stop")
      yield* Effect.ignore(clearStale(r))
      const { state, owner: o } = yield* verifiedOwnerState(r)
      const obs = yield* g.sayingWhatBecame(r, m, alsoDisable, g.observe(m))
      if (
        (state === "active" || state === "unknown") &&
        o !== undefined &&
        o.serviceId === m.serviceId &&
        !obs.active &&
        !obs.stopping
      ) {
        return yield* new ServiceError({
          message: `Cannot stop LocalBase for ${r.dir}: the recorded managed gateway is not controlled by the current ${m.manager} instance. No process was signaled.`
        })
      }
      yield* g.sayingWhatBecame(r, m, alsoDisable, Effect.andThen(g.stopManager(m, alsoDisable), waitOwnerGone(r)))
    })
  }

  /** A step of stopping a service that, if it fails, says what state the service is in then. */
  private sayingWhatBecame<A>(r: Root, m: Metadata, alsoDisable: boolean, step: Effect.Effect<A, ServiceError>) {
    return Effect.catch(step, (e) =>
      Effect.flatMap(this.afterFailedStop(r, m, alsoDisable), (now) =>
        Effect.fail(new ServiceError({ message: `${e.message} ${now}` }))
      )
    )
  }

  /** What became of a service whose stop failed. */
  private afterFailedStop(r: Root, m: Metadata, alsoDisable: boolean): Effect.Effect<string> {
    return this.observe(m).pipe(
      Effect.timeout(Duration.millis(LOOK_MS)),
      Effect.match({
        onFailure: () => "Whether the service still runs isn't known. To see: local-base status",
        onSuccess: (o) => {
          if (o.stopping) return "The service is still stopping. To see when it has: local-base status"
          if (!stopped(o, m)) return `The service is still ${o.active ? "running" : "loaded"}. Try again.`
          const { state, owner } = ownerState(r)
          if (state === "active" || state === "unknown") {
            const pid = owner === undefined ? "" : ` (process ${owner.pid})`
            return `The service is unloaded, but its gateway${pid} is still running. It may be finishing: look again with local-base status`
          }
          return alsoDisable && o.enabled !== false
            ? "The service has stopped, but isn't disabled, so it may start again at the next login. Run it again: local-base stop"
            : "The service has stopped."
        }
      })
    )
  }

  /**
   * Installs and starts the service, holding the root operation lease and handing it to the gateway
   * it launches. restart replaces a running one with a fresh token.
   */
  start(r: Root, restart: boolean, installMissing: boolean) {
    return Effect.acquireUseRelease(
      lease.acquireOperation(r.dir, "service-start"),
      (l) => this.startWithin(r, l, restart, installMissing),
      (l) => l.release
    )
  }

  /** Restarts the service for a caller holding the operation lease; the lease is handed to the new gateway. */
  restartWithin(r: Root, l: lease.Lease) {
    return this.startWithin(r, l, true, false)
  }

  private startWithin(r: Root, l: lease.Lease, restart: boolean, installMissing: boolean) {
    const g = this
    return Effect.gen(function* () {
      yield* refuseDefaultRootInTest(r.dir)
      const prev = readManifest(r.dir)
      const current = prev.state === "valid" && prev.manifest.root === r.dir ? prev.manifest.serviceToken : ""
      const token = restart || current === "" ? randomUUID() : current
      const inv = yield* resolveInvocation(r.dir, installMissing)
      const d = yield* newDefinition(r.dir, inv, token)
      const m = d.metadata
      yield* assertControllable(r, m, current !== "" ? current : token, restart ? "restart" : "start")
      yield* Effect.ignore(clearStale(r))
      const { state, owner: o } = yield* verifiedOwnerState(r)
      const obs = yield* g.observe(m)
      let installedDef: Uint8Array = new Uint8Array()
      try {
        installedDef = fs.readFileSync(m.definitionPath)
      } catch {
        // none installed
      }
      const unchanged =
        prev.state === "valid" &&
        prev.manifest.definitionFingerprint === d.manifest.definitionFingerprint &&
        prev.manifest.serviceId === m.serviceId &&
        prev.manifest.root === r.dir &&
        fingerprint(installedDef) === d.manifest.definitionFingerprint
      const managedOwner = o !== undefined && o.serviceId === m.serviceId && (state === "active" || state === "unknown")
      if (!restart && unchanged && obs.active && (managedOwner || state === "missing")) {
        yield* g.enable(m)
        return yield* g.inspect(r, false)
      }
      if (obs.loaded || obs.active || obs.stopping || managedOwner) yield* g.stopManaged(r, m, false)
      yield* writeDefinition(d, r.dir)
      yield* g.startManager(d)
      yield* l.handoff(token)
      return yield* g.inspect(r, true)
    })
  }

  /** Stops and disables the service under the root operation lease. */
  stop(r: Root) {
    return lease.withOperation(r.dir, "stop", this.stopWithin(r))
  }

  /**
   * Stops the service for a caller that starts it again. It stays enabled, so if that caller is killed the
   * service still starts at the next login.
   */
  pause(r: Root) {
    return lease.withOperation(r.dir, "stop", this.stopWithin(r, false))
  }

  /** {@link stop} for a caller that holds the operation lease. */
  stopWithin(r: Root, alsoDisable = true) {
    const g = this
    return Effect.gen(function* () {
      yield* refuseDefaultRootInTest(r.dir)
      const m = yield* metadataFor(r.dir)
      yield* g.stopManaged(r, m, alsoDisable)
      return yield* g.inspect(r, false)
    })
  }

  /** Stops the service and deletes its definition and manifest. The caller holds the operation lease. */
  remove(r: Root) {
    const g = this
    return Effect.gen(function* () {
      yield* refuseDefaultRootInTest(r.dir)
      const m = yield* metadataFor(r.dir)
      yield* g.stopManaged(r, m, true)
      // A definition left behind is loaded again at the next login, so it is never left silently.
      if (m.manager === TASK_MANAGER) yield* taskOperation(g.runner, m, "remove")
      const defErr = removeIfThere(m.definitionPath)
      if (defErr !== undefined) {
        return yield* new ServiceError({
          message: `Stopped the LocalBase service, but could not remove its definition, ${m.definitionPath}: ${defErr}. Remove that file by hand, or the service may start again at the next login.`
        })
      }
      const manifestErr = removeIfThere(manifestPath(r.dir))
      if (m.manager === "systemd-user") yield* g.must(m, "--user", "daemon-reload")
      if (manifestErr !== undefined) {
        return yield* new ServiceError({
          message: `Stopped the LocalBase service, but could not remove ${manifestPath(r.dir)}: ${manifestErr}. Remove that file by hand, or LocalBase will still report a service here.`
        })
      }
      return yield* g.inspect(r, false)
    })
  }

  /** Waits until the gateway answers /health/ready with ready and no restart is pending. */
  waitReady(r: Root, timeoutMs: number) {
    const g = this
    return Effect.gen(function* () {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const i = yield* Effect.result(g.inspect(r, false))
        if (
          i._tag === "Success" &&
          i.success.gateway.state === "ready" &&
          (yield* answersReady(i.success.gateway.url ?? "")) &&
          !(yield* restartPending(r))
        ) {
          return
        }
        if (Date.now() > deadline) {
          return yield* new ServiceError({ message: "Timed out waiting for LocalBase gateway readiness." })
        }
        yield* sleep(100)
      }
    })
  }

  /** The service and gateway state of a root. */
  inspect(r: Root, acceptedStart: boolean): Effect.Effect<Inspection, ServiceError> {
    const g = this
    return Effect.gen(function* () {
      const m = yield* metadataFor(r.dir)
      let def: Uint8Array | undefined
      try {
        def = fs.readFileSync(m.definitionPath)
      } catch {
        def = undefined
      }
      const installed = def !== undefined
      const obs = yield* Effect.orElseSucceed(g.observe(m), () => ({ ...UNOBSERVED, state: "unavailable" }))
      const { state: ownerSt, owner, detail } = yield* verifiedOwnerState(r)
      const man = readManifest(r.dir)
      const manifest = man.manifest

      const recorded: Owner | undefined =
        ownerSt === "active" || ownerSt === "stale" || (ownerSt === "unknown" && owner !== undefined)
          ? owner
          : undefined
      const tokenMatches =
        recorded !== undefined &&
        manifest !== undefined &&
        recorded.serviceId === m.serviceId &&
        recorded.serviceToken === manifest.serviceToken
      const pidMatches = m.manager !== "systemd-user" || (recorded !== undefined && obs.pid === recorded.pid)
      const owned = tokenMatches && pidMatches
      const foreground = recorded !== undefined && recorded.serviceId === ""
      const identityMismatch = recorded !== undefined && recorded.serviceId === m.serviceId && !owned
      const manifestIssue =
        man.state === "invalid" ||
        (manifest !== undefined &&
          (manifest.root !== r.dir ||
            manifest.rootHash !== hash(r.dir) ||
            manifest.manager !== m.manager ||
            manifest.serviceId !== m.serviceId ||
            manifest.definitionPath !== m.definitionPath ||
            (def !== undefined && fingerprint(def) !== manifest.definitionFingerprint))) ||
        (man.state === "missing" && (installed || obs.loaded || owned))
      const active = ownerSt === "active"

      let state: string
      if (ownerSt === "invalid" || identityMismatch) state = "unknown"
      else if (foreground) state = active ? "foreground" : "unknown"
      else if (!obs.available && !installed && man.state === "missing" && ownerSt === "missing") state = "not_installed"
      else if (!obs.available || (recorded !== undefined && !owned) || manifestIssue) state = "unknown"
      else if (obs.failed || ownerSt === "stale") state = "failed"
      else if (obs.stopping) state = "stopping"
      else if (active && owned && obs.active) state = "running"
      else if (obs.active && (ownerSt === "missing" || (ownerSt === "unknown" && (owned || owner === undefined)))) {
        state = "starting"
      } else if (active && owned && !obs.active) state = "unknown"
      else if (
        acceptedStart &&
        m.manager === "launchd" &&
        obs.loaded &&
        !obs.failed &&
        ["stopped", "waiting", "spawn scheduled", "xpcproxy", "running"].includes(obs.state) &&
        (ownerSt === "missing" || (ownerSt === "unknown" && owner === undefined))
      ) {
        state = "starting"
      } else if (!installed && man.state === "missing" && !obs.loaded && ownerSt === "missing") state = "not_installed"
      else state = "stopped"

      let managerState: string | null = null
      if (obs.available) {
        let ms = obs.state
        if (ownerSt === "invalid") ms += "/owner-invalid"
        else if (identityMismatch) ms += "/managed-identity-mismatch"
        else if (ownerSt === "unknown") ms += "/owner-unverified"
        else if (manifestIssue) ms += "/manifest-mismatch"
        managerState = ms
      }
      let pid: number | null = null
      let uptimeSeconds: number | null = null
      if (active && owner !== undefined) {
        pid = owner.pid
        const t = parseRFC3339(owner.startedAt)
        if (t !== undefined) uptimeSeconds = Math.max(0, Math.trunc((Date.now() - t) / 1000))
      }
      const service: Status = {
        manager: m.manager,
        serviceId: m.serviceId,
        root: r.dir,
        definitionPath: m.definitionPath,
        definitionInstalled: installed,
        enabled: obs.enabled ?? null,
        state,
        managerAvailable: obs.available,
        managerState,
        pid,
        uptimeSeconds,
        restartCount: m.manager === "systemd-user" && obs.restarts !== undefined ? obs.restarts : null,
        ...(recorded !== undefined ? { baseUrl: healthURL(recorded).replace(/\/health$/, "") } : {})
      }
      let gateway: Gateway = { state: "not_ready" }
      if (active && owner !== undefined) {
        const h = yield* readHealth(owner)
        gateway =
          h !== undefined && healthOK(h)
            ? { state: "ready", url: healthURL(owner), health: h }
            : {
                state: "not_ready",
                url: healthURL(owner),
                detail: "gateway health endpoint is unavailable",
                ...(h !== undefined ? { health: h } : {})
              }
      } else if (ownerSt === "unknown" && owner !== undefined) {
        gateway = { state: "not_ready", url: healthURL(owner), ...(detail !== "" ? { detail } : {}) }
      } else if (ownerSt === "stale" && owner !== undefined) {
        gateway = { state: "not_ready", url: healthURL(owner), detail: "gateway owner process is no longer running" }
      } else if (ownerSt === "missing") {
        gateway = { state: "not_ready", detail: "no active LocalBase instance" }
      } else if (detail !== "") {
        gateway = { state: "not_ready", detail }
      }
      return { service, gateway } satisfies Inspection
    })
  }
}

const assertControllable = Effect.fnUntraced(function* (r: Root, m: Metadata, token: string, op: string) {
  const { state, owner: o, detail } = yield* verifiedOwnerState(r)
  if (state === "invalid" || (state === "unknown" && o === undefined)) {
    return yield* new ServiceError({ message: `Cannot ${op} LocalBase for ${r.dir}: ${detail}.` })
  }
  if ((state === "active" || state === "unknown") && o !== undefined) {
    if (o.serviceId === m.serviceId && o.serviceToken !== token) {
      return yield* new ServiceError({
        message: `Cannot ${op} LocalBase for ${r.dir}: the managed gateway identity does not match this service definition.`
      })
    }
    if (o.serviceId !== m.serviceId) {
      const who = o.serviceId !== "" ? `another managed gateway (${o.serviceId})` : "a foreground gateway"
      return yield* new ServiceError({
        message: `Cannot ${op} LocalBase for ${r.dir}: ${who} owns the root. Stop it explicitly before managing the user service.`
      })
    }
  }
})

const waitOwnerGone = Effect.fnUntraced(function* (r: Root) {
  const deadline = Date.now() + MANAGER_TIMEOUT_MS
  while (Date.now() < deadline) {
    const { state, detail } = ownerState(r)
    if (state === "missing") return
    if (state === "stale") yield* clearStale(r)
    if (state === "invalid") {
      return yield* new ServiceError({
        message: `Gateway ownership became invalid while stopping ${r.dir}: ${detail}.`
      })
    }
    yield* sleep(50)
  }
  return yield* new ServiceError({
    message: `LocalBase gateway for ${r.dir} did not release ownership within ${MANAGER_TIMEOUT_MS / 1000} seconds. No process was signaled because its identity could not be proven.`
  })
})

/** Whether a restart is recorded as pending (read-only); anything unreadable says no. */
const restartPending = (r: Root): Effect.Effect<boolean> =>
  Effect.scoped(
    Effect.gen(function* () {
      const st = yield* Effect.acquireRelease(Store.openReadOnly(r.db), (s) => Effect.ignore(s.close))
      return yield* st.restartPending()
    })
  ).pipe(Effect.orElseSucceed(() => false))
