// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/start_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import { registration } from "../../src/auth/access.ts"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { LOCAL_ONCE_PATH, localLinkId } from "../../src/auth/local.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import {
  FIRST_RUN_SHOWN_KEY,
  firstRunLink,
  localLinkBase,
  localLinkURL,
  nameBindingIssuers,
  NotLoopbackError
} from "../../src/auth/start.ts"
import { inviteUser } from "../../src/auth/users.ts"
import type { Store } from "../../src/store/handle.ts"
import { run } from "../store/helpers.ts"
import { attempt, setup, TEST_ORIGIN, testStore } from "./helpers.ts"

setup()

/** What an effect logs, each line "LEVEL event count msg". */
const logLines = async (e: Effect.Effect<unknown, unknown>): Promise<Array<string>> => {
  const lines: Array<string> = []
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    const a = fiber.getRef(References.CurrentLogAnnotations)
    const msg = Array.isArray(message) ? message.join(" ") : String(message)
    lines.push(`${logLevel.toUpperCase()} ${String(a["event"])} ${String(a["count"] ?? 0)} ${msg}`)
  })
  await run(e.pipe(Effect.provide(Logger.layer([logger]))))
  return lines
}

const direct = (...issuers: ReadonlyArray<string>) => ({
  origin: TEST_ORIGIN,
  permissions: [],
  provider: {
    kind: "direct",
    teamDomain: "",
    audience: "",
    registrations: issuers.map((issuer, i) =>
      registration({
        kind: "oidc",
        id: "p" + String.fromCharCode(97 + i),
        name: "P",
        issuer,
        clientId: "cid",
        clientAuthentication: { kind: "none", clientSecret: "" }
      })
    )
  }
})

const oldRows = async (st: Store) => {
  await run(
    applyPolicy(st, {
      roles: [
        { name: "owner", description: "", permissions: [...PERMISSIONS] },
        { name: "chat", description: "", permissions: ["inference:chat"] }
      ],
      bindings: [
        binding({ kind: "email", role: "owner", email: "owner@example.com" }),
        binding({ kind: "email-domain", role: "chat", domain: "example.com" })
      ],
      defaultRole: undefined
    })
  )
  await run(inviteUser(st, "pending@example.com", ["chat"], ""))
}

describe("nameBindingIssuers says what it did", () => {
  test("one provider", async () => {
    const st = await testStore()
    await oldRows(st)
    expect(await logLines(nameBindingIssuers(st, direct("https://a.example.com")))).toEqual([
      "INFO auth.issuers-adopted 3 Email bindings and invitations now name their sign-in provider."
    ])
  })

  test("two providers", async () => {
    const st = await testStore()
    await oldRows(st)
    const tail =
      "are not bound to a sign-in provider, so they grant nothing. Run: local-base access bindings adopt --issuer <issuer>"
    expect(await logLines(nameBindingIssuers(st, direct("https://a.example.com", "https://b.example.com")))).toEqual([
      `WARN auth.bindings-unbound 1 1 email bindings ${tail}`,
      `WARN auth.bindings-unbound 1 1 domain bindings ${tail}`,
      `WARN auth.bindings-unbound 1 1 invitations ${tail}`
    ])
  })

  test("no provider", async () => {
    const st = await testStore()
    await oldRows(st)
    expect(await logLines(nameBindingIssuers(st, undefined))).toEqual([])
  })
})

describe("local links at start", () => {
  test("localLinkBase", () => {
    for (const [addr, want] of [
      ["127.0.0.1:2273", "http://127.0.0.1:2273"],
      ["0.0.0.0:2273", "http://127.0.0.1:2273"],
      ["[::]:2273", "http://127.0.0.1:2273"],
      ["localhost:2273", "http://localhost:2273"],
      ["[::1]:2273", "http://[::1]:2273"]
    ] as const)
      expect([addr, localLinkBase(addr)]).toEqual([addr, want])
    expect(localLinkBase("192.168.1.5:2273")).toBeInstanceOf(NotLoopbackError)
  })

  test("localLinkURL", async () => {
    const st = await testStore()
    const { url, linkId } = await run(localLinkURL(st, "0.0.0.0:2273"))
    const prefix = "http://127.0.0.1:2273" + LOCAL_ONCE_PATH + "#"
    expect(url.startsWith(prefix)).toBe(true)
    const token = url.slice(prefix.length)
    expect(token).not.toBe("")
    expect(linkId).toBe(localLinkId(token))
    expect((await attempt(localLinkURL(st, "192.168.1.5:2273"))).ok).toBe(false)
  })

  test("the first-run link is shown once", async () => {
    const st = await testStore()
    const { url, linkId } = await run(firstRunLink(st, "127.0.0.1:2273"))
    const prefix = "http://127.0.0.1:2273" + LOCAL_ONCE_PATH + "#"
    expect(url.startsWith(prefix)).toBe(true)
    expect(linkId).toBe(localLinkId(url.slice(prefix.length)))
    expect(await run(st.setting(FIRST_RUN_SHOWN_KEY))).toBeDefined()
    expect(await run(firstRunLink(st, "127.0.0.1:2273"))).toEqual({ url: "", linkId: "" })
  })
})
