// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/auth/magic_flood_test.go, and the Browser parts of magic_issue_errors_test.go and
 * magic_link_reissue_test.go.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { registration } from "../../src/auth/access.ts"
import {
  type Browser,
  type Deliver,
  MAGIC_CALLBACK_PATH,
  MAGIC_LINK_WORKERS,
  MAGIC_REQUEST_PATH
} from "../../src/auth/browser.ts"
import { magicIssuer } from "../../src/auth/issuers.ts"
import { binding } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { consumeMagicLink, inviteUser } from "../../src/auth/users.ts"
import { run } from "../store/helpers.ts"
import { capture, quiet, setup, sqlExec, TEST_ORIGIN, testStore } from "./helpers.ts"
import { browserFor, form } from "./idp.ts"

setup()

const magic = magicIssuer(TEST_ORIGIN)

const magicBrowser = async (): Promise<Browser> => {
  const st = await testStore()
  const b = browserFor(st, fetch, registration({ kind: "magic-link", id: "email", name: "Email" }))
  await run(
    applyPolicy(st, {
      roles: [
        { name: "chat", description: "Chat", permissions: ["inference:chat"] },
        { name: "admin", description: "Admin", permissions: ["access:manage"] }
      ],
      bindings: [binding({ kind: "subject", role: "admin", issuer: "https://id.example.com", subject: "owner" })],
      defaultRole: undefined
    })
  )
  return b
}

type Runner = <A, E>(e: Effect.Effect<A, E>) => Promise<A>

/** Posts the form, and gives "status body". */
const askForLink = async (
  b: Browser,
  email: string,
  deliver: Deliver,
  origin = TEST_ORIGIN,
  runner: Runner = quiet
): Promise<string> => {
  const resp = await runner(
    b.requestMagicLink(form(MAGIC_REQUEST_PATH + "?provider=email", { email }, { Origin: origin }), deliver)
  )
  return `${resp.status} ${await resp.text()}`
}

const collect = () => {
  const links: Array<string> = []
  const deliver: Deliver = (_to, link) => Effect.sync(() => void links.push(link))
  return { links, deliver }
}

/** A delivery that waits until released, counting how many wait at once. */
const gate = () => {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  const g = {
    running: 0,
    most: 0,
    delivered: 0,
    release,
    deliver: ((_to: string, _link: string) =>
      Effect.promise(async () => {
        g.running++
        g.most = Math.max(g.most, g.running)
        await released
        g.running--
        g.delivered++
      })) satisfies Deliver
  }
  return g
}

const until = async (cond: () => boolean) => {
  const deadline = Date.now() + 30_000
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await Bun.sleep(1)
  }
}

describe("magic-link requests", () => {
  test("refusals are exact", async () => {
    const b = await magicBrowser()
    await run(inviteUser(b.store, "friend@example.com", ["chat"], magic))
    const ask = async (email: string, origin: string) => {
      const c = collect()
      await askForLink(b, email, c.deliver, origin)
      await run(b.awaitMagicWork())
      return c.links
    }
    expect(await ask("stranger@example.com", TEST_ORIGIN)).toEqual([])
    expect(await ask("friend@example.com", "https://evil.example.com")).toEqual([])
    expect((await ask("FRIEND@example.com", TEST_ORIGIN)).length).toBe(1)
    expect(await ask("friend@example.com", TEST_ORIGIN)).toEqual([])
  })

  test("requests are bounded", async () => {
    const b = await magicBrowser()
    for (let i = 0; i < 20; i++) await run(inviteUser(b.store, `person${i}@example.com`, ["chat"], magic))
    await run(inviteUser(b.store, "after@example.com", ["chat"], magic))
    const g = gate()
    const want = await askForLink(b, "nobody-at-all@example.com", g.deliver)
    await run(b.awaitMagicWork())
    for (let i = 0; i < MAGIC_LINK_WORKERS; i++) {
      expect(await askForLink(b, `person${i}@example.com`, g.deliver)).toBe(want)
      await until(() => g.running === i + 1)
    }
    for (let i = MAGIC_LINK_WORKERS; i < 20; i++)
      expect(await askForLink(b, `person${i}@example.com`, g.deliver)).toBe(want)
    await Bun.sleep(200)
    expect(g.running).toBe(MAGIC_LINK_WORKERS)
    g.release()
    await run(b.awaitMagicWork())
    expect([g.most, g.delivered]).toEqual([MAGIC_LINK_WORKERS, MAGIC_LINK_WORKERS])
    const c = collect()
    await askForLink(b, "after@example.com", c.deliver)
    await run(b.awaitMagicWork())
    expect(c.links[0]).toContain(MAGIC_CALLBACK_PATH)
  })

  test("a flood starts little", async () => {
    const b = await magicBrowser()
    let peak = 0
    const none: Deliver = () => Effect.void
    for (let i = 0; i < 2000; i++) {
      await askForLink(b, `a${i}@example.com`, none)
      if (i % 3 === 0) await askForLink(b, "not an address", none)
      peak = Math.max(peak, b.magicWorking)
    }
    await run(b.awaitMagicWork())
    expect(peak).toBeLessThanOrEqual(MAGIC_LINK_WORKERS)
  })

  test("dropped requests are logged sparingly", async () => {
    const b = await magicBrowser()
    for (let i = 0; i < MAGIC_LINK_WORKERS; i++) await run(inviteUser(b.store, `held${i}@example.com`, ["chat"], magic))
    const g = gate()
    for (let i = 0; i < MAGIC_LINK_WORKERS; i++) await askForLink(b, `held${i}@example.com`, g.deliver)
    await until(() => g.running === MAGIC_LINK_WORKERS)
    const log = capture()
    for (let i = 0; i < 200; i++) await askForLink(b, `a${i}@example.com`, g.deliver, TEST_ORIGIN, log.runner)
    expect(log.lines.filter((l) => l.includes(`"event":"auth.magic-link-dropped"`)).length).toBe(1)
    expect(log.text()).not.toContain("@example.com")
    g.release()
    await run(b.awaitMagicWork())
  })

  test("a malformed request takes no slot", async () => {
    const b = await magicBrowser()
    for (let i = 0; i < MAGIC_LINK_WORKERS; i++) await run(inviteUser(b.store, `held${i}@example.com`, ["chat"], magic))
    const g = gate()
    for (let i = 0; i < MAGIC_LINK_WORKERS; i++) await askForLink(b, `held${i}@example.com`, g.deliver)
    await until(() => g.running === MAGIC_LINK_WORKERS)
    const log = capture()
    await askForLink(b, "not an address", g.deliver, TEST_ORIGIN, log.runner)
    expect(log.text()).not.toContain("auth.magic-link-dropped")
    g.release()
    await run(b.awaitMagicWork())
  })
})

