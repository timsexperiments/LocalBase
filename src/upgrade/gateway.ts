// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The gateway an upgrade works under: whether it can be restarted, how busy it is, and its stop, start and smoke. */
import { Context, Effect } from "effect"
import type { Log } from "../audit/audit.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { dial } from "../instance/instance.ts"
import { installedModels } from "../library/installed.ts"
import { makeFetch } from "../localhttp/localhttp.ts"
import type { Root } from "../root/root.ts"
import { backendPorts, portListening } from "../runtime/ports.ts"
import { Manager, waitStopped } from "../service/manager.ts"
import { installedInvocation } from "../service/service.ts"
import { verifiedOwnerState } from "../service/status.ts"
import { errorText } from "../shared/errors.ts"
import { whileWaiting } from "../shared/waiting.ts"
import type { Config, Store } from "../store/store.ts"
import { classifyGateway, type GatewayFacts, readActivity, waitIdle } from "./decide.ts"
import { type Ops, UpgradeError } from "./upgrade.ts"

/** The root an upgrade works on. */
export interface Target {
  readonly root: Root
  readonly config: Config
  readonly catalog: Catalog
  readonly store: Store
  readonly audit: Log
}

/** Whether the default chat model, which smoke sends a request to, is installed. */
const canSmoke = ({ root, catalog, store, config }: Target) =>
  Effect.map(installedModels(root, catalog, store, ["llm"]), (installed) =>
    installed.some((model) => model.complete && model.id === config.active["llm"])
  )

/** Tells the person one line. */
type Say = (line: string) => void

/** How long a restarted gateway gets to answer ready. */
export const ReadyWait: Context.Reference<number> = Context.Reference<number>("localbase/upgrade/ReadyWait", {
  defaultValue: () => 90_000
})

const failed = (message: string) => new UpgradeError({ message })

/**
 * Where the running gateway answers, proven to be this root's. The wait sends it a temporary key, so
 * an owner record that names something else (a reused PID, another listener on the port) gets
 * nothing. It is checked again here, though gatewayFacts already proved it: time has passed, and the
 * owner may be gone or changed.
 */
export const provenGatewayURL = (root: Root) =>
  Effect.gen(function* () {
    const { client, detail } = yield* dial(root)
    if (client !== undefined) return client.base
    const why = detail === "" ? "its lock could not be read" : detail
    return yield* failed(`Cannot tell whether a gateway is running on this root: ${why}. Nothing was changed.`)
  })

/** Asks the running gateway how busy it is, with the key it is given. */
export const gatewayActivity = (base: string, raw: string) =>
  Effect.tryPromise({
    // The key goes to the gateway alone: no proxy, no redirect.
    try: (signal) =>
      makeFetch(5000)(base + "/_localbase/host", { headers: { Authorization: "Bearer " + raw }, signal }),
    catch: (e) => failed(errorText(e))
  }).pipe(
    Effect.flatMap((res) => Effect.promise(() => readActivity(res))),
    Effect.flatMap((a) => (a instanceof UpgradeError ? Effect.fail(a) : Effect.succeed(a)))
  )

/**
 * Waits for the running gateway's work to finish (waitIdle), asking with one temporary key for the
 * whole wait: created once, and deleted once at the end, each audited.
 */
export const waitGatewayIdle = (
  target: { readonly store: Store; readonly audit: Log },
  base: string,
  limitMs: number,
  warn: Say,
  sleep?: Effect.Effect<void>
) =>
  Effect.gen(function* () {
    const { key, raw, end } = yield* target.audit
      .temporaryKey(target.store.sql, "local-base upgrade (temporary)", ["models:read"], "upgrade")
      .pipe(
        Effect.mapError((e) =>
          failed(
            `Could not ask the gateway how busy it is: ${errorText(e)}. Nothing was changed. --force goes ahead anyway.`
          )
        )
      )
    const deleteKey = Effect.catch(end, (e) =>
      Effect.sync(() =>
        warn(
          `Could not delete the temporary key ${key.id}: ${errorText(e)}. It can only list models and it expires in a day. To remove it now: local-base keys revoke ${key.id}`
        )
      )
    )
    return yield* waitIdle(gatewayActivity(base, raw), limitMs, sleep).pipe(Effect.ensuring(deleteKey))
  })

