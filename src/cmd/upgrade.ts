// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `upgrade`, `upgrade rollback` and `upgrade check-updates`. */
import { Effect, Result } from "effect"
import { existsSync, realpathSync } from "node:fs"
import { dirname } from "node:path"
import { type Ctx, inputf } from "../cli/cli.ts"
import { freeBytes } from "../install/install.ts"
import { errorText } from "../shared/errors.ts"
import { quoted, printableASCII } from "../termsafe/termsafe.ts"
import { Checker } from "../upgrade/check.ts"
import { applyOutcome, checkReplaceable, versionForAudit } from "../upgrade/decide.ts"
import { gatewayOps, provenGatewayURL, waitGatewayIdle } from "../upgrade/gateway.ts"
import {
  apply,
  type Candidate,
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
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { writeThroughGateway } from "./gateway.ts"
import { confirm } from "./prompt.ts"

/** The longest --wait, in seconds. */
const MAX_WAIT = 600
/** Room for an archive and its binary, beside the installed one. */
const NEEDED_BYTES = 512 << 20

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
      c.info`Current version: ${Version}. GitHub's answer (${quoted(l.tag)}) is not a LocalBase release, so there is nothing to compare.`
    } else if (cmp.newer) {
      c.info`A newer version is available: ${l.tag} (this is ${Version}).`
      c.info`Release notes: ${printableASCII(l.url)}`
      c.info`To install it: local-base upgrade`
    } else {
      c.info`This is up to date: ${Version} (the latest release is ${l.tag}).`
    }
    return data
  })

/** The installed binary, symlinks resolved. */
const installedBinary = Effect.try({
  try: () => realpathSync(process.execPath),
  catch: (e) => commandError(errorText(e))
})

const rollbackLine = (binary: string): string =>
  process.platform === "win32"
    ? "Stop LocalBase and restore the previous executable from " + binary + PREVIOUS_SUFFIX
    : "mv " + binary + PREVIOUS_SUFFIX + " " + binary + " && local-base restart"

/** Goes on when the terminal closes, which sends SIGHUP. */
const ignoringHangup = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const ignore = () => {}
  return Effect.acquireUseRelease(
    Effect.sync(() => process.on("SIGHUP", ignore)),
    () => effect,
    () => Effect.sync(() => process.off("SIGHUP", ignore))
  )
}

/** Said after each upgrade: this version can't know what the one it installs does to the database. */
const GOING_BACK = [
  "To go back: local-base upgrade rollback",
  "That doesn't work once a version has changed the database, which the changelog says. Then it takes a backup made before the upgrade."
]

/** Swaps the candidate in and says how it went, whatever interrupts it: stopping half way leaves the gateway stopped. */
const applyAndReport = (c: Ctx, e: Env, binary: string, cand: Candidate, ops: Ops | undefined) =>
  Effect.gen(function* () {
    const target = cand.version
    const res = yield* Effect.result(apply(cand, binary, ops ?? {}))
    const err = Result.isFailure(res) ? res.failure : undefined
    yield* e.audit.upgrade("audit.upgrade-applied", Version, target, cand.sha256, applyOutcome(err))
    if (err !== undefined) {
      if (err instanceof SmokeFailed) {
        for (const line of GOING_BACK) c.error`${line}`
        c.error`If that will not run: ${rollbackLine(binary)}`
      }
      return yield* Effect.fail(err)
    }
    c.info`Now running ${target}.`
    if (ops === undefined) c.info`No gateway was running here. To start one: local-base start`
    for (const line of GOING_BACK) c.info`${line}`
    c.info`If that will not run: ${rollbackLine(binary)}`
    return { current: Version, target, signedBy: cand.keyId, rolledBack: false, changed: true }
  }).pipe(Effect.uninterruptible, ignoringHangup)

