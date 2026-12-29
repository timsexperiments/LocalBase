// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  type Browser,
  type Deliver,
  MAGIC_CALLBACK_PATH,
  MAGIC_LINK_WORKERS,
  MAGIC_REQUEST_PATH
} from "../../src/auth/browser.ts"
import { magicIssuer } from "../../src/auth/issuers.ts"
import {
  clearMagicLinks,
  consumeMagicLink,
  inviteUser,
  issueMagicLink,
  listUsers,
  removeUser,
  revokeMagicLink,
  setUserStatus
} from "../../src/auth/users.ts"
import type { Store } from "../../src/store/handle.ts"
import { run } from "../store/helpers.ts"
import {
  attempt,
  capture,
  chatAndBoss,
  count,
  ISSUER,
  magicReg,
  outcome,
  permissionsOf,
  quiet,
  refuseWrites,
  type Runner,
  setup,
  sqlExec,
  storeWith,
  TEST_ORIGIN
} from "./helpers.ts"
import { browserFor, form, sessionOf, whoIs } from "./idp.ts"

setup()

const magic = magicIssuer(TEST_ORIGIN)
const FRIEND = "friend@example.com"

const storeInviting = async (...emails: ReadonlyArray<string>): Promise<Store> => {
  const st = await storeWith(chatAndBoss())
  for (const email of emails) await run(inviteUser(st, email, ["chat"], magic))
  return st
}

const browserInviting = async (...emails: ReadonlyArray<string>) =>
  browserFor(await storeInviting(...emails), fetch, magicReg())

const issue = async (st: Store, email = FRIEND) => (await run(issueMagicLink(st, email, magic))).token

const linkToken = (link: string) => link.slice(link.indexOf("#") + 1)

/** Asks for a link as the form does: the reply, once any delivery is done unless wait is false. */
const ask = async (
  b: Browser,
  email: string,
  deliver: Deliver,
  options: {
    readonly headers?: Record<string, string>
    readonly query?: string
    readonly runner?: Runner
    wait?: boolean
  } = {}
): Promise<string> => {
  const { headers = {}, query = "?provider=email", runner = quiet, wait = true } = options
  const resp = await runner(b.requestMagicLink(form(MAGIC_REQUEST_PATH + query, { email }, headers), deliver))
  if (wait) await runner(b.awaitMagicWork())
  return `${resp.status} ${await resp.text()}`
}

const mailbox = () => {
  const links: Array<string> = []
  const deliver: Deliver = (_to, link) => Effect.sync(() => void links.push(link))
  return { links, deliver }
}

/** A mail server that holds every delivery until released. */
const heldMail = () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  const held = { running: 0, delivered: 0, release: resolve }
  const deliver: Deliver = () =>
    Effect.promise(async () => {
      held.running++
      await promise
      held.running--
      held.delivered++
    })
  return { held, deliver }
}