/** Runs the installed binary, which after a swap is the new one. */
const runSelf = (binary: string, root: Root, command: string) =>
  Effect.tryPromise({
    try: async () => {
      const p = Bun.spawn([binary, "--root", root.dir, command], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        // Ctrl-C goes to the whole process group, and must not stop a restart half way.
        detached: true
      })
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited
      ])
      return { output: (out + err).trim(), code }
    },
    catch: (e) => failed(`${command}: ${errorText(e)}: `)
  }).pipe(
    Effect.flatMap(({ output, code }) =>
      code === 0
        ? Effect.void
        : Effect.fail(
            failed(
              `${command}: exit status ${code}: ${Buffer.from(output.replaceAll("\n", "; ")).subarray(-800).toString()}`
            )
          )
    )
  )

/** Stops and restarts through the service manager, confirming the backends' ports are free. */
export const managedOps = (target: Target, binary: string, args: ReadonlyArray<string>, say: Say) => {
  const { root, config, audit } = target
  return Effect.map(Manager.make, (manager): Ops => ({
    stop: Effect.gen(function* () {
      say("Stopping the gateway...")
      yield* audit.serviceChange(
        "stopped",
        whileWaiting(say, "the gateway to stop", manager.pause(root)),
        ["purpose", "upgrade"],
        ["disabled", false]
      )
      yield* waitStopped(root, backendPorts(config, args), portListening, 15_000)
    }),
    start: Effect.gen(function* () {
      say("Restarting through the service manager...")
      yield* whileWaiting(say, "the gateway to restart", runSelf(binary, root, "restart"))
      // restart returns once the manager has taken it, which can be before the gateway listens.
      // Smoke would then fail on a release that is fine, and a gateway that never comes up has to
      // roll back.
      yield* manager
        .waitReady(root, yield* ReadyWait)
        .pipe(Effect.mapError((e) => failed(`the gateway did not become ready: ${errorText(e)}`)))
    }),
    smoke: Effect.gen(function* () {
      if (!(yield* canSmoke(target))) {
        say("The gateway is ready. Smoke was skipped, because the default chat model isn't installed.")
        return
      }
      say("Running smoke...")
      yield* runSelf(binary, root, "smoke")
    })
  }))
}

/** What runs on this root, proven, and the arguments its service runs with. */
export const gatewayFacts = (root: Root, binary: string) =>
  Effect.gen(function* () {
    // Proven, not only alive: whether the gateway is managed comes from its owner record, and the
    // upgrade sends what it learns here a key (provenGatewayURL).
    const { state, owner, detail } = yield* verifiedOwnerState(root)
    const facts: GatewayFacts = {
      lockState: state,
      lockDetail: detail,
      binary,
      ownerManaged: state === "active" && owner !== undefined && owner.serviceId !== ""
    }
    const invocation = installedInvocation(root.dir)
    if (state !== "active" && invocation === undefined) return { facts, args: [] }
    const manager = yield* Manager.make
    const inspected = yield* Effect.option(manager.inspect(root, false))
    const service = inspected._tag === "Some" ? inspected.value.service : undefined
    return {
      facts: {
        ...facts,
        definitionInstalled: service?.definitionInstalled === true,
        enabled: service?.enabled === true,
        reachable: service?.managerAvailable === true,
        serviceProgram: invocation?.program ?? ""
      },
      args: invocation?.arguments ?? []
    }
  })

/**
 * What runs on this root, and the steps that restart it around a swap, or none when there is nothing to
 * restart. Fails when it can't be restarted safely.
 */
export const gatewayOps = (target: Target, binary: string, say: Say) =>
  Effect.gen(function* () {
    const { facts, args } = yield* gatewayFacts(target.root, binary)
    const state = classifyGateway(facts)
    if (state instanceof UpgradeError) return yield* state
    return { state, ops: state === "none" ? undefined : yield* managedOps(target, binary, args, say) }
  })
