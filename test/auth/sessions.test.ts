// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Browser sessions, local sessions and local sign-in links. */
import { describe, expect, test } from "bun:test"
import type { Effect } from "effect"
import {
  consumeLocalLink,
  createLocalSession,
  deleteLocalSession,
  findLocalSession,
  issueLocalLink,
  listLocalSessions,
  LOCAL_ABSOLUTE_TTL_MS,
  LOCAL_IDLE_TTL_MS,
  LOCAL_LINK_TTL_MS,
  LOCAL_ONCE_PATH,
  localLinkId,
  localRequest,
  MAX_LOCAL_SESSIONS,
  revokeAllLocal,
  revokeAllSessions,
  revokeLocalSession
} from "../../src/auth/local.ts"
import { loopbackHost } from "../../src/auth/loopback.ts"
import { firstRunLink, localLinkBase, localLinkURL, NotLoopbackError } from "../../src/auth/start.ts"
import {
  createSession,
  deleteSession,
  findSession,
  hashToken,
  randomToken,
  SESSION_IDLE_TTL_MS,
  SESSION_TOUCH_EVERY_MS,
  signedIn
} from "../../src/auth/users.ts"
import type { AuthRequest } from "../../src/auth/web.ts"
import type { Store } from "../../src/store/handle.ts"
import { addToolServer, toolServers } from "../../src/store/tools.ts"
import { run } from "../store/helpers.ts"
import {
  attempt,
  capture,
  count,
  identity,
  ISSUER,
  outcome,
  refuseWrites,
  setup,
  sqlExec,
  testStore,
  value
} from "./helpers.ts"
import { oidcBrowser, login, sessionOf, whoIs } from "./idp.ts"

setup()

const issuers = new Set([ISSUER])
const someone = identity(ISSUER, "s", "someone@example.com")

interface SessionKind {
  readonly name: string
  readonly table: string
  readonly idleTtl: number
  readonly create: (st: Store) => Promise<string>
  readonly find: (st: Store, token: string) => Effect.Effect<unknown, unknown>
  readonly remove: (st: Store, token: string) => Effect.Effect<unknown, { readonly _tag: string }>
}

const kinds: Array<SessionKind> = [
  {
    name: "a browser session",
    table: "auth_browser_sessions",
    idleTtl: SESSION_IDLE_TTL_MS,
    create: (st) => run(createSession(st, "owner", someone)),
    find: (st, token) => findSession(st, token, issuers),
    remove: deleteSession
  },
  {
    name: "a local session",
    table: "local_sessions",
    idleTtl: LOCAL_IDLE_TTL_MS,
    create: async (st) => (await run(createLocalSession(st))).token,
    find: findLocalSession,
    remove: (st, token) => deleteLocalSession(st.sql, token)
  }
]

describe.each(kinds)("$name", ({ table, idleTtl, create, find, remove }) => {
  const started = async () => {
    const st = await testStore()
    return { st, token: await create(st) }
  }

  test("is found by its token, of which only the hash is stored, until it is deleted", async () => {
    const { st, token } = await started()
    expect(await value(st, `SELECT token_hash FROM ${table}`)).toBe(hashToken(token))
    expect(await run(find(st, token))).toBeDefined()
    expect(await run(find(st, randomToken(32)))).toBeUndefined()
    await run(remove(st, token))
    expect(await run(find(st, token))).toBeUndefined()
  })

  test.each(["idle_expires_at", "absolute_expires_at"])("ends at its %s", async (column) => {
    const { st, token } = await started()
    await sqlExec(st, `UPDATE ${table} SET ${column} = ?`, Date.now() - 1)
    expect(await run(find(st, token))).toBeUndefined()
    expect(await count(st, `SELECT COUNT(*) FROM ${table}`)).toBe(0)
  })

  test("use puts off its idle end only", async () => {
    const { st, token } = await started()
    const now = Date.now()
    const absolute = now + 3_600_000
    await sqlExec(
      st,
      `UPDATE ${table} SET last_seen_at = ?, idle_expires_at = ?, absolute_expires_at = ?`,
      now - 2 * SESSION_TOUCH_EVERY_MS,
      now + 60_000,
      absolute
    )
    expect(await run(find(st, token))).toBeDefined()
    expect(await count(st, `SELECT idle_expires_at FROM ${table}`)).toBeGreaterThanOrEqual(now + idleTtl)
    expect(await count(st, `SELECT absolute_expires_at FROM ${table}`)).toBe(absolute)
  })

  test("a write that fails is logged when it only tidies, and reported when it signs out", async () => {
    const { st, token } = await started()
    const log = capture()
    await sqlExec(st, `UPDATE ${table} SET last_seen_at = ?`, Date.now() - 2 * SESSION_TOUCH_EVERY_MS)
    await refuseWrites(st, "UPDATE", table)
    expect(await log.runner(find(st, token))).toBeDefined()
    expect(log.events("store.session-touch-write-failed").length).toBe(1)
    await sqlExec(st, `DROP TRIGGER refused_${table}`)
    await refuseWrites(st, "DELETE", table)
    expect(await outcome(remove(st, token))).not.toBe("ok")
    await sqlExec(st, `UPDATE ${table} SET idle_expires_at = 1`)
    expect(await log.runner(find(st, token))).toBeUndefined()
    expect(log.events("store.session-tidy-write-failed").length).toBe(1)
  })
})

