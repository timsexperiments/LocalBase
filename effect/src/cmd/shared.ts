// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Helpers this unit's commands use from Go files that belong to other command units: loginlink.go
 * (printLoginLink, firstRunLoginLink, gatewayListen) and access.go (noManagerWarning). Those units' commands use them from here.
 */
import { Effect } from "effect"
import { loadAccess } from "../auth/access.ts"
import { LOCAL_LINK_TTL_MS } from "../auth/local.ts"
import { loadGuard } from "../auth/guard.ts"
import { firstRunLink, FirstRunRecordError } from "../auth/start.ts"
import type { Ctx } from "../cli/cli.ts"
import { verifiedOwnerState } from "../service/status.ts"
import { type Env, storeOf } from "./env.ts"

/** host:port as Go's net.JoinHostPort writes it. */
export const joinHostPort = (host: string, port: number): string =>
  host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`

/** The running gateway's address, else the configured one (Go's gatewayListen). */
export const gatewayListen = (e: Env): Effect.Effect<{ readonly addr: string; readonly running: boolean }> =>
  Effect.gen(function* () {
    const v = yield* Effect.result(verifiedOwnerState(e.root))
    if (
      v._tag === "Success" &&
      v.success.state === "active" &&
      v.success.owner !== undefined &&
      v.success.owner.port > 0
    ) {
      return { addr: joinHostPort(v.success.owner.host, v.success.owner.port), running: true }
    }
    return { addr: joinHostPort(e.config.gatewayHost, e.config.gatewayPort), running: false }
  })

/**
 * The link shown once on a root where browser access is not configured (auth.firstRunLink); "" when
 * it was already shown or none can be used here.
 */
export const firstRunLoginLink = (e: Env, addr: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const r = yield* Effect.result(firstRunLink(storeOf(e), addr))
    if (r._tag === "Success") {
      if (r.success.linkId !== "") yield* e.audit.localLinkIssued(r.success.linkId, false)
      return r.success.url
    }
    if (r.failure instanceof FirstRunRecordError) yield* e.audit.localLinkIssued(r.failure.linkId, false)
    return ""
  })

/** Prints a sign-in link for a person, when there is one. */
export const printLoginLink = (c: Ctx, link: string): void => {
  if (link === "") return
  c.info`\nSign in from a browser on this computer. This link works once, within ${Math.floor(LOCAL_LINK_TTL_MS / 60_000)} minutes:\n\n  ${link}\n`
  c.info`It does not work from a phone or another computer; those need an identity provider: local-base access --help`
}

/** Whether anyone can manage access: an active person, binding or API key with access:manage. */
export const hasManager = (e: Env): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const cfg = yield* Effect.result(loadAccess(e.root.dir))
    if (cfg._tag === "Failure" || e.store === undefined) return false
    const g = yield* Effect.result(loadGuard(e.store, cfg.success))
    return g._tag === "Success" && g.success.hasManager()
  })

/**
 * Remembers whether anyone could manage access; the effect it returns warns when nobody can any more.
 */
export const noManagerWarning = (c: Ctx, e: Env): Effect.Effect<Effect.Effect<void>> =>
  Effect.map(hasManager(e), (before) =>
    Effect.gen(function* () {
      if (before && !(yield* hasManager(e))) {
        c.error`Warning: nobody can manage access now: no active person, binding or API key has access:manage. This command is the recovery path; restore it with \`local-base access users roles\`, \`local-base access policy apply\` or \`local-base keys create --scopes access:manage\`.`
      }
    })
  )