const runUpgradeInstall = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const badWait = inputf(`wait: expected a number of seconds from 0 to ${MAX_WAIT}`)
    const wait = yield* c.int("wait").pipe(Effect.mapError(() => badWait))
    if (wait !== undefined && (wait < 0 || wait > MAX_WAIT)) return yield* badWait
    if (wait !== undefined && c.bool("force")) return yield* inputf("give --wait or --force, not both")
    if (!releaseBuild()) {
      return yield* commandError(
        `This is a development build (${Version}), not a release, so there is nothing to upgrade from. Nothing was changed.`
      )
    }
    const binary = yield* installedBinary
    yield* checkReplaceable(binary)
    const { state, ops } = yield* gatewayOps({ ...e, store: storeOf(e) }, binary, (line) => c.info`${line}`)

    // Which release, before asking anything of the gateway.
    const src = yield* defaultSource
    let tag = c.string("version")
    if (tag === "") tag = (yield* latest(src, "")).tag
    if (!compare("0.0.0", tag).known) return yield* inputf(`version: ${quoted(tag)} is not a release, such as v1.2.3`)
    const target = tag.replace(/^v/, "")
    const data: Record<string, unknown> = { current: Version, target }
    const { proceed, kind } = decideVersion(Version, target, c.bool("allow-downgrade"))
    if (kind === "same") {
      c.info`This is up to date: ${Version}.`
      data["changed"] = false
      if (state === "down" && ops?.start !== undefined) {
        c.info`The gateway's service is on, but no gateway is running.`
        yield* ops.start
      }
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
    if (Result.isSuccess(free) && free.success !== undefined && free.success < NEEDED_BYTES) {
      return yield* commandError(`There is not enough room beside ${binary} for the download. Nothing was changed.`)
    }

    const untilIdle = Effect.gen(function* () {
      if (state !== "managed" || c.bool("force")) return
      const target = { store: storeOf(e), audit: e.audit }
      yield* waitGatewayIdle(target, yield* provenGatewayURL(e.root), (wait ?? 0) * 1000, (line) => c.error`${line}`)
    })
    yield* untilIdle

    c.info`Downloading and verifying ${tag}...`
    const { goos, goarch } = thisPlatform()
    return yield* Effect.acquireUseRelease(
      prepare(src, { tag, goos, goarch, dir: dirname(binary), keys: trustedKeys(), run: runVersion }).pipe(
        Effect.interruptible,
        Effect.mapError((err) =>
          err instanceof UpgradeError ? commandError(`${err.message}. Nothing was changed.`) : err
        )
      ),
      (cand) =>
        Effect.gen(function* () {
          let plan = `This replaces ${binary} (${Version} to ${target}) and keeps the old one for rollback.`
          if (state === "down") plan += " It starts the gateway, whose service is on, and runs smoke."
          if (state === "managed") {
            plan += " It stops the gateway, restarts it through the service manager, and runs smoke."
          }
          c.info`${plan}`
          yield* confirm(c, "upgrade changes the installed binary. Re-run with --yes to confirm.")
          // Asked again: work may have started during the download.
          yield* untilIdle
          return yield* applyAndReport(c, e, binary, cand, ops)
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
    const binary = yield* installedBinary
    if (!existsSync(binary + PREVIOUS_SUFFIX)) {
      return yield* commandError("There is no previous version to go back to. Nothing was changed.")
    }
    const { ops } = yield* gatewayOps({ ...e, store: storeOf(e) }, binary, (line) => c.info`${line}`)
    // What it goes back to, for the record, if the file will say.
    const v = yield* Effect.result(runVersion(binary + PREVIOUS_SUFFIX))
    const to = Result.isSuccess(v) ? versionForAudit(v.success) : "unknown"
    return yield* Effect.gen(function* () {
      const done = yield* Effect.result(rollback(binary, ops ?? {}))
      if (Result.isFailure(done)) {
        yield* e.audit.upgrade("audit.upgrade-rolled-back", Version, to, "", "failed")
        return yield* Effect.fail(done.failure)
      }
      yield* e.audit.upgrade("audit.upgrade-rolled-back", Version, to, "", "rolled-back")
      c.info`Back on the previous version. To undo this: local-base upgrade rollback`
      return { rolledBack: true }
    }).pipe(Effect.uninterruptible, ignoringHangup)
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
  run: (c) => (c.bool("check") ? runUpgradeCheck(c) : withEnv(runUpgradeInstall)(c)),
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
