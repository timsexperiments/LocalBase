// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Opening the listener, and what is said once it is open. */
import { Effect } from "effect"
import { make as makeAudit } from "../audit/audit.ts"
import { firstRunLink } from "../auth/start.ts"
import { openFileLimit } from "../gateway/filelimit.ts"
import { listen } from "../gateway/listener.ts"
import type { Server } from "../gateway/server.ts"
import { capForFileLimit, type ConnLimits, DefaultConnLimits } from "../netlimit/netlimit.ts"
import { noAuthListener } from "../netguard/noauth.ts"
import type { Root } from "../root/root.ts"
import { MAX_CONNECTIONS_KEY, MAX_CONNECTIONS_PER_IP_KEY } from "../store/settings.ts"
import type { Store } from "../store/handle.ts"
import { BadInput, type ServeOptions } from "./options.ts"

/** The connection caps: the one asked for, else the saved value, else the default, fitted under the file limit. */
export const connectionLimits = (
  asked: { readonly global?: number | undefined; readonly perIp?: number | undefined },
  saved: (key: string) => Effect.Effect<string | undefined, unknown>,
  fileLimit: number | undefined
): Effect.Effect<ConnLimits> =>
  Effect.gen(function* () {
    const resolve = (n: number | undefined, key: string, fallback: number) =>
      n !== undefined
        ? Effect.succeed(n)
        : saved(key).pipe(
            Effect.map((v) => (v !== undefined && /^[+-]?\d+$/.test(v) && Number(v) >= 0 ? Number(v) : fallback)),
            Effect.orElseSucceed(() => fallback)
          )
    let global = yield* resolve(asked.global, MAX_CONNECTIONS_KEY, DefaultConnLimits.global)
    const perIp = yield* resolve(asked.perIp, MAX_CONNECTIONS_PER_IP_KEY, DefaultConnLimits.perIp)
    if (fileLimit !== undefined) global = capForFileLimit(global, fileLimit)
    return { global, perIp }
  })

/** Serves the gateway behind the connection caps. Under --no-auth, only a loopback listener stays open. */
export const openListener = Effect.fn("gateway.listen")(function* (
  server: Server,
  options: ServeOptions,
  address: { readonly host: string; readonly port: number },
  store: Store,
  noAuth: boolean
) {
  const connLimits = yield* connectionLimits(
    { global: options.maxConnections, perIp: options.maxConnectionsPerIp },
    (key) => store.setting(key),
    openFileLimit()
  )
  const listening = yield* listen(server, { ...address, connLimits })
  const refused = noAuth ? noAuthListener(listening.bound) : undefined
  if (refused !== undefined) {
    yield* listening.shutdown(0)
    return yield* new BadInput({ message: refused.message })
  }
  return listening
})

/** A service-managed gateway never prints a link, since its captured stderr must never hold one. */
export const firstRunLinkAllowed = (noAuth: boolean, browserEnabled: boolean, serviceToken: string): boolean =>
  !noAuth && !browserEnabled && serviceToken === ""

/** The first-run sign-in link ("" when none could be shown). One that was issued is audited either way. */
export const issueFirstRunLink = Effect.fn("gateway.firstRunLink")(function* (
  store: Store,
  root: Root,
  address: string
) {
  const link = yield* Effect.result(firstRunLink(store, address))
  const linkId =
    link._tag === "Success"
      ? link.success.linkId
      : link.failure._tag === "FirstRunRecordError"
        ? link.failure.linkId
        : ""
  if (linkId !== "") yield* makeAudit(root).localLinkIssued(linkId, false)
  return link._tag === "Success" ? link.success.url : ""
})
