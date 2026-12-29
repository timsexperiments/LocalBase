// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which permissions are newer than a role, across versions and changes, and who can add them. */
import { expect, test } from "bun:test"
import { grantToRole } from "../../src/auth/accessWrites.ts"
import { PERMISSIONS } from "../../src/auth/auth.ts"
import { newerThan, agedRoles } from "../../src/auth/roleAge.ts"
import { applyPolicy, clearPolicy, loadPolicy } from "../../src/auth/policyStore.ts"
import type { Store } from "../../src/store/handle.ts"
import { ROLES_KNOWN_KEY, setSetting, setting } from "../../src/store/settings.ts"
import { REPO } from "../fixture.ts"
import { run } from "../store/helpers.ts"
import {
  byEmail,
  identity,
  ISSUER,
  outcome,
  permissionsOf,
  policy,
  role,
  setup,
  sqlExec,
  testStore
} from "./helpers.ts"

setup()

/** The twelve that LocalBase began with, which never change. Everything else came later. */
const FIRST: ReadonlyArray<string> = [
  ...["chat", "embeddings", "image", "video", "speech", "transcription"].map((p) => `inference:${p}`),
  ...["models", "keys", "access"].flatMap((p) => [`${p}:read`, `${p}:manage`])
]
const without = (...gone: ReadonlyArray<string>) => PERMISSIONS.filter((p) => !gone.includes(p))
const LATER = without(...FIRST)

const store = async (permissions: ReadonlyArray<string>) => {
  const st = await testStore()
  await save(st, permissions)
  return st
}
const save = (st: Store, permissions: ReadonlyArray<string>) =>
  run(
    applyPolicy(
      st,
      policy(
        [role("admin", ...permissions), role("member", "inference:chat")],
        [byEmail("admin", "owner@example.com", ISSUER)]
      )
    )
  )
/** As a version that keeps no notes leaves the roles: from before them, or gone back to. */
const forget = (st: Store) => sqlExec(st, `DELETE FROM settings WHERE key = '${ROLES_KNOWN_KEY}'`)
const oldStore = async (permissions: ReadonlyArray<string>) => {
  const st = await store(permissions)
  await forget(st)
  return st
}
const newer = async (st: Store, name = "admin") => (await run(agedRoles(st.sql))).find((r) => r.name === name)!.newer
const held = async (st: Store, name = "admin") =>
  (await run(loadPolicy(st.sql)))!.roles.find((r) => r.name === name)!.permissions
/** Makes the notes those of a version that had none of these permissions yet. */
const age = async (st: Store, ...unborn: ReadonlyArray<string>) => {
  const notes = JSON.parse((await run(setting(st.sql, ROLES_KNOWN_KEY)))!)
  for (const note of Object.values<{ known: Array<string> }>(notes))
    note.known = note.known.filter((p) => !unborn.includes(p))
  await run(setSetting(st.sql, ROLES_KNOWN_KEY, JSON.stringify(notes)))
}

test("a role that held everything there was is offered what came later, and one that didn't is offered nothing", async () => {
  const st = await store(without("web:search"))
  expect(await newer(st)).toEqual([]) // made without it while it was there to have
  await age(st, "web:search")
  expect(await newer(st)).toEqual(["web:search"])
  expect(await newer(st, "member")).toEqual([])

  const limited = await store(without("web:search", "keys:manage"))
  await age(limited, "web:search")
  expect(await newer(limited)).toEqual([])
})

test("an administrator from before people's own tools can be let add them, and a limited role is offered nothing", async () => {
  // What the version before them left: roles with all there was, and no notes.
  const st = await oldStore(without("tools:manage"))
  const owner = identity(ISSUER, "o", "owner@example.com")
  expect(await permissionsOf(st, owner)).not.toContain("tools:manage")
  expect(await newer(st)).toEqual(["tools:manage"])
  expect((await run(grantToRole(st, "admin", undefined))).added).toEqual(["tools:manage"])
  expect(await permissionsOf(st, owner)).toContain("tools:manage")
  expect(await newer(st)).toEqual([])

  const limited = await oldStore(without("tools:manage", "models:manage"))
  expect(await newer(limited)).toEqual([])
  expect((await run(grantToRole(limited, "admin", undefined))).added).toEqual([])
  // Unless it is named.
  expect((await run(grantToRole(limited, "admin", ["tools:manage"]))).added).toEqual(["tools:manage"])
  expect(await held(limited)).toEqual(without("models:manage"))
})

test("in a root from before the notes, only a role with all of the first permissions may be older than the rest", async () => {
  const st = await oldStore(FIRST)
  expect(await newer(st)).toEqual(LATER)
  expect(await newer(st, "member")).toEqual([])
  expect(await newer(await oldStore([...FIRST, "web:search"]))).toEqual(without(...FIRST, "web:search"))
  expect(await newer(await oldStore(FIRST.filter((p) => p !== "keys:manage")))).toEqual([])
  expect(await newer(await oldStore(["access:read", "access:manage"]))).toEqual([])
  expect(await newer(await oldStore(PERMISSIONS))).toEqual([])
})

