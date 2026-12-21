// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `upgrade`, `upgrade rollback` and `upgrade check-updates` (cmd/localbase/upgrade.go). */
import { Context, Effect, Result } from "effect"
import { existsSync, realpathSync } from "node:fs"
import { dirname } from "node:path"
import { type Ctx, inputf } from "../cli/cli.ts"
import { freeBytes } from "../install/install.ts"
import { makeFetch } from "../localhttp/localhttp.ts"
import { healthURL } from "../root/lock.ts"
import { backendPorts, portListening } from "../runtime/ports.ts"
import { Manager, waitStopped } from "../service/manager.ts"
import { installedInvocation } from "../service/service.ts"
import { verifiedOwnerState } from "../service/status.ts"
import { forgetWALOwner } from "../store/walFiles.ts"
import { goQuote, printableASCII } from "../termsafe/termsafe.ts"
import { Checker } from "../upgrade/check.ts"
import {
  applyOutcome,
  checkReplaceable,
  classifyGateway,
  GATEWAY_MANAGED,
  type GatewayFacts,
  readActivity,
  versionForAudit,
  waitIdle
} from "../upgrade/decide.ts"
import {
  apply,
  compare,
  decideVersion,
  defaultSource,
  GateError,
  latest,
  type Ops,
  PREVIOUS_SUFFIX,
  prepare,
  ready,
  removeCandidate,
  rollback,
  runVersion,
  SmokeFailed,
  thisPlatform,
  trustedKeys,
  UpgradeError
} from "../upgrade/upgrade.ts"
import { releaseBuild, Version } from "../version/version.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, openEnv, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { readLine, stdinIsTerminal } from "./prompt.ts"
import { writeThroughGateway } from "./usage.ts"

/** The longest --wait, in seconds. */
export const UPGRADE_MAX_WAIT = 600
/** Room for an archive and its binary, beside the installed one. */
export const UPGRADE_NEEDS_BYTES = 512 << 20
/** How long a restarted gateway gets to answer ready. */
export const UPGRADE_READY_WAIT_MS = 90_000

/** A shorter wait for a restarted gateway (Go's env.readyWait, set by tests); 0 is the default. */
export const ReadyWait: Context.Reference<number> = Context.Reference<number>("localbase/cmd/ReadyWait", {
  defaultValue: () => 0
})

/** UPGRADE_READY_WAIT_MS, or the shorter wait a test set (Go's readyWaitLimit). */
export const readyWaitLimit: Effect.Effect<number> = Effect.map(ReadyWait, (w) => (w > 0 ? w : UPGRADE_READY_WAIT_MS))

const runUpgradeCheck = (c: Ctx) =>
  Effect.gen(function* () {
    const data: Record<string, unknown> = { current: Version, release: releaseBuild() }
    if (!releaseBuild()) {
      c.info`This is a development build (${Version}), not a release, so there is nothing to compare.`
      return data
    }
    const l = yield* latest(yield* defaultSource, "")
    const cmp = compare(Version, l.tag)
    data["latest"] = l.tag
    data["url"] = l.url
    data["newer"] = cmp.newer
    data["known"] = cmp.known
    if (!cmp.known) {
      c.info`Current version: ${Version}. GitHub's answer (${goQuote(l.tag)}) is not a LocalBase release, so there is nothing to compare.`
    } else if (cmp.newer) {
      c.info`A newer version is available: ${l.tag} (this is ${Version}).`
      c.info`Release notes: ${printableASCII(l.url)}`
      c.info`To install it: local-base upgrade`
    } else {
      c.info`This is up to date: ${Version} (the latest release is ${l.tag}).`
    }
    return data
  })

/** The installed binary, symlinks resolved (Go's os.Executable and EvalSymlinks). */
export const upgradeBinaryPath = Effect.try({
  try: () => realpathSync(process.execPath),
  catch: (e) => commandError(e instanceof Error ? e.message : String(e))
})

/**
 * Where the running gateway answers, proven to be this root's. The wait sends it a temporary key, so
 * an owner record that names something else (a reused PID, another listener on the port) gets
 * nothing. It is checked again here, though gatherGatewayFacts already proved it: time has passed,
 * and the owner may be gone or changed. The refusal is classifyGateway's.
 */
