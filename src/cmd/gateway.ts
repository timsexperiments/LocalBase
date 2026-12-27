// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What commands ask of the gateway running on their root, and the changes they make through it. */
import { Effect, Option } from "effect"
import type { Ctx } from "../cli/cli.ts"
import * as instance from "../instance/instance.ts"
import type { Owner } from "../root/lock.ts"
import * as root from "../root/root.ts"
import { isObject } from "../shared/guards.ts"
import { struct } from "../shared/json.ts"
import type { Env } from "./env.ts"
import { commandError } from "./errors.ts"

/** How long a question that only adds to a command's answer may take. */
const ASK_TIMEOUT_MS = 2000

/** The object the running gateway answers with; undefined when none runs, or it doesn't say. */
export const askGateway = (
  e: Env,
  route: string,
  query?: instance.Query
): Effect.Effect<Record<string, unknown> | undefined> =>
  Effect.gen(function* () {
    const { client } = yield* instance.dial(e.root)
    if (client === undefined) return undefined
    const answer = yield* client.get(route, query, { timeoutMs: ASK_TIMEOUT_MS })
    return answer.status === 200 ? answer.object() : undefined
  }).pipe(Effect.option, Effect.map(Option.getOrUndefined))

/** The running gateway's client, undefined when none runs; fails when that can't be told. */
const runningGateway = (e: Env) =>
  Effect.gen(function* () {
    const { client, state, detail } = yield* instance.dial(e.root)
    if (client !== undefined || state === "missing" || state === "stale") return client
    return yield* commandError(
      `Cannot tell whether a gateway is running on this root: ${detail === "" ? "its lock could not be read" : detail}. Nothing changed.`
    )
  })

/**
 * Makes a change without going behind a running gateway's back: through the gateway when one runs, and
 * directly in the database only when none has the root.
 */
export const writeThroughGateway = <E, R>(
  e: Env,
  route: string,
  body: Record<string, unknown>,
  direct: Effect.Effect<Record<string, unknown>, E, R>
) =>
  Effect.gen(function* () {
    const client = yield* runningGateway(e)
    if (client === undefined) {
      const written: Record<string, unknown> = yield* direct
      return { ...written, via: "database" }
    }
    const stopIt = yield* stopGatewayAdvice(e.root.dir, client.owner)
    const answer = yield* client
      .post(route, body)
      .pipe(Effect.mapError(() => commandError("A gateway is running on this root, but it did not answer." + stopIt)))
    const changed = answer.status === 200 ? answer.object() : undefined
    if (changed === undefined) {
      return yield* commandError(
        `The gateway running on this root did not accept the change (HTTP ${answer.status}). It may be an older build, or not reachable from this computer's loopback address.${stopIt}`
      )
    }
    const { object: _, ...out } = changed
    return { ...out, via: "gateway" }
  })

/**
 * How to stop the gateway for a change that needs it stopped, and to get it back: stopping the service
 * also disables it. A gateway started with serve isn't the service, and `stop` refuses it.
 */
export const stopGatewayAdvice = (rootDir: string, owner: Owner | undefined): Effect.Effect<string> =>
  Effect.map(root.defaultRootNote(rootDir), (note) => {
    const start = " Nothing changed." + note
    if (owner !== undefined && owner.serviceId === "") {
      return (
        start +
        " Try again, or stop the gateway where it is running, with Ctrl-C or by ending that process. The service commands don't control it."
      )
    }
    const q = root.shellQuote(rootDir)
    return `${start} Try again, or stop the gateway first: local-base --root ${q} stop. That also disables the service, until you run: local-base --root ${q} start`
  })

/** Stops an install the running gateway is doing, and returns its operation. */
export const cancelGatewayInstall = (e: Env, modelId: string) =>
  Effect.gen(function* () {
    const client = yield* runningGateway(e)
    if (client === undefined) {
      return yield* commandError(
        "No gateway is running on this root, so it isn't installing anything. An install started with local-base models install stops with Ctrl-C in its terminal."
      )
    }
    const answer = yield* client
      .post("/_localbase/model-management", { action: "cancel", modelId })
      .pipe(
        Effect.mapError(() =>
          commandError("A gateway is running on this root, but it did not answer. Nothing changed. Try again.")
        )
      )
    const { status } = answer
    const body = answer.object()
    if ((status === 200 || status === 202) && body !== undefined) return body
    const error = body?.["error"]
    if ((status === 409 || status === 400) && isObject(error) && typeof error["message"] === "string") {
      return yield* commandError(error["message"])
    }
    return yield* commandError(
      `The gateway running on this root did not accept this (HTTP ${status}). It may be an older version: run local-base restart.`
    )
  })

/** Has a running gateway take up the catalog and configuration just saved, or says how to do it. */
export const refreshGateway = (c: Ctx, r: root.Root) =>
  Effect.gen(function* () {
    const { client, state } = yield* instance.dial(r)
    if (client === undefined) return state === "missing" || state === "stale"
    return (yield* client.post("/_localbase/model-management", { action: "refresh" })).status === 200
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.map((refreshed) => {
      if (refreshed) return
      c.error`Saved. The running gateway did not take up this change: run local-base restart to apply it.`
    })
  )

/** The running gateway's default chat model. */
interface GatewayDefault {
  readonly modelId: string
  readonly preferredModelId: string
  readonly reason?: string
  readonly defaults: ReadonlyArray<string> | null
}

export const gatewayDefaultModel = (e: Env): Effect.Effect<GatewayDefault | undefined> =>
  Effect.map(askGateway(e, "/_localbase/default-model"), (body) => {
    const { modelId, preferredModelId, reason, defaults } = body ?? {}
    if (typeof modelId !== "string" || modelId === "") return undefined
    return struct({
      modelId,
      preferredModelId: typeof preferredModelId === "string" ? preferredModelId : "",
      ...(typeof reason === "string" && reason !== "" ? { reason } : {}),
      defaults: Array.isArray(defaults) ? defaults.filter((x): x is string => typeof x === "string") : null
    })
  })
