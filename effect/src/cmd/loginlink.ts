// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `access login-link` and `access sessions` (cmd/localbase/loginlink.go). gatewayListen,
 * firstRunLoginLink and printLoginLink, which other commands use too, are in shared.ts.
 */
import { Effect } from "effect"
import { loadAccess } from "../auth/access.ts"
import {
  listLocalSessions,
  LOCAL_LINK_TTL_MS,
  revokeAllLocal,
  revokeAllSessions,
  revokeLocalSession
} from "../auth/local.ts"
import { localLinkURL } from "../auth/start.ts"
import { inputf } from "../cli/cli.ts"
import { rfc3339 } from "../gateway/admin/models/placement.ts"
import { goStruct } from "../obs/json.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { gatewayListen, printLoginLink } from "./shared.ts"

/** Issues a one-time local sign-in link for addr, and records it. */
export const issueLoginLink = (e: Env, addr: string, forced: boolean) =>
  Effect.gen(function* () {
    const { url, linkId } = yield* localLinkURL(storeOf(e), addr)
    yield* e.audit.localLinkIssued(linkId, forced)
    return url
  })

export const loginLinkCommand = (): Cmd => ({
  name: "login-link",
  summary: "Print a one-time browser sign-in link for this computer",
  options: [
    { name: "force", bool: true, help: "Issue one even though an identity provider is configured" },
    { name: "revoke", bool: true, help: "End every local session and unused link instead" }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      if (c.bool("revoke")) {
        const n = yield* revokeAllLocal(storeOf(e).sql)
        yield* e.audit.localSessionsRevoked(n)
        c.info`Ended ${n} local sessions and any unused link.`
        return { revoked: n }
      }
      const access = yield* loadAccess(e.root.dir)
      const forced = c.bool("force")
      if (access !== undefined && !forced) {
        return yield* inputf(
          "An identity provider is configured, so sign in through it. A local link grants every permission, without the provider or its policy; pass --force if you mean that."
        )
      }
      const { addr, running } = yield* gatewayListen(e)
      const link = yield* issueLoginLink(e, addr, forced)
      printLoginLink(c, link)
      if (!running) c.info`The gateway is not running. Start it first: local-base start`
      return { url: link, expiresInSeconds: LOCAL_LINK_TTL_MS / 1000, gatewayRunning: running }
    })
  )
})

export const localSessionsCommand = (): Cmd => ({
  name: "sessions",
  summary: "List and end local browser sessions",
  sub: [
    {
      name: "list",
      summary: "List local browser sessions",
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const list = yield* listLocalSessions(storeOf(e).sql)
          if (list.length === 0) c.info`No local sessions.`
          for (const s of list) {
            c.info`${s.id}  last used ${rfc3339(s.lastSeenAt)}  expires ${rfc3339(s.expiresAt)}`
          }
          return {
            sessions: list.map((s) =>
              goStruct({ id: s.id, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt })
            )
          }
        })
      )
    },
    {
      name: "revoke",
      summary: "End one local browser session, or every session",
      usage: "[<id>]",
      maxArgs: 1,
      idArg: true,
      options: [
        {
          name: "all",
          bool: true,
          help: "End every browser session, local or through a provider, and unused sign-in links"
        }
      ],
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          if (c.bool("all") === (c.args.length === 1)) return yield* inputf("Give a session id, or --all.")
          if (c.bool("all")) {
            const n = yield* revokeAllSessions(storeOf(e).sql)
            yield* e.audit.sessionsRevoked(n)
            c.info`Ended ${n} sessions.`
            return { revoked: n }
          }
          const id = c.args[0] ?? ""
          const found = yield* revokeLocalSession(storeOf(e).sql, id)
          if (!found) return yield* commandError("No local session with that id.")
          yield* e.audit.localSessionRevoked(id)
          c.info`Ended the session.`
          return { revoked: 1 }
        })
      )
    }
  ]
})