export const idleWaitBase = (e: Env) =>
  Effect.gen(function* () {
    const { state, owner, detail } = yield* verifiedOwnerState(e.root)
    if (state !== "active" || owner === undefined) {
      const why = detail === "" ? "its lock could not be read" : detail
      return yield* commandError(`Cannot tell whether a gateway is running on this root: ${why}. Nothing was changed.`)
    }
    return healthURL(owner).replace(/\/health$/, "")
  })

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Asks the running gateway how busy it is, with the key it is given. */
export const gatewayActivity = (base: string, raw: string) =>
  Effect.tryPromise({
    // The key goes to the gateway alone: no proxy, no redirect.
    try: (signal) =>
      makeFetch(5000)(base + "/_localbase/host", { headers: { Authorization: "Bearer " + raw }, signal }),
    catch: (e) => commandError(errText(e))
  }).pipe(
    Effect.flatMap((res) => Effect.promise(() => readActivity(res))),
    Effect.flatMap((a) => (a instanceof UpgradeError ? Effect.fail(a) : Effect.succeed(a)))
  )

/**
 * Waits for the running gateway's work to finish (waitIdle), asking with one temporary key for the
 * whole wait: created once, and deleted once at the end, each audited.
 */
export const waitGatewayIdle = (
  c: Ctx,
  e: Env,
  base: string,
  limitMs: number,
  sleep: Effect.Effect<void> = Effect.sleep("1 second")
) =>
  Effect.gen(function* () {
    const made = yield* Effect.result(
      e.audit.temporaryKey(storeOf(e).sql, "local-base upgrade (temporary)", ["models:read"], "upgrade")
    )
    if (Result.isFailure(made)) {
      return yield* commandError(
        `Could not ask the gateway how busy it is: ${errText(made.failure)}. Nothing was changed. --force goes ahead anyway.`
      )
    }
    const { key: k, raw, end } = made.success
    return yield* waitIdle(gatewayActivity(base, raw), limitMs, sleep).pipe(
      Effect.ensuring(
        Effect.flatMap(Effect.result(end), (r) =>
          Effect.sync(() => {
            if (Result.isFailure(r)) {
              c.error`Could not delete the temporary key ${k.id}: ${r.failure}. It can only list models and it expires in a day. To remove it now: local-base keys revoke ${k.id}`
            }
          })
        )
      )
    )
  })

/** Runs the installed binary, which after a swap is the new one. */
export const runSelf = (binary: string, rootDir: string, ...args: Array<string>) =>
  Effect.tryPromise({
    try: async () => {
      const p = Bun.spawn([binary, "--root", rootDir, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" })
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited
      ])
      return { text: (out + err).trim(), code }
    },
    catch: (e) => commandError(`${args.join(" ")}: ${errText(e)}: `)
  }).pipe(
    Effect.flatMap(({ text, code }) => {
      if (code === 0) return Effect.void
      const bytes = Buffer.from(text)
      const tail = bytes.length > 800 ? bytes.subarray(bytes.length - 800).toString() : text
      return Effect.fail(commandError(`${args.join(" ")}: exit status ${code}: ${tail}`))
    })
  )

/**
 * Stops and restarts through the service manager. Stopping is confirmed, because the sweep of §29
 * cannot cover this: a backend from before that version has no record for it.
 */
export const managedOps = (c: Ctx, e: Env, binary: string, args: ReadonlyArray<string>) =>
  Effect.map(Manager.make, (svc): Ops => ({
    stop: Effect.gen(function* () {
      c.info`Stopping the gateway...`
      const stopped = yield* Effect.result(svc.stop(e.root))
      const err = Result.isFailure(stopped) ? stopped.failure : undefined
      yield* e.audit.service("audit.service-stopped", err, ["purpose", "upgrade"], ["disabled", err === undefined])
      if (err !== undefined) return yield* Effect.fail(err)
      yield* waitStopped(e.root, backendPorts(e.config, args), portListening, 15_000)
    }),
    start: Effect.gen(function* () {
      c.info`Restarting through the service manager...`
      yield* runSelf(binary, e.root.dir, "restart")
      // restart returns once the manager has taken it, which can be before the gateway listens.
      // Smoke would then fail on a release that is fine, and a gateway that never comes up has to
      // roll back.
      const ready = yield* Effect.result(svc.waitReady(e.root, yield* readyWaitLimit))
      if (Result.isFailure(ready)) {
        return yield* commandError(`the gateway did not become ready: ${errText(ready.failure)}`)
      }
    }),
    smoke: Effect.gen(function* () {
      c.info`Running smoke...`
      yield* runSelf(binary, e.root.dir, "smoke")
    })
  }))

export const rollbackLine = (binary: string): string =>
  process.platform === "win32"
    ? "Stop LocalBase and restore the previous executable from " + binary + PREVIOUS_SUFFIX
    : "mv " + binary + PREVIOUS_SUFFIX + " " + binary + " && local-base restart"

