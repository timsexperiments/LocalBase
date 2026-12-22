// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Concurrent changes to keys and access can't leave nobody able to manage them. */
import { afterAll, describe, expect, test } from "bun:test"
import { loadAccess } from "../../../../src/auth/access.ts"
import { activeKey, loadGuard } from "../../../../src/auth/guard.ts"
import { apiKeyById } from "../../../../src/store/keys.ts"
import { cleanUpAfterAll, run } from "../../../store/helpers.ts"
import {
  ACCESS_ROUTE,
  ADMIN_ROLE,
  CHAT_ROLE,
  CONFIGURE_CLOUDFLARE,
  type Harness,
  keyAction,
  KEYS_ROUTE,
  newHarness,
  policyRequest
} from "./harness.ts"

cleanUpAfterAll()
const harnesses: Array<Harness> = []
afterAll(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})
const harness = async () => {
  const k = await newHarness()
  harnesses.push(k)
  return k
}

describe("keys race", () => {
  // Two managers revoking each other at once must not leave nobody. Every request reaches the point
  // just before its write together with the other, if nothing keeps them apart.
  test("managers revoking each other leave one standing", async () => {
    const k = await harness()
    const a = await k.key("a", 0, "keys:manage", "access:manage")
    const b = await k.key("b", 0, "keys:manage", "access:manage")
    k.holdBeforeWrite()
    const statuses = await Promise.all([
      k.post(a.secret, KEYS_ROUTE, keyAction("revoke", b.key.id)),
      k.post(b.secret, KEYS_ROUTE, keyAction("revoke", a.key.id))
    ])
    let alive = 0
    for (const id of [a.key.id, b.key.id]) {
      if (activeKey(await run(apiKeyById(k.st.sql, id)))) alive++
    }
    expect(alive, `statuses ${statuses.map((s) => s.status).join(",")}`).toBe(1)
  })

  // A key change and an access change share one lock: each check reads what the other writes, so
  // neither may run between the other's check and its write.
  test("key and access changes cannot race to nobody", async () => {
    const k = await harness()
    const call = async (path: string, body: string) => (await k.post("", path, body)).status // as the host
    expect(await call(ACCESS_ROUTE, CONFIGURE_CLOUDFLARE)).toBe(200)
    const bound = `{"kind":"email","role":"admin","email":"person@example.test"}`
    expect(await call(ACCESS_ROUTE, policyRequest("null", CHAT_ROLE + "," + ADMIN_ROLE, bound, "null"))).toBe(200)
    expect(await call(ACCESS_ROUTE, `{"action":"invite-user","email":"person@example.test","roles":["chat"]}`)).toBe(
      201
    )
    // One key and one person can manage access. Each is being removed by the other side.
    const key = await k.key("manager", 0, "access:manage")
    k.holdBeforeWrite()
    await Promise.all([
      call(KEYS_ROUTE, keyAction("revoke", key.key.id)),
      call(ACCESS_ROUTE, `{"action":"disable-user","email":"person@example.test"}`)
    ])
    const cfg = await run(loadAccess(k.root))
    const g = await run(loadGuard(k.st, cfg))
    expect(g.hasManager()).toBe(true)
  })
})
