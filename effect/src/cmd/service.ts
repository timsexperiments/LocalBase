// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `start`, `stop`, `restart` and `status` (cmd/localbase/service.go). */
import { Effect } from "effect"
import { loadAccess } from "../auth/access.ts"
import type { Ctx } from "../cli/cli.ts"
import * as instance from "../instance/instance.ts"
import * as lease from "../lease/lease.ts"
import { goStruct } from "../obs/json.ts"
import { describeOutage, type LogOutage } from "../obs/sink.ts"
import { Manager } from "../service/manager.ts"
import type { Inspection } from "../service/status.ts"
import { type Cmd, sayIfInstalled } from "./common.ts"
import { type Env, openEnv, save } from "./env.ts"
import { openSignIn, unboundBindings } from "./doctor.ts"
import { firstRunLoginLink, joinHostPort, printLoginLink } from "./shared.ts"
import { cloneConfig } from "../store/config.ts"
import { commandError } from "./errors.ts"

/** An inspection as Go marshals it: its structs' fields in order, empty optional ones left out. */
export const inspectionJSON = (inn: Inspection): Record<string, unknown> => {
  const s = inn.service
  const g = inn.gateway
  return goStruct({
    service: goStruct({
      manager: s.manager,
      serviceId: s.serviceId,
      root: s.root,
      definitionPath: s.definitionPath,
      definitionInstalled: s.definitionInstalled,
      enabled: s.enabled,
      state: s.state,
      managerAvailable: s.managerAvailable,
      managerState: s.managerState,
      pid: s.pid,
      uptimeSeconds: s.uptimeSeconds,
      restartCount: s.restartCount,
      ...(s.baseUrl !== undefined && s.baseUrl !== "" ? { baseUrl: s.baseUrl } : {})
    }),
    gateway: goStruct({
      state: g.state,
      ...(g.url !== undefined && g.url !== "" ? { url: g.url } : {}),
      ...(g.detail !== undefined && g.detail !== "" ? { detail: g.detail } : {}),
      ...(g.health !== undefined && g.health !== null ? { health: g.health } : {})
    })
  })
}