describe("asking for a link", () => {
  test("a link goes to who is invited, works once, and signs them in", async () => {
    const b = await browserInviting(FRIEND)
    const mail = mailbox()
    await ask(b, "FRIEND@example.com", mail.deliver)
    await ask(b, FRIEND, mail.deliver)
    expect(mail.links.length).toBe(1)
    expect(mail.links[0]).toStartWith(TEST_ORIGIN + MAGIC_CALLBACK_PATH + "#")
    const token = linkToken(mail.links[0]!)
    const redeem = (headers: Record<string, string> = {}) =>
      quiet(b.completeMagicLink(form(MAGIC_CALLBACK_PATH, { token }, headers)))
    expect(sessionOf(await redeem({ Origin: "https://evil.example.com" }))).toBeUndefined()
    const session = sessionOf(await redeem())
    expect(session).toBeDefined()
    expect(sessionOf(await redeem())).toBeUndefined()
    const { identity } = await whoIs(b, session)
    expect([identity?.verifiedEmail, identity?.issuer]).toEqual([FRIEND, magic])
    expect((await quiet(b.authorize(identity!))).permissions).toEqual(["inference:chat"])
    expect((await run(listUsers(b.store))).map((u) => u.status)).toEqual(["active"])
    await run(setUserStatus(b.store, FRIEND, "disabled"))
    expect((await quiet(b.authorize(identity!))).permissions).toEqual([])
  })

  test("nothing is sent for a stranger, another origin or another provider, and every reply is the same", async () => {
    const b = await browserInviting(FRIEND)
    const mail = mailbox()
    const replies = [
      await ask(b, "stranger@example.com", mail.deliver),
      await ask(b, "not an address", mail.deliver),
      await ask(b, FRIEND, mail.deliver, { headers: { Origin: "https://evil.example.com" } }),
      await ask(b, FRIEND, mail.deliver, { query: "" }),
      await ask(b, FRIEND, mail.deliver, { query: "?provider=other" })
    ]
    expect(mail.links).toEqual([])
    replies.push(await ask(b, FRIEND, mail.deliver))
    expect(mail.links.length).toBe(1)
    expect(new Set(replies).size).toBe(1)
    expect(replies[0]).toStartWith("200 ")
  })

  test("a failed delivery revokes the link, logs neither token nor address, and a retry sends another", async () => {
    const b = await browserInviting(FRIEND)
    const log = capture()
    const failed: Array<string> = []
    const refuse: Deliver = (_to, link) =>
      Effect.suspend(() => {
        failed.push(link)
        return Effect.fail(new Error("the mail server said no"))
      })
    await ask(b, FRIEND, refuse, { runner: log.runner })
    expect(await count(b.store, `SELECT COUNT(*) FROM auth_magic_link_tokens`)).toBe(0)
    expect(log.events("auth.magic-link-delivery-failed").length).toBe(1)
    for (const secret of [linkToken(failed[0]!), FRIEND]) expect(log.text()).not.toContain(secret)
    const mail = mailbox()
    await ask(b, FRIEND, mail.deliver)
    expect(await run(consumeMagicLink(b.store, linkToken(mail.links[0]!), magic))).toBeDefined()
  })

  test("deliveries at once are bounded, and what is dropped is logged once", async () => {
    const people = Array.from({ length: MAGIC_LINK_WORKERS + 5 }, (_, i) => `person${i}@example.com`)
    const b = await browserInviting(...people, FRIEND)
    const { held, deliver } = heldMail()
    const log = capture()
    const send = (email: string) => ask(b, email, deliver, { runner: log.runner, wait: false })
    for (const email of people.slice(0, MAGIC_LINK_WORKERS)) await send(email)
    while (held.running < MAGIC_LINK_WORKERS) await Bun.sleep(1)
    await send("not an address")
    expect(log.events("auth.magic-link-dropped").length).toBe(0)
    for (const email of people.slice(MAGIC_LINK_WORKERS)) await send(email)
    expect(b.magicWorking).toBe(MAGIC_LINK_WORKERS)
    expect(log.events("auth.magic-link-dropped").length).toBe(1)
    expect(log.text()).not.toContain("@example.com")
    held.release()
    await run(b.awaitMagicWork())
    expect(held.delivered).toBe(MAGIC_LINK_WORKERS)
    const mail = mailbox()
    await ask(b, FRIEND, mail.deliver)
    expect(mail.links.length).toBe(1)
  })

  test("a database that fails is logged once, without the address; an address nobody has is not", async () => {
    const b = await browserInviting()
    const log = capture()
    const mail = mailbox()
    await ask(b, "nobody@example.com", mail.deliver, { runner: log.runner })
    expect(log.events("auth.magic-link-issue-failed").length).toBe(0)
    await sqlExec(b.store, `ALTER TABLE auth_user_emails RENAME TO auth_user_emails_gone`)
    for (let i = 0; i < 3; i++) await ask(b, "nobody@example.com", mail.deliver, { runner: log.runner })
    expect(log.events("auth.magic-link-issue-failed").length).toBe(1)
    expect(log.text()).not.toContain("nobody@example.com")
    expect((await attempt(issueMagicLink(b.store, "nobody@example.com", magic))).ok).toBe(false)
  })
})