describe("browser sessions", () => {
  test("end when their provider is no longer configured, and are refused when sent twice", async () => {
    const { b, f } = await oidcBrowser()
    const cookie = sessionOf(await login(b, f))
    expect((await whoIs(b, cookie)).identity).toBeDefined()
    expect((await whoIs(b, cookie, cookie)).identity).toBeUndefined()
    await sqlExec(b.store, `UPDATE auth_browser_sessions SET issuer = 'https://gone.example.com'`)
    expect((await whoIs(b, cookie)).identity).toBeUndefined()
  })

  test("signedIn lists each person once, latest first, while a session lives", async () => {
    const st = await testStore()
    for (const who of ["a", "b", "a"])
      await run(createSession(st, "browser:" + who, identity(ISSUER, who, who + "@example.org")))
    await sqlExec(st, `UPDATE auth_browser_sessions SET last_seen_at = 5000 WHERE owner_id = 'browser:b'`)
    expect((await run(signedIn(st))).map((s) => s.email)).toEqual(["a@example.org", "b@example.org"])
    await sqlExec(st, `UPDATE auth_browser_sessions SET idle_expires_at = 1 WHERE owner_id = 'browser:a'`)
    expect((await run(signedIn(st))).map((s) => s.email)).toEqual(["b@example.org"])
  })
})

describe("local sessions", () => {
  test("last at most seven days, and show the nearer end", async () => {
    const st = await testStore()
    const { token } = await run(createLocalSession(st))
    expect(LOCAL_ABSOLUTE_TTL_MS).toBe(7 * 24 * 3_600_000)
    const end = Date.now() + 1000
    await sqlExec(st, `UPDATE local_sessions SET absolute_expires_at = ?`, end)
    expect((await run(findLocalSession(st, token)))?.expiresAt).toBe(end)
  })

  test("are capped, dropping the least recently used, and revoked by id or all at once", async () => {
    const st = await testStore()
    const oldest = (await run(createLocalSession(st))).token
    await sqlExec(st, `UPDATE local_sessions SET last_seen_at = 1`)
    for (let i = 0; i < MAX_LOCAL_SESSIONS; i++) await run(createLocalSession(st))
    const list = await run(listLocalSessions(st.sql))
    expect(list.length).toBe(MAX_LOCAL_SESSIONS)
    expect(await run(findLocalSession(st, oldest))).toBeUndefined()
    expect(await run(revokeLocalSession(st.sql, list[0]!.id))).toBe(true)
    expect(await run(revokeLocalSession(st.sql, "no-such-id"))).toBe(false)
    const link = await run(issueLocalLink(st.sql))
    expect(await run(revokeAllLocal(st.sql))).toBe(MAX_LOCAL_SESSIONS - 1)
    expect(await run(consumeLocalLink(st.sql, link))).toBe(false)
  })

  test("a sign-in gives a person's tool servers the address they have now, and goes on if it can't", async () => {
    const st = await testStore()
    const server = { name: "N", address: "https://n.example/", ownNetwork: false, header: "", secret: "" }
    for (const [id, email] of [
      ["owner", "someone@example.com"],
      ["other", "other@example.com"]
    ] as const)
      await run(
        addToolServer(st.sql, { id, issuer: ISSUER, subject: id, email }, id, server, { tools: [], leftOut: 0 })
      )
    const kept = async (id: string) => (await run(toolServers(st.sql, id)))[0]!.email
    await run(createSession(st, "owner", identity(ISSUER, "s", "Renamed@Example.com")))
    expect([await kept("owner"), await kept("other")]).toEqual(["renamed@example.com", "other@example.com"])
    await refuseWrites(st, "UPDATE", "tool_servers")
    const token = await run(createSession(st, "owner", someone))
    expect(await run(findSession(st, token, issuers))).toBeDefined()
  })

  test("revokeAllSessions ends both kinds, or reports that it could not", async () => {
    const st = await testStore()
    const token = await run(createSession(st, "owner", someone))
    const local = (await run(createLocalSession(st))).token
    expect(await run(revokeAllSessions(st.sql))).toBe(2)
    expect(await run(findSession(st, token, issuers))).toBeUndefined()
    expect(await run(findLocalSession(st, local))).toBeUndefined()
    await run(createSession(st, "owner", someone))
    await refuseWrites(st, "DELETE", "auth_browser_sessions")
    expect(await outcome(revokeAllSessions(st.sql))).not.toBe("ok")
  })
})

