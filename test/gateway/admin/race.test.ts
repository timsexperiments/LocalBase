// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Concurrent changes to keys and access can't leave nobody able to manage them. */
import { afterAll, expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { join } from "node:path"
import { loadAccess } from "../../../src/auth/access.ts"
import type { Principal } from "../../../src/auth/auth.ts"
import { loadGuard } from "../../../src/auth/guard.ts"
import { Handler } from "../../../src/gateway/admin/keys/keys.ts"
import { createAPIKey } from "../../../src/store/keys.ts"
import * as Store from "../../../src/store/store.ts"
import { cleanupStack } from "../../fixture.ts"
import {
  ACCESS,
  ADMIN_ROLE,
  applyPolicy,
  bindEmail,
  CHAT_ROLE,
  cloudflare,
  HOST,
  keyPrincipal,
  KEYS,
  revokeKey
} from "./admin.ts"

const cleanup = cleanupStack()
afterAll(cleanup.run)

/** The two routes alone, so a change can be held just before its write until the other arrives. */
const heldRoutes = async () => {
  const root = cleanup.dir()
  const store = await Effect.runPromise(Store.open(join(root, "local-base.db")))
  cleanup.add(() => Effect.runPromise(store.close))
  const caller = Effect.map(HttpServerRequest.HttpServerRequest, (r): Principal =>
    JSON.parse(r.headers["x-caller"] ?? "")
  )
  const handler = new Handler({ store, rootDir: root, caller })
  const send = (who: Principal, path: string, body: object) => {
    const request = new Request("http://127.0.0.1" + path, {
      method: "POST",
      headers: { "x-caller": JSON.stringify(who) },
      body: JSON.stringify(body)
    })
    const route = path === KEYS ? handler.apiKeys : handler.accessManagement
    const served = Effect.provideService(route, HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request))
    return Effect.runPromise(served).then((r) => r.status)
  }
  const manager = async (...scopes: ReadonlyArray<string>) =>
    (await Effect.runPromise(createAPIKey(store.sql, "manager", [...scopes, "access:manage"]))).key.id
  const holdBeforeWrite = () => {
    let arrived = 0
    const both = Deferred.makeUnsafe<void>()
    handler.beforeAdminWrite = Effect.gen(function* () {
      arrived++
      if (arrived >= 2) yield* Deferred.succeed(both, undefined)
      const met = yield* Deferred.await(both).pipe(Effect.timeoutOption("200 millis"))
      if (met._tag === "None") arrived--
    })
  }
  const managed = async () =>
    (await Effect.runPromise(loadGuard(store, await Effect.runPromise(loadAccess(root))))).hasManager()
  return { send, manager, holdBeforeWrite, managed }
}

test("two managers revoking each other leave one standing", async () => {
  const { send, manager, holdBeforeWrite, managed } = await heldRoutes()
  const [a, b] = [await manager("keys:manage"), await manager("keys:manage")]
  holdBeforeWrite()
  const statuses = await Promise.all([
    send(keyPrincipal(a, "keys:manage", "access:manage"), KEYS, revokeKey(b)),
    send(keyPrincipal(b, "keys:manage", "access:manage"), KEYS, revokeKey(a))
  ])
  expect(statuses.filter((s) => s === 200).length).toBe(1)
  expect(await managed()).toBe(true)
})

test("the last key and the last person can't be removed at once", async () => {
  const { send, manager, holdBeforeWrite, managed } = await heldRoutes()
  const email = "person@example.test"
  for (const [body, status] of [
    [cloudflare("inference:chat"), 200],
    [{ ...applyPolicy([CHAT_ROLE, ADMIN_ROLE], [bindEmail("admin", email)]), expectedPolicyRevision: null }, 200],
    [{ action: "invite-user", email, roles: ["chat"] }, 201]
  ] as const)
    expect(await send(HOST, ACCESS, body)).toBe(status)
  const key = await manager()
  holdBeforeWrite()
  const statuses = await Promise.all([
    send(HOST, KEYS, revokeKey(key)),
    send(HOST, ACCESS, { action: "disable-user", email })
  ])
  expect(statuses.filter((s) => s === 200).length).toBe(1)
  expect(await managed()).toBe(true)
})
