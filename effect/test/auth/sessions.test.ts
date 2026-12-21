// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/auth/background_writes_test.go (the browser sessions), magic_link_reissue_test.go and
 * magic_issue_errors_test.go: the parts on the store, without a Browser.
 */
import { describe, expect, test } from "bun:test"
import type { Identity } from "../../src/auth/decision.ts"
import { magicIssuer } from "../../src/auth/issuers.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import {
  consumeMagicLink,
  createSession,
  findSession,
  inviteUser,
  issueMagicLink,
  SESSION_TOUCH_EVERY_MS,
  setUserStatus
} from "../../src/auth/users.ts"
import type { Store } from "../../src/store/handle.ts"
import { run } from "../store/helpers.ts"
import { attempt, failTableWrites, logged, setup, sqlExec, TEST_ORIGIN, testStore } from "./helpers.ts"

setup()

describe("session writes that fail are not silent", () => {
  const issuer = "https://idp.example"
  const issuers = new Set([issuer])
  const id: Identity = { issuer, subject: "s", verifiedEmail: "" }

  test("browser touch", async () => {
    const st = await testStore()
    const token = await run(createSession(st, "owner", id))
    await sqlExec(st, `UPDATE auth_browser_sessions SET last_seen_at = ?`, Date.now() - 2 * SESSION_TOUCH_EVERY_MS)
    await failTableWrites(st, "UPDATE", "auth_browser_sessions")
    const { value, logs } = await logged(findSession(st, token, issuers))
    expect(value).toBeDefined()
    expect(logs).toContain("store.session-touch-write-failed")
  })

  test("browser tidy of an expired session", async () => {
    const st = await testStore()
    const token = await run(createSession(st, "owner", id))
    await sqlExec(st, `UPDATE auth_browser_sessions SET idle_expires_at = 1`)
    await failTableWrites(st, "DELETE", "auth_browser_sessions")
    const found = await logged(findSession(st, token, issuers))
    expect(found.value).toBeUndefined()
    expect(found.logs).toContain("store.session-tidy-write-failed")
    const created = await logged(createSession(st, "owner", id))
    expect(created.logs).toContain("store.session-tidy-write-failed")
  })
})

const magic = magicIssuer(TEST_ORIGIN)

/** A store with one address invited to sign in by magic link. */
const invitedByMagicLink = async (): Promise<Store> => {
  const st = await testStore()
  await run(
    applyPolicy(st, {
      roles: [
        { name: "admin", description: "Admin", permissions: ["access:manage"] },
        { name: "chat", description: "Chat", permissions: ["inference:chat"] }
      ],
      bindings: [binding({ kind: "email", role: "admin", email: "owner@example.com", issuer: magic })],
      defaultRole: undefined
    })
  )
  await run(inviteUser(st, "friend@example.com", ["chat"], magic))
  return st
}

/** Makes every pending link as old as by. */
const ageLinks = async (st: Store, byMs: number) => {
  const rows = await run(
    st.sql.unsafe<{ created_at: string; expires_at: string }>(
      `SELECT created_at, expires_at FROM auth_magic_link_tokens`
    )
  )
  const row = rows[0]
  if (row === undefined) throw new Error("no link")
  const back = (s: string) => new Date(Date.parse(s) - byMs).toISOString()
  await sqlExec(
    st,
    `UPDATE auth_magic_link_tokens SET created_at = ?, expires_at = ?`,
    back(row.created_at),
    back(row.expires_at)
  )
}

describe("magic links", () => {
  const email = "friend@example.com"

  test("an unused link is not replaced before it expires", async () => {
    const st = await invitedByMagicLink()
    const first = (await run(issueMagicLink(st, email, magic))).token
    expect(first).not.toBe("")
    await ageLinks(st, 14 * 60_000)
    expect((await run(issueMagicLink(st, email, magic))).token).toBe("")
    expect(await run(consumeMagicLink(st, first, magic))).toBeDefined()
  })

  test("an expired or used link is replaced", async () => {
    const st = await invitedByMagicLink()
    expect((await run(issueMagicLink(st, email, magic))).token).not.toBe("")
    await ageLinks(st, 16 * 60_000)
    const used = (await run(issueMagicLink(st, email, magic))).token
    expect(used).not.toBe("")
    expect(await run(consumeMagicLink(st, used, magic))).toBeDefined()
    expect((await run(issueMagicLink(st, email, magic))).token).not.toBe("")
  })

  test("an address nobody has is not an error", async () => {
    const st = await invitedByMagicLink()
    expect(await run(issueMagicLink(st, "nobody@example.com", magic))).toEqual({ token: "", address: "" })
  })

  test("a database failure is not taken for an address nobody has", async () => {
    const st = await invitedByMagicLink()
    await sqlExec(st, `ALTER TABLE auth_user_emails RENAME TO auth_user_emails_gone`)
    expect((await attempt(issueMagicLink(st, "nobody@example.com", magic))).ok).toBe(false)
  })

  test("a disabled person gets no link", async () => {
    const st = await invitedByMagicLink()
    await run(inviteUser(st, "pal@example.com", ["chat"], magic))
    await run(setUserStatus(st, email, "disabled"))
    expect((await run(issueMagicLink(st, email, magic))).token).toBe("")
    expect((await run(issueMagicLink(st, "pal@example.com", magic))).token).not.toBe("")
  })
})