/** What runs on this root, proven, and the arguments its service runs with. */
export const gatherGatewayFacts = (e: Env, binary: string) =>
  Effect.gen(function* () {
    // Proven, not only alive: whether the gateway is managed comes from its owner record, and the
    // upgrade sends what it learns here a key (idleWaitBase).
    const { state, owner, detail } = yield* verifiedOwnerState(e.root)
    const facts: { -readonly [K in keyof GatewayFacts]: GatewayFacts[K] } = {
      lockState: state,
      lockDetail: detail,
      binary,
      ownerManaged: state === "active" && owner !== undefined && owner.serviceId !== ""
    }
    if (state !== "active") return { facts, args: [] as ReadonlyArray<string> }
    const m = yield* Manager.make
    const inn = yield* Effect.result(m.inspect(e.root, false))
    if (Result.isSuccess(inn)) {
      facts.definitionInstalled = inn.success.service.definitionInstalled
      facts.reachable = inn.success.service.managerAvailable
    }
    const inv = installedInvocation(e.root.dir)
    facts.serviceProgram = inv?.program ?? ""
    return { facts, args: inv?.arguments ?? [] }
  })

const classify = (f: GatewayFacts) => {
  const s = classifyGateway(f)
  return s instanceof UpgradeError ? Effect.fail(s) : Effect.succeed(s)
}

const NEED_YES = "upgrade changes the installed binary. Re-run with --yes to confirm."

const runUpgradeInstall = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const wait = yield* c
      .int("wait")
      .pipe(Effect.mapError(() => inputf(`wait: expected a number of seconds from 0 to ${UPGRADE_MAX_WAIT}`)))
    if (wait !== undefined && (wait < 0 || wait > UPGRADE_MAX_WAIT)) {
      return yield* inputf(`wait: expected a number of seconds from 0 to ${UPGRADE_MAX_WAIT}`)
    }
    if (wait !== undefined && c.bool("force")) return yield* inputf("give --wait or --force, not both")
    if (!releaseBuild()) {
      return yield* commandError(
        `This is a development build (${Version}), not a release, so there is nothing to upgrade from. Nothing was changed.`
      )
    }
    const binary = yield* upgradeBinaryPath
    yield* checkReplaceable(binary)
    const { facts, args } = yield* gatherGatewayFacts(e, binary)
    const state = yield* classify(facts)

    // Which release, before asking anything of the gateway.
    const src = yield* defaultSource
    let tag = c.string("version")
    if (tag === "") tag = (yield* latest(src, "")).tag
    if (!compare("0.0.0", tag).known) return yield* inputf(`version: ${goQuote(tag)} is not a release, such as v1.2.3`)
    const target = tag.replace(/^v/, "")
    const data: Record<string, unknown> = { current: Version, target }
    const { proceed, kind } = decideVersion(Version, target, c.bool("allow-downgrade"))
    if (kind === "same") {
      c.info`This is up to date: ${Version}.`
      data["changed"] = false
      return data
    }
    if (kind === "downgrade") {
      return yield* commandError(
        `${tag} is older than this version (${Version}). Nothing was changed. If you mean it: --allow-downgrade`
      )
    }
    if (!proceed) return yield* commandError(`Cannot compare ${tag} with ${Version}. Nothing was changed.`)
    if (!ready(trustedKeys())) return yield* new GateError()
    const free = yield* Effect.result(freeBytes(dirname(binary)))
    if (Result.isSuccess(free) && free.success !== undefined && free.success < UPGRADE_NEEDS_BYTES) {
      return yield* commandError(`There is not enough room beside ${binary} for the download. Nothing was changed.`)
    }

    // Busy, or not. --force skips asking.
    if (state === GATEWAY_MANAGED && !c.bool("force")) {
      const base = yield* idleWaitBase(e)
      yield* waitGatewayIdle(c, e, base, (wait ?? 0) * 1000)
    }

    c.info`Downloading and verifying ${tag}...`
    const { goos, goarch } = thisPlatform()
    return yield* Effect.acquireUseRelease(
      prepare(src, { tag, goos, goarch, dir: dirname(binary), keys: trustedKeys(), run: runVersion }),
      (cand) =>
        Effect.gen(function* () {
          data["signedBy"] = cand.keyId
          let plan = `This replaces ${binary} (${Version} to ${target}) and keeps the old one for rollback.`
          if (state === GATEWAY_MANAGED) {
            plan += " It stops the gateway, restarts it through the service manager, and runs smoke."
          }
          c.info`${plan}`
          if (!c.bool("yes")) {
            if (c.global.json || c.global.nonInteractive || !stdinIsTerminal()) return yield* inputf(NEED_YES)
            c.stderr.write("Continue? [y/N] ")
            const { line, eof } = yield* readLine
            // /dev/null looks like a terminal, and answers nothing.
            if (eof && line === "") return yield* inputf(NEED_YES)
            const a = line.trim().toLowerCase()
            if (a !== "y" && a !== "yes") return yield* commandError("Stopped. Nothing was changed.")
          }
          const ops = state === GATEWAY_MANAGED ? yield* managedOps(c, e, binary, args) : {}
          const res = yield* Effect.result(apply(cand, binary, ops))
          const err = Result.isFailure(res) ? res.failure : undefined
          data["rolledBack"] = typeof err === "object" && err !== null && "rolledBack" in err && err.rolledBack === true
          yield* e.audit.upgrade("audit.upgrade-applied", Version, target, cand.sha256, applyOutcome(err))
          if (err !== undefined) {
            if (err instanceof SmokeFailed) {
              c.error`To go back: local-base upgrade rollback`
              c.error`If that will not run: ${rollbackLine(binary)}`
            }
            return yield* Effect.fail(err)
          }
          data["changed"] = true
          e.audit.withResult(data)
          c.info`Now running ${target}.`
          if (state !== GATEWAY_MANAGED) c.info`No gateway was running here. To start one: local-base start`
          c.info`To go back: local-base upgrade rollback`
          c.info`If that will not run: ${rollbackLine(binary)}`
          return data
        }),
      (cand) => Effect.sync(() => removeCandidate(cand))
    )
  })

