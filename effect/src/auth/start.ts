// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What serve does with access at start (internal/auth/start.go). */
import { Data, Effect } from "effect"
import type { Store } from "../store/handle.ts"
import type { BrowserAccess } from "./access.ts"
import { adoptBindingIssuers, countUnbound, issuersOf } from "./issuers.ts"
import { issueLocalLink, LOCAL_ONCE_PATH, localLinkId } from "./local.ts"
import { loopbackHost } from "./loopback.ts"
import { ipIsUnspecified, parseIP } from "./web.ts"
import { joinHostPort, splitHostPort } from "../shared/address.ts"

/**
 * Gives older email bindings and invitations their sign-in provider when only one could be meant
 * (DESIGN §13.6, item 5b), and says what is left. It never stops a start: what names no provider grants
 * nothing, and the host commands still work.
 */
export const nameBindingIssuers = Effect.fn("auth.nameBindingIssuers")(function* (
  st: Store,
  access: BrowserAccess | undefined
) {
  const adopted = yield* Effect.result(adoptBindingIssuers(st, access))
  if (adopted._tag === "Failure") {
    yield* Effect.logError(
      "Naming the sign-in provider on older bindings failed; they grant nothing until it is done."
    ).pipe(Effect.annotateLogs({ event: "auth.issuers-adopt-failed", error: String(adopted.failure.message) }))
  } else if (adopted.success > 0) {
    yield* Effect.logInfo("Email bindings and invitations now name their sign-in provider.").pipe(
      Effect.annotateLogs({ event: "auth.issuers-adopted", count: adopted.success })
    )
  }
  const left = yield* Effect.result(countUnbound(st.sql))
  // With no provider, nobody can sign in and there is nothing to choose.
  if (left._tag === "Failure" || issuersOf(access).length === 0) return
  for (const [kind, what, count] of [
    ["email", "email bindings", left.success.emails],
    ["email-domain", "domain bindings", left.success.domains],
    ["invitation", "invitations", left.success.invitations]
  ] as const) {
    if (count > 0)
      yield* Effect.logWarning(
        `${count} ${what} are not bound to a sign-in provider, so they grant nothing. Run: local-base access bindings adopt --issuer <issuer>`
      ).pipe(Effect.annotateLogs({ event: "auth.bindings-unbound", kind, count }))
  }
})

/** Records that the first-run link was shown on this root. */
export const FIRST_RUN_SHOWN_KEY = "access.first-run-link-shown"

/** The gateway listens where a sign-in link could not be used. */
export class NotLoopbackError extends Data.TaggedError("NotLoopbackError")<{ readonly message: string }> {}

/**
 * Where a link can be redeemed: the listen address, with a wildcard read as 127.0.0.1. A gateway with no
 * loopback listener cannot redeem one.
 */
export const localLinkBase = (hostport: string): string | NotLoopbackError => {
  const split = splitHostPort(hostport)
  if (split === undefined) return new NotLoopbackError({ message: `address ${hostport}: missing port in address` })
  let host = split.host
  const ip = parseIP(host)
  if (host === "" || (ip !== undefined && ipIsUnspecified(ip))) host = "127.0.0.1"
  else if (!loopbackHost(host))
    return new NotLoopbackError({
      message: `the gateway listens on ${host}, not on this computer's loopback address, so a sign-in link could not be used. Set up an identity provider instead: local-base access --help`
    })
  return "http://" + joinHostPort(host, split.port)
}

/**
 * Issues a one-time local sign-in link and returns where it is redeemed, from the gateway's listen
 * address addr, with the link's id for the caller's audit line (never the token).
 */
export const localLinkURL = Effect.fn("auth.localLinkURL")(function* (st: Store, addr: string) {
  const base = localLinkBase(addr)
  if (base instanceof NotLoopbackError) return yield* base
  const token = yield* issueLocalLink(st.sql)
  return { url: base + LOCAL_ONCE_PATH + "#" + token, linkId: localLinkId(token) }
})

/**
 * Issues the sign-in link shown once on a root where browser access is not configured, and records that
 * it was shown: url "" when it was shown before. linkId is the issued link's id, for the caller's audit
 * line, whenever one was issued; when recording that it was shown then fails, the failure carries it.
 */
export const firstRunLink = Effect.fn("auth.firstRunLink")(function* (st: Store, addr: string) {
  if ((yield* st.setting(FIRST_RUN_SHOWN_KEY)) !== undefined) return { url: "", linkId: "" }
  const link = yield* localLinkURL(st, addr)
  yield* st
    .setSetting(FIRST_RUN_SHOWN_KEY, new Date().toISOString().replace(/\.\d{3}Z$/, "Z"))
    .pipe(Effect.mapError((cause) => new FirstRunRecordError({ linkId: link.linkId, cause })))
  return link
})

/** The first-run link was issued, but recording that it was shown failed. */
export class FirstRunRecordError extends Data.TaggedError("FirstRunRecordError")<{
  readonly linkId: string
  readonly cause: unknown
}> {}