describe("local links", () => {
  test("work once, are stored hashed, and a new one replaces an unused one", async () => {
    const st = await testStore()
    const first = await run(issueLocalLink(st.sql))
    const second = await run(issueLocalLink(st.sql))
    expect(await value(st, `SELECT token_hash FROM local_login_links`)).toBe(hashToken(second))
    const consume = (token: string) => run(consumeLocalLink(st.sql, token))
    expect([await consume(first), await consume(second), await consume(second)]).toEqual([false, true, false])
  })

  test("expire", async () => {
    const st = await testStore()
    const token = await run(issueLocalLink(st.sql))
    expect(await count(st, `SELECT expires_at - created_at FROM local_login_links`)).toBe(LOCAL_LINK_TTL_MS)
    await sqlExec(st, `UPDATE local_login_links SET expires_at = ?`, Date.now() - 1000)
    expect(await run(consumeLocalLink(st.sql, token))).toBe(false)
  })

  test.each([
    ["127.0.0.1:2273", "http://127.0.0.1:2273"],
    ["0.0.0.0:2273", "http://127.0.0.1:2273"],
    ["[::]:2273", "http://127.0.0.1:2273"],
    ["localhost:2273", "http://localhost:2273"],
    ["[::1]:2273", "http://[::1]:2273"]
  ])("a gateway on %s links to %s", (address, want) => {
    expect(localLinkBase(address)).toBe(want)
  })

  test("a gateway off loopback gives none", async () => {
    expect(localLinkBase("192.168.1.5:2273")).toBeInstanceOf(NotLoopbackError)
    expect((await attempt(localLinkURL(await testStore(), "192.168.1.5:2273"))).ok).toBe(false)
  })

  test("the first-run link works, and is shown once", async () => {
    const st = await testStore()
    const { url, linkId } = await run(firstRunLink(st, "0.0.0.0:2273"))
    const [page, token = ""] = url.split("#")
    expect(page).toBe("http://127.0.0.1:2273" + LOCAL_ONCE_PATH)
    expect(linkId).toBe(localLinkId(token))
    expect(await run(consumeLocalLink(st.sql, token))).toBe(true)
    expect(await run(firstRunLink(st, "0.0.0.0:2273"))).toEqual({ url: "", linkId: "" })
  })
})

describe("what counts as this machine", () => {
  const loopback = { address: "127.0.0.1", port: 2273 }
  const local: AuthRequest = {
    method: "GET",
    url: "/app",
    host: "127.0.0.1:2273",
    headers: new Headers(),
    remoteAddr: "127.0.0.1:50000",
    localAddr: loopback
  }
  test.each<[string, Partial<AuthRequest>, boolean]>([
    ["loopback", {}, true],
    ["localhost", { host: "localhost:2273" }, true],
    [
      "IPv6 loopback",
      { remoteAddr: "[::1]:50000", host: "[::1]:2273", localAddr: { address: "::1", port: 2273 } },
      true
    ],
    ["a remote socket", { remoteAddr: "192.168.1.9:50000" }, false],
    ["a listener on the network", { localAddr: { address: "192.168.1.5", port: 2273 } }, false],
    ["no listener", { localAddr: undefined }, false],
    ["a public host", { host: "localbase.example.com" }, false],
    ["a rebinding host", { host: "attacker.example:2273" }, false],
    ["another port", { host: "127.0.0.1:9999" }, false],
    ["no port", { host: "127.0.0.1" }, false],
    ...[
      "Forwarded",
      "X-Forwarded-For",
      "X-Forwarded-Server",
      "X-Real-Ip",
      "Via",
      "Cdn-Loop",
      "Cf-Connecting-Ip",
      "Cf-Visitor",
      "True-Client-Ip",
      "Tailscale-User-Login"
    ].map((h): [string, Partial<AuthRequest>, boolean] => [
      `the proxy header ${h}`,
      { headers: new Headers({ [h]: "1.2.3.4" }) },
      false
    ])
  ])("a request with %s", (_, change, want) => {
    expect(localRequest({ ...local, ...change })).toBe(want)
  })

  test.each([
    ["127.0.0.1", true],
    ["127.9.9.9:1", true],
    ["LOCALHOST:2273", true],
    ["localhost.", true],
    ["[::1]:2273", true],
    ["::1", true],
    ["", false],
    ["localhost.evil.example", false],
    ["127.0.0.1.evil.example:2273", false],
    ["foo.localhost", false],
    ["0.0.0.0", false],
    ["192.168.1.9:2273", false],
    ["[::]:2273", false]
  ])("the host %p is loopback: %p", (host, want) => {
    expect(loopbackHost(host)).toBe(want)
  })
})
