// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `start`, `stop`, `restart` and `status`. */
import { Effect, Result } from "effect"
import { basename, join } from "node:path"
import { loadAccess } from "../auth/access.ts"
import type { Ctx } from "../cli/cli.ts"
import * as lease from "../lease/lease.ts"
import { struct } from "../shared/json.ts"
import { whileWaiting } from "../shared/waiting.ts"
import { describeOutage, type LogOutage } from "../obs/sink.ts"
import { Manager } from "../service/manager.ts"
import type { Inspection } from "../service/status.ts"
import { type Cmd, sayIfInstalled, shownPath, withEnv } from "./common.ts"
import { changeConfig, type Env } from "./env.ts"
import { reportBrowserAccess } from "./doctor.ts"
import { askGateway, gatewayDefaultModel } from "./gateway.ts"
import { firstRunLoginLink, printLoginLink } from "./shared.ts"
import { commandError } from "./errors.ts"
import { isObject } from "../shared/guards.ts"
import { joinHostPort } from "../shared/address.ts"

const printStatus = (c: Ctx, inn: Inspection): void => {
  const s = inn.service
  const g = inn.gateway
  c.info`Service: ${s.state} (${s.manager})`
  const mgr = s.managerAvailable ? (s.managerState ?? "unknown") : "unavailable"
  c.info`Manager: ${mgr}`
  c.info`Definition: ${s.definitionInstalled ? "installed" : "not installed"} (${s.definitionPath})`
  let proc = "not running"
  if (s.pid !== null) {
    proc = `pid ${s.pid}`
    if (s.uptimeSeconds !== null) proc += `, uptime ${s.uptimeSeconds}s`
  }
  c.info`Process: ${proc}`
  c.info`Restarts: ${s.restartCount === null ? "unavailable" : String(s.restartCount)}`
  c.info`Gateway: ${g.state !== "ready" ? `${g.state} (${g.detail ?? ""})` : g.state}`
}

const asOutage = (v: unknown): LogOutage | undefined => {
  if (!isObject(v)) return undefined
  const str = (k: string) => (typeof v[k] === "string" ? v[k] : "")
  const num = (k: string) => (typeof v[k] === "number" ? v[k] : 0)
  return struct({
    log: str("log"),
    path: str("path"),
    sizeBytes: num("sizeBytes"),
    reason: str("reason"),
    since: str("since"),
    dropped: num("dropped"),
    ...(num("onStderr") !== 0 ? { onStderr: num("onStderr") } : {})
  })
}

/**
 * Says which logs the running gateway can't rotate or write. Only that gateway knows, so with none
 * running there is nothing to report.
 */
export const reportLogOutages = (c: Ctx, e: Env): Effect.Effect<Array<LogOutage>> =>
  Effect.gen(function* () {
    const body = yield* askGateway(e, "/_localbase/instance")
    if (body === undefined) return []
    const list = body["logOutages"]
    if (list !== undefined && list !== null && !Array.isArray(list)) return []
    const outages = (Array.isArray(list) ? list : []).map(asOutage).filter((o): o is LogOutage => o !== undefined)
    for (const out of outages) c.info`Log problem: ${describeOutage(out, new Date())}`
    return outages
  })

/** The fit-aware default, when a list is configured and the gateway is ready. */
const reportDefaultModel = (c: Ctx, e: Env, inn: Inspection) =>
  Effect.gen(function* () {
    if ((e.config.defaultLlms?.length ?? 0) < 2 || inn.gateway.state !== "ready") return undefined
    const def = yield* gatewayDefaultModel(e)
    if (def !== undefined) {
      c.info`Default chat model: ${def.modelId}${def.reason === undefined ? "" : ` (${def.reason})`}`
    }
    return def
  })

/** The status output, with the log outages and the effective default chat model when there are any. */
const statusJSON = (c: Ctx, e: Env, inn: Inspection) =>
  Effect.gen(function* () {
    const logOutages = yield* reportLogOutages(c, e)
    const defaultChatModel = yield* reportDefaultModel(c, e, inn)
    return struct({
      ...inspectionJSON(inn),
      ...(defaultChatModel === undefined ? {} : { defaultChatModel }),
      ...(logOutages.length === 0 ? {} : { logOutages })
    })
  })