export const printStatus = (c: Ctx, inn: Inspection): void => {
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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** A LogOutage as Go's struct marshals it. */
const outageJSON = (o: LogOutage): LogOutage =>
  goStruct({
    log: o.log,
    path: o.path,
    sizeBytes: o.sizeBytes,
    reason: o.reason,
    since: o.since,
    dropped: o.dropped,
    ...(o.onStderr !== undefined && o.onStderr !== 0 ? { onStderr: o.onStderr } : {})
  })

const asOutage = (v: unknown): LogOutage | undefined => {
  if (!isRecord(v)) return undefined
  const str = (k: string) => (typeof v[k] === "string" ? v[k] : "")
  const num = (k: string) => (typeof v[k] === "number" ? v[k] : 0)
  return {
    log: str("log"),
    path: str("path"),
    sizeBytes: num("sizeBytes"),
    reason: str("reason"),
    since: str("since"),
    dropped: num("dropped"),
    onStderr: num("onStderr")
  }
}

/**
 * Says which logs the running gateway can't rotate or write. Only that gateway knows, so with none
 * running there is nothing to report.
 */
export const reportLogOutages = (c: Ctx, e: Env): Effect.Effect<Array<LogOutage>> =>
  Effect.gen(function* () {
    const d = yield* Effect.result(instance.dial(e.root))
    if (d._tag === "Failure" || d.success.client === undefined) return []
    const a = yield* Effect.result(d.success.client.get("/_localbase/instance", undefined, { timeoutMs: 2000 }))
    if (a._tag === "Failure" || a.success.status !== 200) return []
    let body: unknown
    try {
      body = a.success.decode()
    } catch {
      return []
    }
    if (!isRecord(body)) return []
    const list = body["logOutages"]
    if (list !== undefined && list !== null && !Array.isArray(list)) return []
    const outages = (Array.isArray(list) ? list : []).map(asOutage).filter((o): o is LogOutage => o !== undefined)
    for (const out of outages) c.info`Log problem: ${describeOutage(out, new Date())}`
    return outages.map(outageJSON)
  })

/** The running gateway's default chat model, with its instance token. */
export interface GatewayDefault {
  readonly modelId: string
  readonly preferredModelId: string
  readonly reason?: string
  readonly defaults: ReadonlyArray<string> | null
}

export const gatewayDefaultModel = (e: Env): Effect.Effect<GatewayDefault | undefined> =>
  Effect.gen(function* () {
    const d = yield* Effect.result(instance.dial(e.root))
    if (d._tag === "Failure" || d.success.client === undefined) return undefined
    const a = yield* Effect.result(d.success.client.get("/_localbase/default-model", undefined, { timeoutMs: 2000 }))
    if (a._tag === "Failure" || a.success.status !== 200) return undefined
    let body: unknown
    try {
      body = a.success.decode()
    } catch {
      return undefined
    }
    if (!isRecord(body) || typeof body["modelId"] !== "string" || body["modelId"] === "") return undefined
    const reason = typeof body["reason"] === "string" ? body["reason"] : ""
    const defaults = Array.isArray(body["defaults"])
      ? body["defaults"].filter((x): x is string => typeof x === "string")
      : null
    return goStruct({
      modelId: body["modelId"],
      preferredModelId: typeof body["preferredModelId"] === "string" ? body["preferredModelId"] : "",
      ...(reason !== "" ? { reason } : {}),
      defaults
    })
  })

/** The status output plus the effective default chat model and the log outages, when there are any. */
const withDefault = (
  inn: Inspection,
  def: GatewayDefault | undefined,
  outages: ReadonlyArray<LogOutage>
): Record<string, unknown> => {
  const base = inspectionJSON(inn)
  if (def === undefined && outages.length === 0) return base
  return goStruct({
    ...base,
    ...(def !== undefined ? { defaultChatModel: def } : {}),
    ...(outages.length > 0 ? { logOutages: outages } : {})
  })
}

/** The fit-aware default (DESIGN §18), when a list is configured and the gateway is ready. */
const defaultLine = (c: Ctx, e: Env, inn: Inspection) =>
  Effect.gen(function* () {
    if ((e.config.defaultLlms?.length ?? 0) < 2 || inn.gateway.state !== "ready") return undefined
    const def = yield* gatewayDefaultModel(e)
    if (def !== undefined) {
      let line = "Default chat model: " + def.modelId
      if (def.reason !== undefined && def.reason !== "") line += " (" + def.reason + ")"
      c.info`${line}`
    }
    return def
  })

const INSTALL_MISSING = { name: "install-missing", bool: true, help: "Allow the service to download selected models" }

const managed = (restart: boolean) => (c: Ctx) =>
  Effect.scoped(
    Effect.gen(function* () {
      const e = yield* openEnv(c.global.root, c.stderr)
      if (c.bool("install-missing") && !e.config.installMissingModels) {
        const cfg = cloneConfig(e.config)
        cfg.installMissingModels = true
        yield* save(e, cfg)
      }
      let action = "start"
      let verb = "Started"
      let event = "audit.service-started"
      if (restart) {
        action = "restart"
        verb = "Restarted"
        event = "audit.service-restarted"
        yield* sayIfInstalled(c, e.root.dir, "This restarts the installed LocalBase service.")
      }
      const m = yield* Manager.make
      const started = yield* Effect.result(m.start(e.root, restart, c.bool("install-missing")))
      yield* e.audit.service(event, started._tag === "Failure" ? started.failure : undefined)
      if (started._tag === "Failure") return yield* Effect.fail(started.failure)
      const inn = started.success
      if (inn.service.state !== "running" && inn.service.state !== "starting") {
        return yield* Effect.fail(
          commandError(`LocalBase service manager reported ${inn.service.state} after ${action}.`)
        )
      }
      c.info`${verb} LocalBase service with ${inn.service.manager}.`
      printStatus(c, inn)
      if (inn.gateway.state === "ready" && !c.global.json) {
        const access = yield* Effect.result(loadAccess(e.root.dir))
        if (access._tag === "Success" && access.success === undefined) {
          printLoginLink(c, yield* firstRunLoginLink(e, joinHostPort(e.config.gatewayHost, e.config.gatewayPort)))
        }
      }
      const outages = yield* reportLogOutages(c, e)
      const def = yield* defaultLine(c, e, inn)
      return withDefault(inn, def, outages)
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
    run: (c) =>
      Effect.scoped(
        Effect.gen(function* () {
          const e = yield* openEnv(c.global.root, c.stderr)
          yield* sayIfInstalled(c, e.root.dir, "This stops the installed LocalBase service.")
          const m = yield* Manager.make
          const stopped = yield* Effect.result(m.stop(e.root))
          const err = stopped._tag === "Failure" ? stopped.failure : undefined
          yield* e.audit.service("audit.service-stopped", err, ["disabled", err === undefined])
          if (stopped._tag === "Failure") return yield* Effect.fail(stopped.failure)
          c.info`Stopped and disabled LocalBase service managed by ${stopped.success.service.manager}.`
          return inspectionJSON(stopped.success)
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
    run: (c) =>
      Effect.scoped(
        Effect.gen(function* () {
          const e = yield* openEnv(c.global.root, c.stderr)
          const m = yield* Manager.make
          const inn = yield* lease.withOperation(e.root.dir, "status", m.inspect(e.root, false))
          printStatus(c, inn)
          const left = yield* unboundBindings(e)
          if (left !== undefined && left.total() > 0) c.info`Browser access: ${left.notice()}`
          const open = yield* openSignIn(e)
          if (open !== "") c.info`Browser access: ${open}`
          const outages = yield* reportLogOutages(c, e)
          const def = yield* defaultLine(c, e, inn)
          return withDefault(inn, def, outages)
        })
      )
  }
]
