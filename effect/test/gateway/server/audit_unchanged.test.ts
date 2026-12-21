// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * audit_unchanged_test.go: a change that changes nothing writes no audit line; a refusal is always
 * audited, and a real change still writes its line.
 */
import { expect, test } from "bun:test"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { ADMIN_ROLE, CHAT_ROLE, CONFIGURE_CLOUDFLARE, policyRequest } from "../admin/keys/harness.ts"
import { newGateway } from "../gatewaytest.ts"

const ACCESS = "/_localbase/access-management"

const fixture = async () => {
  const g = await newGateway()
  const key = await g.key(...PERMISSIONS)
  const send = async (method: string, body?: string) => {
    const res = await g.fetch(ACCESS, {
      method,
      token: key,
      ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } })
    })
    return { status: res.status, body: await res.text() }
  }
  /** The audit lines written while f runs. */
  const auditDuring = async <A>(f: () => Promise<A>) => {
    const from = g.logs.records.length
    const a = await f()
    const lines = g.logs.records
      .slice(from)
      .filter((r) => String(r.ann["event"] ?? "").startsWith("audit."))
      .map((r) => `${String(r.ann["event"])} ${String(r.ann["action"] ?? "")}`)
    return [a, lines] as const
  }
  return { g, send, auditDuring }
}

test("an unchanged access change writes no audit line", async () => {
  const f = await fixture()
  const access = async (body: string, want: number) => {
    const [r, lines] = await f.auditDuring(() => f.send("POST", body))
    expect([body, r.status]).toEqual([body, want])
    return lines.join(", ")
  }
  // Tier 1: turning off what is already off.
  for (const body of [`{"action":"disable"}`, `{"action":"disable-email-delivery"}`]) {
    expect([body, await access(body, 200)]).toEqual([body, ""])
  }
  // A real change still writes its line, and so does turning it off again.
  const cloudflare = `{"action":"configure-cloudflare","provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"aud"},"origin":"https://lb.example.test","permissions":[]}`
  expect(await access(cloudflare, 200)).toBe("audit.access-changed configure-cloudflare")
  expect(await access(`{"action":"disable"}`, 200)).toBe("audit.access-changed disable")
  // A refusal is audited whatever it would have changed.
  expect(await access(`{"action":"remove-registration","registrationId":"nobody"}`, 404)).toBe(
    "audit.access-refused remove-registration"
  )
})

// Tier 2: saving what is already saved writes no line, judged in the form the save keeps; a real
// change writes its line.
test("saving what is saved writes no audit line", async () => {
  const f = await fixture()
  const count = async (body: string) => {
    const [r, lines] = await f.auditDuring(() => f.send("POST", body))
    expect([body, r.status === 200 || r.status === 201]).toEqual([body, true])
    return lines.length
  }
  const revision = async () => {
    const r = await f.send("GET")
    const v = (JSON.parse(r.body) as { policyRevision?: string | null }).policyRevision
    return v === undefined || v === null ? "null" : `"${v}"`
  }
  const oidc = (name: string, perms: string) =>
    `{"action":"upsert-oidc","registration":{"kind":"oidc","id":"a","name":"${name}","issuer":"https://a.example.test","clientId":"x","clientAuthentication":{"kind":"none"}},"origin":"https://lb.example.test","permissions":[${perms}]}`
  const email = (host: string) =>
    `{"action":"configure-email-delivery","config":{"host":"${host}","port":587,"security":"starttls","authentication":{"kind":"none"},"from":"sender@example.test"}}`
  const roles = CHAT_ROLE + "," + ADMIN_ROLE
  const owner = `{"kind":"email","role":"admin","email":"owner@example.test"}`
  const chat = `{"kind":"email-domain","role":"chat","domain":"example.test"}`
  const steps: ReadonlyArray<readonly [string, () => Promise<string> | string, number]> = [
    ["a registration", () => oidc("A", `"inference:chat","models:read"`), 1],
    ["the same again", () => oidc("A", `"inference:chat","models:read"`), 0],
    ["its permissions in another order", () => oidc("A", `"models:read","inference:chat"`), 0],
    ["its name changed", () => oidc("Renamed", `"inference:chat","models:read"`), 1],
    ["email delivery", () => email("smtp.example.test"), 1],
    ["the same again", () => email("smtp.example.test"), 0],
    ["another host", () => email("mail.example.test"), 1],
    ["a policy", async () => policyRequest(await revision(), roles, owner + "," + chat, "null"), 1],
    ["the same again", async () => policyRequest(await revision(), roles, owner + "," + chat, "null"), 0],
    [
      "its roles and bindings in another order",
      async () => policyRequest(await revision(), ADMIN_ROLE + "," + CHAT_ROLE, chat + "," + owner, "null"),
      0
    ],
    ["a binding fewer", async () => policyRequest(await revision(), roles, owner, "null"), 1]
  ]
  for (const [name, body, lines] of steps) {
    expect([name, await count(await body())]).toEqual([name, lines])
  }
  const cloudflare = (perms: string) =>
    `{"action":"configure-cloudflare","provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"aud"},"origin":"https://lb.example.test","permissions":[${perms}]}`
  for (const [name, body, lines] of [
    ["Cloudflare", cloudflare(`"inference:chat"`), 1],
    ["the same again", cloudflare(`"inference:chat"`), 0],
    ["another permission", cloudflare(`"inference:chat","models:read"`), 1]
  ] as const) {
    expect([name, await count(body)]).toEqual([name, lines])
  }
})