describe("magic-link issue errors", () => {
  test("an address nobody has is not an error", async () => {
    const b = await magicBrowser()
    const log = capture()
    const c = collect()
    await askForLink(b, "nobody@example.com", c.deliver, TEST_ORIGIN, log.runner)
    await log.runner(b.awaitMagicWork())
    expect(c.links).toEqual([])
    expect(log.text()).not.toContain("auth.magic-link-issue-failed")
  })

  test("a failed link is logged sparingly", async () => {
    const b = await magicBrowser()
    await sqlExec(b.store, `ALTER TABLE auth_user_emails RENAME TO auth_user_emails_gone`)
    const address = "someone-private@example.com"
    const log = capture()
    const c = collect()
    for (let i = 0; i < 3; i++) {
      expect(await askForLink(b, address, c.deliver, TEST_ORIGIN, log.runner)).toContain("Check your email")
      await log.runner(b.awaitMagicWork())
    }
    expect(log.lines.filter((l) => l.includes("auth.magic-link-issue-failed")).length).toBe(1)
    expect(log.text()).not.toContain(address)
    expect(c.links).toEqual([])
  })
})

describe("magic-link reissue", () => {
  const email = "friend@example.com"
  const invited = async () => {
    const b = await magicBrowser()
    await run(inviteUser(b.store, email, ["chat"], magic))
    return b
  }

  test("a failed delivery lets an immediate retry send one", async () => {
    const b = await invited()
    const sent: Array<string> = []
    await askForLink(b, email, (_to, link) =>
      Effect.suspend(() => {
        sent.push(link)
        return Effect.fail(new Error("the mail server refused it"))
      })
    )
    await run(b.awaitMagicWork())
    await askForLink(b, email, (_to, link) => Effect.sync(() => void sent.push(link)))
    await run(b.awaitMagicWork())
    expect(sent.length).toBe(2)
    expect(sent[0]).not.toBe(sent[1])
    const token = sent[1]!.slice(sent[1]!.indexOf("#") + 1)
    expect(await run(consumeMagicLink(b.store, token, magic))).toBeDefined()
  })

  test("the reply is the same for every address", async () => {
    const b = await invited()
    const g = gate()
    const replies: Record<string, string> = {}
    for (const [name, addr] of Object.entries({
      invited: email,
      unknown: "nobody@example.com",
      "not an address": "nobody"
    }))
      replies[name] = await askForLink(b, addr, g.deliver)
    replies["invited, again"] = await askForLink(b, email, g.deliver)
    g.release()
    await run(b.awaitMagicWork())
    const want = replies["invited"] ?? ""
    expect(want.startsWith("200 ")).toBe(true)
    expect(want).toContain(
      "If that address can sign in, a link is on its way. It works once, for 15 minutes, and asking again before then doesn’t send another."
    )
    for (const [name, got] of Object.entries(replies)) expect([name, got]).toEqual([name, want])
  })
})