test("saving other things, or adding a permission, keeps the offer; taking one away ends it for good", async () => {
  const st = await oldStore(FIRST)
  await save(st, FIRST)
  expect(await newer(st)).toEqual(LATER)
  await save(st, [...FIRST, "web:search"])
  expect(await newer(st)).toEqual(without(...FIRST, "web:search"))
  await save(st, FIRST)
  expect(await newer(st)).toEqual([])

  const member = await oldStore(FIRST)
  await save(member, FIRST.slice(1))
  expect(await newer(member)).toEqual([])
})

test("a role limited while everything was there stays limited, whatever it gets back", async () => {
  const st = await store(PERMISSIONS)
  await save(st, without("system:manage", "web:search"))
  expect(await newer(st)).toEqual([])
  await save(st, without("web:search"))
  expect(await newer(st)).toEqual([])
})

test("after going back to a version without notes and changing a role there, the notes don't stand for it", async () => {
  const st = await store(PERMISSIONS)
  // That version doesn't know web:search, so saving any role drops it from all of them.
  await sqlExec(st, `DELETE FROM auth_role_permissions WHERE permission = 'web:search'`)
  expect(await newer(st)).toEqual(["web:search"])
  expect(await newer(st, "member")).toEqual([])
})

test("after going back, what a role was denied stays denied when an older version changes the role too", async () => {
  const st = await store(without("system:manage"))
  await sqlExec(st, `DELETE FROM auth_role_permissions WHERE permission = 'web:search'`)
  expect(await newer(st)).toEqual([])
  expect((await run(grantToRole(st, "admin", undefined))).added).toEqual([])
  // Saving it here keeps that.
  await save(st, without("system:manage", "web:search"))
  expect(await newer(st)).toEqual([])

  // Older than web:search and denied only keys:manage, which the older version gives it: nothing is left withheld.
  const older = await store(without("web:search", "keys:manage"))
  await age(older, "web:search")
  await sqlExec(
    older,
    `INSERT INTO auth_role_permissions SELECT id, 'keys:manage' FROM auth_roles WHERE name = 'admin'`
  )
  expect(await newer(older)).toEqual(["web:search"])
})

test("a permission added later is newer than old roles without anyone listing it", () => {
  const code = `
    const { PERMISSIONS } = await import("./src/auth/auth.ts")
    PERMISSIONS.push("later:made-up")
    const { newerThan } = await import("./src/auth/roleAge.ts")
    console.log(newerThan(${JSON.stringify(PERMISSIONS)}, undefined).join())`
  const { stdout, stderr } = Bun.spawnSync([process.execPath, "-e", code], { cwd: REPO })
  expect([stdout.toString().trim(), stderr.toString()]).toEqual(["later:made-up", ""])
})

test("notes that can't be read count as none, and go with the policy", async () => {
  const st = await store(PERMISSIONS)
  for (const damaged of ["{", "[]", "null", `{"x":1}`, `{"x":{"known":"a","held":[1]}}`]) {
    await run(setSetting(st.sql, ROLES_KNOWN_KEY, damaged))
    expect(await newer(st)).toEqual([])
  }
  await save(st, PERMISSIONS)
  await run(clearPolicy(st))
  expect(await run(setting(st.sql, ROLES_KNOWN_KEY))).toBeUndefined()
})

test("granting adds what is newer, or exactly what is named, and nothing to a limited role by itself", async () => {
  const st = await oldStore(FIRST)
  const grant = async (name: string, asked?: ReadonlyArray<string>) => (await run(grantToRole(st, name, asked))).added
  expect(await grant("admin", ["web:search", "inference:chat"])).toEqual(["web:search"])
  const rest = without(...FIRST, "web:search")
  expect(await newer(st)).toEqual(rest)
  expect(await grant("admin")).toEqual(rest)
  expect(await held(st)).toEqual([...PERMISSIONS])
  expect(await grant("admin")).toEqual([])
  expect(await grant("member")).toEqual([])
  expect(await held(st, "member")).toEqual(["inference:chat"])
  expect(await grant("member", ["web:search"])).toEqual(["web:search"])
  expect(await outcome(grantToRole(st, "nobody", undefined))).toBe("AccessError")
  expect((await run(loadPolicy(st.sql)))!.bindings).toMatchObject([{ role: "admin", email: "owner@example.com" }])
})

test("what is newer is in canonical order and never what the role holds", () => {
  const known = without("web:search", "system:read")
  expect(newerThan([...known, "system:read"], undefined)).toEqual(["web:search"])
  expect(newerThan(known, { known, held: known })).toEqual(["web:search", "system:read"])
})
