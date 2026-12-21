// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/auth/local_test.go, write_errors_test.go, and the local sessions of
 * background_writes_test.go.
 */
import { describe, expect, test } from "bun:test"
import {
  consumeLocalLink,
  createLocalSession,
  deleteLocalSession,
  findLocalSession,
  issueLocalLink,
  LOCAL_ABSOLUTE_TTL_MS,
  LOCAL_IDLE_TTL_MS,
  LOCAL_LINK_TTL_MS,
  listLocalSessions,
  localRequest,
  MAX_LOCAL_SESSIONS,
  revokeAllLocal,
  revokeAllSessions,
  revokeLocalSession
} from "../../src/auth/local.ts"
import { magicIssuer } from "../../src/auth/issuers.ts"
import { PROXY_HEADERS } from "../../src/auth/loopback.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import {
  clearMagicLinks,
  consumeMagicLink,
  createSession,
  deleteSession,
  findSession,
  hashToken,
  inviteUser,
  issueMagicLink,
  listUsers,
  randomToken,
  replaceUserRoles,
  revokeMagicLink,
  SESSION_TOUCH_EVERY_MS
} from "../../src/auth/users.ts"
import type { AuthRequest } from "../../src/auth/web.ts"
import type { Store } from "../../src/store/handle.ts"
import { close, run } from "../store/helpers.ts"
import { attempt, count, failTableWrites, logged, setup, sqlExec, TEST_ORIGIN, testStore } from "./helpers.ts"

setup()

const one = async (st: Store, q: string): Promise<unknown> =>
  (await run(st.sql.unsafe<Record<string, unknown>>(q).values))[0]?.[0]

describe("local links", () => {
  test("single use", async () => {
    const st = await testStore()
    const token = await run(issueLocalLink(st.sql))
    expect(await run(consumeLocalLink(st.sql, randomToken(32)))).toBe(false)
    expect(await run(consumeLocalLink(st.sql, token))).toBe(true)
    expect(await run(consumeLocalLink(st.sql, token))).toBe(false)
  })

  test("expires", async () => {
    const st = await testStore()
    const token = await run(issueLocalLink(st.sql))
    expect(await count(st, `SELECT expires_at - created_at FROM local_login_links`)).toBe(LOCAL_LINK_TTL_MS)
    await sqlExec(st, `UPDATE local_login_links SET expires_at = ?`, Date.now() - 1000)
    expect(await run(consumeLocalLink(st.sql, token))).toBe(false)
  })

  test("hashed at rest", async () => {
    const st = await testStore()
    const link = await run(issueLocalLink(st.sql))
    const { token } = await run(createLocalSession(st))
    expect(await one(st, `SELECT token_hash FROM local_login_links`)).toBe(hashToken(link))
    expect(await one(st, `SELECT token_hash FROM local_sessions`)).toBe(hashToken(token))
  })

  test("a new link replaces an unused one", async () => {
    const st = await testStore()
    const first = await run(issueLocalLink(st.sql))
    const second = await run(issueLocalLink(st.sql))
    expect(await run(consumeLocalLink(st.sql, first))).toBe(false)
    expect(await run(consumeLocalLink(st.sql, second))).toBe(true)
  })
})