const inspectionJSON = ({ service, gateway }: Inspection) =>
  struct({ service: struct({ ...service }), gateway: struct({ ...gateway }) })

const INSTALL_MISSING = { name: "install-missing", bool: true, help: "Allow the service to download selected models" }

/** A gateway that is going to start answers well within this. */
const READY_WAIT_MS = 10_000

/** Where a gateway that exits before its log opens says why. */
const startupOutput = ({ manager, definitionPath, root }: Inspection["service"]): string => {
  if (manager === "systemd-user") return `journalctl --user -n 20 -u ${basename(definitionPath)}`
  if (manager === "launchd") return `tail ${shownPath(join(root, "logs", "service-stderr.log"))}`
  return "local-base logs --level error"
}

const managed = (restart: boolean) =>
  withEnv((c, e) =>
    Effect.gen(function* () {
      const installMissing = c.bool("install-missing")
      if (installMissing && !e.config.installMissingModels) {
        yield* changeConfig(e, (saved) => {
          saved.installMissingModels = true
          return Result.succeed(undefined)
        })
      }
      if (restart) yield* sayIfInstalled(c, e.root.dir, "This restarts the installed LocalBase service.")
      const manager = yield* Manager.make
      yield* e.audit.serviceChange(
        restart ? "restarted" : "started",
        whileWaiting(
          (line) => c.error`${line}`,
          "the service to " + (restart ? "restart" : "start"),
          manager.start(e.root, restart, installMissing)
        )
      )
      yield* Effect.ignore(manager.waitReady(e.root, READY_WAIT_MS))
      const inn = yield* manager.inspect(e.root, true)
      if (inn.service.state !== "running" && inn.service.state !== "starting") {
        return yield* commandError(
          `LocalBase service manager reported ${inn.service.state} after ${restart ? "restart" : "start"}. To see why: ${startupOutput(inn.service)}`
        )
      }
      c.info`${restart ? "Restarted" : "Started"} LocalBase service with ${inn.service.manager}.`
      printStatus(c, inn)
      if (inn.gateway.state !== "ready")
        c.info`The gateway hasn't answered yet. To see why: ${startupOutput(inn.service)}`
      if (inn.service.manager === "systemd-user" && !(yield* manager.lingers())) {
        c.info`This service stops when you sign out, and starts when you sign in. To keep it running, and start it at boot: loginctl enable-linger`
      }
      if (inn.gateway.state === "ready" && !c.global.json) {
        const access = yield* Effect.result(loadAccess(e.root.dir))
        if (Result.isSuccess(access) && access.success === undefined) {
          printLoginLink(c, yield* firstRunLoginLink(e, joinHostPort(e.config.gatewayHost, e.config.gatewayPort)))
        }
      }
      return yield* statusJSON(c, e, inn)
    })
  )

export const serviceCommands = (): Array<Cmd> => [
  {
    name: "start",
    summary: "Install, enable, and start the LocalBase user service",
    options: [INSTALL_MISSING],
    run: managed(false)
  },
  {
    name: "stop",
    summary: "Stop and disable the LocalBase user service",
    run: withEnv((c, e) =>
      Effect.gen(function* () {
        yield* sayIfInstalled(c, e.root.dir, "This stops the installed LocalBase service.")
        const manager = yield* Manager.make
        const stopped = yield* e.audit.serviceChange(
          "stopped",
          whileWaiting((line) => c.error`${line}`, "the service to stop", manager.stop(e.root))
        )
        c.info`Stopped and disabled LocalBase service managed by ${stopped.service.manager}.`
        return inspectionJSON(stopped)
      })
    )
  },
  {
    name: "restart",
    summary: "Refresh, enable, and restart the LocalBase user service",
    options: [INSTALL_MISSING],
    run: managed(true)
  },
  {
    name: "status",
    summary: "Show LocalBase service and gateway readiness",
    run: withEnv((c, e) =>
      Effect.gen(function* () {
        const manager = yield* Manager.make
        const inn = yield* lease.withOperation(e.root.dir, "status", manager.inspect(e.root, false))
        printStatus(c, inn)
        yield* reportBrowserAccess(c, e)
        return yield* statusJSON(c, e, inn)
      })
    )
  }
]