// clear-policy with no policy stored takes a null revision and succeeds, changing nothing (no audit
// line). With a policy, null is a conflict, as is a revision when there is none.
test("clearing no policy succeeds", async () => {
  const f = await fixture()
  const send = async (body: string, status: number, want: string) => {
    const [r, lines] = await f.auditDuring(() => f.send("POST", body))
    expect([body, r.status]).toEqual([body, status])
    expect(r.body).toContain(want)
    return lines.length
  }
  expect(await send(`{"action":"clear-policy","expectedPolicyRevision":null}`, 200, `"cleared":false`)).toBe(0)
  await send(`{"action":"clear-policy","expectedPolicyRevision":"${"0".repeat(64)}"}`, 409, "policy_revision_conflict")
  await send(`{"action":"clear-policy"}`, 400, "validation_failed")
  await send(CONFIGURE_CLOUDFLARE, 200, `"restartRequired":true`)
  await send(
    policyRequest(
      "null",
      CHAT_ROLE + "," + ADMIN_ROLE,
      `{"kind":"email","role":"admin","email":"owner@example.test"}`,
      "null"
    ),
    200,
    `"policyRevision"`
  )
  await send(`{"action":"clear-policy","expectedPolicyRevision":null}`, 409, "policy_revision_conflict")
})

// Tier 3: a person's roles set to the same set (in any order), or their status to what it is,
// writes no line; a real change does.
test("a person left as they were writes no audit line", async () => {
  const f = await fixture()
  const count = async (body: string, want: number) => {
    const [r, lines] = await f.auditDuring(() => f.send("POST", body))
    expect([body, r.status]).toEqual([body, want])
    return lines.length
  }
  await count(CONFIGURE_CLOUDFLARE, 200)
  await count(
    policyRequest(
      "null",
      CHAT_ROLE + "," + ADMIN_ROLE,
      `{"kind":"email","role":"admin","email":"owner@example.test"}`,
      "null"
    ),
    200
  )
  await count(`{"action":"invite-user","email":"friend@example.test","roles":["chat"]}`, 201)
  for (const [name, body, lines] of [
    ["roles changed", `{"action":"replace-user-roles","email":"friend@example.test","roles":["chat","admin"]}`, 1],
    ["the same roles", `{"action":"replace-user-roles","email":"friend@example.test","roles":["chat","admin"]}`, 0],
    [
      "the same roles in another order",
      `{"action":"replace-user-roles","email":"friend@example.test","roles":["admin","chat"]}`,
      0
    ],
    ["disabled", `{"action":"disable-user","email":"friend@example.test"}`, 1],
    ["disabled again", `{"action":"disable-user","email":"friend@example.test"}`, 0],
    ["enabled", `{"action":"enable-user","email":"friend@example.test"}`, 1],
    ["enabled again", `{"action":"enable-user","email":"friend@example.test"}`, 0],
    ["removed", `{"action":"remove-user","email":"friend@example.test"}`, 1]
  ] as const) {
    expect([name, await count(body, 200)]).toEqual([name, lines])
  }
})