describe("a link in the store", () => {
  const age = (st: Store, minutes: number) => {
    const older = (column: string) => `${column} = strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '-${minutes} minutes')`
    return sqlExec(st, `UPDATE auth_magic_link_tokens SET ${older("created_at")}, ${older("expires_at")}`)
  }

  test("is replaced once it is used or has expired, not before", async () => {
    const st = await storeInviting(FRIEND)
    const first = await issue(st)
    await age(st, 14)
    expect(await issue(st)).toBe("")
    await age(st, 2)
    expect(await run(consumeMagicLink(st, first, magic))).toBeUndefined()
    const second = await issue(st)
    expect(await run(consumeMagicLink(st, second, magic))).toBeDefined()
    expect(await issue(st)).not.toBe("")
  })

  test.each(["", "short", "!".repeat(43), "a".repeat(43)])("the token %p signs nobody in", async (token) => {
    const st = await storeInviting(FRIEND)
    await issue(st)
    expect(await run(consumeMagicLink(st, token, magic))).toBeUndefined()
  })

  test("revoking ends that link alone", async () => {
    const st = await storeInviting(FRIEND)
    const token = await issue(st)
    for (const other of ["not-a-token", "a".repeat(43)]) await run(revokeMagicLink(st, other))
    expect(await count(st, `SELECT COUNT(*) FROM auth_magic_link_tokens`)).toBe(1)
    await run(revokeMagicLink(st, token))
    expect(await run(consumeMagicLink(st, token, magic))).toBeUndefined()
  })

  test("goes only to a person this gateway's links were invited through, who is not disabled", async () => {
    const st = await storeInviting(FRIEND, "disabled@example.com", "removed@example.com")
    await run(inviteUser(st, "theirs@example.com", ["chat"], ISSUER))
    await run(setUserStatus(st, "disabled@example.com", "disabled"))
    await run(removeUser(st, "removed@example.com"))
    for (const email of ["theirs@example.com", "disabled@example.com", "removed@example.com", "nobody@example.com"])
      expect([email, await issue(st, email)]).toEqual([email, ""])
    const signedIn = await run(consumeMagicLink(st, await issue(st), magic))
    expect(await permissionsOf(st, signedIn!)).toEqual(["inference:chat"])
    await sqlExec(st, `DELETE FROM invitation_issuers`)
    expect(await issue(st)).not.toBe("")
  })

  test("one sent before someone is disabled or removed signs nobody in after they are back", async () => {
    const st = await storeInviting(FRIEND)
    const beforeDisabling = await issue(st)
    await run(setUserStatus(st, FRIEND, "disabled"))
    await run(setUserStatus(st, FRIEND, "active"))
    expect(await run(consumeMagicLink(st, beforeDisabling, magic))).toBeUndefined()
    const beforeRemoval = await issue(st)
    await run(removeUser(st, FRIEND))
    await run(inviteUser(st, FRIEND, ["chat"], magic))
    expect(await run(consumeMagicLink(st, beforeRemoval, magic))).toBeUndefined()
  })

  test("a link that cannot be used up signs nobody in, and failed revokes are reported", async () => {
    const st = await storeInviting(FRIEND)
    const token = await issue(st)
    await refuseWrites(st, "DELETE", "auth_magic_link_tokens")
    for (const write of [consumeMagicLink(st, token, magic), revokeMagicLink(st, token), clearMagicLinks(st)])
      expect(await outcome(write as Effect.Effect<unknown, { readonly _tag: string }>)).not.toBe("ok")
  })
})