describe("local sessions", () => {
  test("lifetime", async () => {
    const st = await testStore()
    let { token, id } = await run(createLocalSession(st))
    expect((await run(findLocalSession(st, token)))?.id).toBe(id)
    const now = Date.now()
    await sqlExec(
      st,
      `UPDATE local_sessions SET last_seen_at = ?, absolute_expires_at = ?`,
      now - 7_200_000,
      now + 3_600_000
    )
    const touched = await run(findLocalSession(st, token))
    expect(touched).toBeDefined()
    expect(touched!.expiresAt).toBeLessThanOrEqual(now + 3_600_000)
    await sqlExec(st, `UPDATE local_sessions SET idle_expires_at = ?`, now - 1)
    expect(await run(findLocalSession(st, token))).toBeUndefined()
    ;({ token, id } = await run(createLocalSession(st)))
    await sqlExec(st, `UPDATE local_sessions SET absolute_expires_at = ?`, now - 1)
    expect(await run(findLocalSession(st, token))).toBeUndefined()
    expect([LOCAL_IDLE_TTL_MS, LOCAL_ABSOLUTE_TTL_MS]).toEqual([12 * 3_600_000, 7 * 24 * 3_600_000])
  })

  test("capped and revoked", async () => {
    const st = await testStore()
    const oldest = (await run(createLocalSession(st))).token
    await sqlExec(st, `UPDATE local_sessions SET last_seen_at = 1`)
    const tokens: Array<string> = []
    for (let i = 0; i < MAX_LOCAL_SESSIONS; i++) tokens.push((await run(createLocalSession(st))).token)
    const list = await run(listLocalSessions(st.sql))
    expect(list.length).toBe(MAX_LOCAL_SESSIONS)
    expect(await run(findLocalSession(st, oldest))).toBeUndefined()
    expect(await run(revokeLocalSession(st.sql, list[0]!.id))).toBe(true)
    expect(await run(revokeLocalSession(st.sql, "no-such-id"))).toBe(false)
    const link = await run(issueLocalLink(st.sql))
    expect(await run(revokeAllLocal(st.sql))).toBe(MAX_LOCAL_SESSIONS - 1)
    expect(await run(consumeLocalLink(st.sql, link))).toBe(false)
    expect(await run(findLocalSession(st, tokens[1]!))).toBeUndefined()
  })

  test("the local request rule", () => {
    const loop = { address: "127.0.0.1", port: 2273 }
    const req = (
      mod: Partial<AuthRequest> = {},
      local: AuthRequest["localAddr"] | null = loop,
      headers: Record<string, string> = {}
    ): AuthRequest => ({
      method: "GET",
      url: "/app",
      host: "127.0.0.1:2273",
      headers: new Headers(headers),
      remoteAddr: "127.0.0.1:50000",
      localAddr: local ?? undefined,
      ...mod
    })
    expect(localRequest(req())).toBe(true)
    expect(localRequest(req({ host: "localhost:2273" }))).toBe(true)
    expect(localRequest(req({ remoteAddr: "[::1]:50000", host: "[::1]:2273" }, { address: "::1", port: 2273 }))).toBe(
      true
    )
    const refused: Record<string, AuthRequest> = {
      "remote socket": req({ remoteAddr: "192.168.1.9:50000" }),
      "listener wide": req({}, { address: "192.168.1.5", port: 2273 }),
      "no listener": req({}, null),
      "public host": req({ host: "localbase.example.com" }),
      "rebinding host": req({ host: "attacker.example:2273" }),
      "another port": req({ host: "127.0.0.1:9999" }),
      "no port": req({ host: "127.0.0.1" })
    }
    for (const h of PROXY_HEADERS) refused[h] = req({}, loop, { [h]: "1.2.3.4" })
    for (const [name, r] of Object.entries(refused)) expect([name, localRequest(r)]).toEqual([name, false])
  })

  test("a failed sign-out is reported", async () => {
    const st = await testStore()
    const { token } = await run(createLocalSession(st))
    expect((await attempt(deleteLocalSession(st.sql, token))).ok).toBe(true)
    await close(st)
    expect((await attempt(deleteLocalSession(st.sql, token))).ok).toBe(false)
  })

  test("a failed touch is logged, and the session stands", async () => {
    const st = await testStore()
    const { token } = await run(createLocalSession(st))
    await sqlExec(st, `UPDATE local_sessions SET last_seen_at = ?`, Date.now() - 2 * SESSION_TOUCH_EVERY_MS)
    await failTableWrites(st, "UPDATE", "local_sessions")
    const { value, logs } = await logged(findLocalSession(st, token))
    expect(value).toBeDefined()
    expect(logs).toContain("store.session-touch-write-failed")
  })

  test("a failed tidy is logged", async () => {
    const st = await testStore()
    const { token } = await run(createLocalSession(st))
    await sqlExec(st, `UPDATE local_sessions SET idle_expires_at = 1`)
    await failTableWrites(st, "DELETE", "local_sessions")
    const found = await logged(findLocalSession(st, token))
    expect(found.value).toBeUndefined()
    expect(found.logs).toContain("store.session-tidy-write-failed")
    expect((await logged(createLocalSession(st))).logs).toContain("store.session-tidy-write-failed")
  })
})

/** Makes SQLite refuse an operation on a table, so a write fails on demand. */
const failWrites = (st: Store, table: string, op: string) =>
  sqlExec(
    st,
    `CREATE TRIGGER fail_${table} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
  )

const invited = async (): Promise<Store> => {
  const st = await testStore()
  await run(
    applyPolicy(st, {
      roles: [
        { name: "chat", description: "Chat", permissions: ["inference:chat", "access:manage"] },
        { name: "view", description: "View", permissions: ["models:read"] }
      ],
      bindings: [binding({ kind: "subject", role: "chat", issuer: "https://id.example.com", subject: "owner" })],
      defaultRole: undefined
    })
  )
  await run(inviteUser(st, "friend@example.com", ["chat"], magicIssuer(TEST_ORIGIN)))
  return st
}

describe("write errors", () => {
  test("a magic link not used up does not sign in", async () => {
    const st = await invited()
    const { token } = await run(issueMagicLink(st, "friend@example.com", magicIssuer(TEST_ORIGIN)))
    expect(token).not.toBe("")
    await failWrites(st, "auth_magic_link_tokens", "DELETE")
    expect((await attempt(consumeMagicLink(st, token, "https://i"))).ok).toBe(false)
  })

  test("replacing roles reports a failed delete", async () => {
    const st = await invited()
    await failWrites(st, "auth_user_roles", "DELETE")
    expect((await attempt(replaceUserRoles(st, "friend@example.com", ["view"]))).ok).toBe(false)
    const list = await run(listUsers(st))
    expect(list.map((u) => u.roles.join(","))).toEqual(["chat"])
  })

  test("deleting a session reports failure", async () => {
    const st = await testStore()
    const token = await run(createSession(st, "owner", { issuer: "https://i", subject: "s", verifiedEmail: "" }))
    await failWrites(st, "auth_browser_sessions", "DELETE")
    expect((await attempt(deleteSession(st, token))).ok).toBe(false)
  })

  test("revoking and clearing magic links report failure", async () => {
    const st = await invited()
    const { token } = await run(issueMagicLink(st, "friend@example.com", magicIssuer(TEST_ORIGIN)))
    await failWrites(st, "auth_magic_link_tokens", "DELETE")
    expect((await attempt(revokeMagicLink(st, token))).ok).toBe(false)
    expect((await attempt(clearMagicLinks(st))).ok).toBe(false)
  })

  test("revoking all sessions", async () => {
    const st = await testStore()
    const id = { issuer: "https://i", subject: "s", verifiedEmail: "" }
    const token = await run(createSession(st, "owner", id))
    const local = (await run(createLocalSession(st))).token
    expect(await run(revokeAllSessions(st.sql))).toBe(2)
    expect(await run(findSession(st, token, new Set(["https://i"])))).toBeUndefined()
    expect(await run(findLocalSession(st, local))).toBeUndefined()
    await run(createSession(st, "owner", id))
    await failWrites(st, "auth_browser_sessions", "DELETE")
    expect((await attempt(revokeAllSessions(st.sql))).ok).toBe(false)
  })
})