/** Turns the daily check on or off. Off is the default. */
const runCheckUpdates = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const arg = c.args[0] ?? ""
    if (arg !== "on" && arg !== "off") return yield* inputf("check-updates: expected on or off")
    const on = arg === "on"
    const out = yield* writeThroughGateway(
      e,
      "/_localbase/update",
      { action: "set-check", enabled: on },
      Effect.gen(function* () {
        const checker = new Checker(storeOf(e), yield* defaultSource, Version, releaseBuild())
        yield* checker.setEnabled(on)
        const out: Record<string, unknown> = { enabled: on }
        return out
      })
    )
    if (on) {
      c.info`The daily check is on. Once a day, it asks GitHub for the latest release, and sends nothing about this computer. It installs nothing.`
    } else {
      c.info`The daily check is off. local-base upgrade --check still works any time.`
    }
    return out
  })

const runUpgradeRollback = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const binary = yield* upgradeBinaryPath
    if (!existsSync(binary + PREVIOUS_SUFFIX)) {
      return yield* commandError("There is no previous version to go back to. Nothing was changed.")
    }
    const { facts, args } = yield* gatherGatewayFacts(e, binary)
    const state = yield* classify(facts)
    const base: Ops = state === GATEWAY_MANAGED ? yield* managedOps(c, e, binary, args) : {}
    // What it goes back to, for the record, if the file will say.
    const v = yield* Effect.result(runVersion(binary + PREVIOUS_SUFFIX))
    const to = Result.isSuccess(v) ? versionForAudit(v.success) : "unknown"
    // The previous version doesn't keep the -wal owner record, so a crash under it would leave a
    // -wal the next upgrade refuses. Only once it's in place, and nothing else is removed.
    const ops: Ops = { ...base, onPrevious: forgetWALOwner(e.root.db) }
    const done = yield* Effect.result(rollback(binary, ops))
    if (Result.isFailure(done)) {
      yield* e.audit.upgrade("audit.upgrade-rolled-back", Version, to, "", "failed")
      return yield* Effect.fail(done.failure)
    }
    yield* e.audit.upgrade("audit.upgrade-rolled-back", Version, to, "", "rolled-back")
    c.info`Back on the previous version. To undo this: local-base upgrade rollback`
    return { rolledBack: true }
  })

export const upgradeCommand = (): Cmd => ({
  name: "upgrade",
  summary: "Update this binary to a newer release",
  options: [
    { name: "check", bool: true, help: "Say whether a newer release exists, and do nothing else" },
    { name: "version", value: "<vX.Y.Z>", help: "An exact release, instead of the latest" },
    { name: "allow-downgrade", bool: true, help: "Allow installing an older release" },
    { name: "yes", alias: "y", bool: true, help: "Do not ask" },
    { name: "wait", value: "<seconds>", help: "If the gateway is busy, wait for its work to finish, up to 600 s" },
    { name: "force", bool: true, help: "If the gateway is busy, go ahead and cut its work" }
  ],
  examples: [
    "local-base upgrade --check",
    "local-base upgrade",
    "local-base upgrade --wait 120",
    "local-base upgrade rollback"
  ],
  // --check must not open or write anything.
  run: (c) =>
    c.bool("check")
      ? runUpgradeCheck(c)
      : Effect.scoped(Effect.flatMap(openEnv(c.global.root, c.stderr), (e) => runUpgradeInstall(c, e))),
  sub: [
    { name: "rollback", summary: "Go back to the previous version", run: withEnv(runUpgradeRollback) },
    {
      name: "check-updates",
      summary: "Turn the daily check for a newer version on or off",
      usage: "<on|off>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv(runCheckUpdates)
    }
  ]
})
