// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Auth from "../../src/auth/auth.ts"
import { POLICY_LOCKOUT_MESSAGE } from "../../src/auth/policy.ts"
import { type APICall, answer, bodyJSON, get, plainUI, post } from "./harness.ts"

const ADMIN_ACCESS = `{"config":{"origin":"https://lb.example.com","permissions":["inference:chat","models:read"],"provider":{"kind":"direct","registrations":[{"kind":"oidc","id":"google","name":"Google","issuer":"https://accounts.google.com","clientId":"cid","clientAuthentication":"client-secret-basic"}]}},
 "emailDelivery":null,
 "policy":{"roles":[{"name":"admin","description":"Admins","permissions":["access:read","access:manage"]},{"name":"chat","description":"","permissions":["inference:chat"]}],"bindings":[{"kind":"email","role":"admin","email":"owner@example.com"}],"defaultRole":"chat"},
 "policyRevision":"abc123",
 "roles":[{"name":"admin","description":"Admins","permissions":["access:read","access:manage"]},{"name":"chat","description":"","permissions":["inference:chat"]}],
 "users":[{"id":"u1","email":"owner@example.com","status":"active","roles":["admin"],"createdAt":"2026-10-01T00:00:00.000Z","updatedAt":"2026-10-01T00:00:00.000Z"},
          {"id":"u2","email":"friend@example.com","status":"disabled","roles":["chat"],"createdAt":"2026-10-02T00:00:00.000Z","updatedAt":"2026-10-02T00:00:00.000Z"}]}`

const ADMIN_KEYS = `{"keys":[{"id":"key_1","name":"laptop","prefix":"AbCd1234","scopes":["inference:chat"],"createdAt":"2026-10-01T00:00:00.000Z","lastRotatedAt":"2026-10-01T00:00:00.000Z"},
 {"id":"key_2","name":"old","prefix":"ZzZz9999","scopes":["models:read"],"createdAt":"2026-01-01T00:00:00.000Z","lastRotatedAt":"2026-01-01T00:00:00.000Z","revokedAt":"2026-02-01T00:00:00.000Z"}]}`

/** fakeAdmin answers the two admin APIs like the gateway, enforcing read and manage. */
class FakeAdmin {
  access = ADMIN_ACCESS
  keys = ADMIN_KEYS
  sent: Array<Record<string, unknown>> = []
  reply: Record<string, string> = {}
  fail: Record<string, string> = {}
  call: APICall = (p, method, path, _ct, body) => {
    const area = (
      { "/_localbase/access-management": "access", "/_localbase/api-keys": "keys" } as Record<string, string>
    )[path]
    if (area === undefined || p === undefined || !Auth.can(p, area + ":read"))
      return answer(403, `{"error":{"message":"forbidden"}}`)
    if (method === "GET") return answer(200, area === "access" ? this.access : this.keys)
    if (!Auth.can(p, area + ":manage")) return answer(403, `{"error":{"message":"forbidden"}}`)
    const input = bodyJSON(body)
    this.sent.push(input)
    const action = typeof input.action === "string" ? input.action : ""
    const msg = this.fail[action]
    if (msg !== undefined) return answer(409, JSON.stringify({ error: { message: msg } }))
    return answer(200, this.reply[action] ?? "{}")
  }
}

interface Who {
  p: Auth.Principal
}

const adminUI = (...perms: Array<string>) => {
  const who: Who = {
    p: {
      kind: "browser-session",
      id: "browser:owner-hash",
      name: "owner@example.com",
      permissions: perms,
      identity: { issuer: "https://accounts.google.com", subject: "s", verifiedEmail: "owner@example.com" }
    }
  }
  const f = new FakeAdmin()
  const web = plainUI({
    signInEnabled: true,
    principal: () => Effect.succeed(who.p),
    call: (p, m, path, ct, b) => Effect.sync(() => f.call(p, m, path, ct, b))
  })
  return { web, f, who }
}

const last = (f: FakeAdmin) => f.sent[f.sent.length - 1] ?? {}
const obj = (v: unknown) => v as Record<string, unknown>

describe("admin", () => {
  test("offers the sections a person's permissions open", async () => {
    const { web, who } = adminUI("models:read")
    expect((await get(web, "/app/admin")).status).toBe(403)
    expect((await get(web, "/app/settings")).body).not.toContain(`href="/app/admin"`)
    who.p = { ...who.p, permissions: ["models:read", "keys:read"] }
    const body = (await get(web, "/app/admin?section=people")).body
    expect(body).toContain(`aria-current="page">API keys`)
    expect(body).not.toContain(`href="/app/admin?section=people"`)
    expect(body).toContain("laptop")
    expect(body).not.toContain("Create API key")
    expect(body).not.toContain("Rotate")
    expect(body).toContain("inference:chat</p>")
    expect(body).toContain(`<span class="badge badge-ok">Active</span>`)
    expect(body).toContain(`<span class="badge ">Revoked</span>`)
  })

  test("shows access read-only to someone who can't manage it", async () => {
    const { web } = adminUI("models:read", "access:read")
    const people = (await get(web, "/app/admin?section=people")).body
    for (const want of ["friend@example.com", "disabled · chat", "Default: chat", "access:read, access:manage"])
      expect(people).toContain(want)
    const access = (await get(web, "/app/admin?section=access")).body
    expect(access).toContain("Direct sign-in · 1 registration")
    expect(access).toContain("2 roles configured")
    expect(access).not.toContain("hx-post")
  })

  test("changes people through the API", async () => {
    const { web, f } = adminUI("models:read", "access:read", "access:manage")
    const body = (await get(web, "/app/admin?section=people")).body
    for (const want of [
      "Invite a person",
      `value="chat" checked`,
      `owner@example.com <span class="text-sm font-normal text-muted">(you)</span>`,
      "You can’t disable or forget your own account",
      "Confirm forget",
      `<option value="chat" selected>chat</option>`,
      "Enable access"
    ])
      expect(body).toContain(want)
    expect(body.split(">Forget record</summary>").length - 1).toBe(1)

    f.reply["invite-user"] = `{"signInUrl":"https://lb.example.com/app/login","emailDelivered":false,"user":{}}`
    const out = (
      await post(web, "/app/admin/access", {
        section: "people",
        action: "invite-user",
        email: "new@example.com",
        roles: "chat",
        sendEmail: "1"
      })
    ).body
    expect(f.sent[0]?.email).toBe("new@example.com")
    expect(f.sent[0]?.sendEmail).toBe(false)
    expect(out).toContain("User invited. Copy the sign-in link.")
    expect(out).toContain("https://lb.example.com/app/login</code>")
    expect((await get(web, "/app/admin?section=people")).body).not.toContain("Invitation link")

    await post(web, "/app/admin/access", {
      section: "people",
      action: "replace-user-roles",
      email: "friend@example.com"
    })
    expect(f.sent[1]?.action).toBe("replace-user-roles")
    expect(f.sent[1]?.roles).toEqual([])
    f.fail["disable-user"] = "You can't disable or forget your own account."
    const refused = await post(web, "/app/admin/access", {
      section: "people",
      action: "disable-user",
      email: "owner@example.com"
    })
    expect(refused.body).toContain(`role="alert">You can&#39;t disable`)

    await post(web, "/app/admin/access", {
      section: "people",
      action: "create-role",
      name: "viewer",
      description: "Looks",
      permissions: ["models:read", "bogus"]
    })
    const got = last(f)
    const roles = obj(got.policy).roles as Array<Record<string, unknown>>
    expect(got.action).toBe("apply-policy")
    expect(got.expectedPolicyRevision).toBe("abc123")
    expect(roles.length).toBe(3)
    expect(roles[2]?.permissions).toEqual(["models:read"])
    await post(web, "/app/admin/access", { section: "people", action: "default-role", name: "" })
    expect(obj(last(f).policy).defaultRole).toBeNull()
  })

  test("changes browser access through the API", async () => {
    const { web, f } = adminUI("models:read", "access:read", "access:manage")
    const body = (await get(web, "/app/admin?section=access&edit=google")).body
    for (const want of [
      `value="google" placeholder="google" readonly`,
      `value="https://accounts.google.com"`,
      `name="clientSecret" required autocomplete="new-password" placeholder="Re-enter to save">`,
      "Removing the last one disables browser access.",
      `defaultRole&#34;: &#34;chat`,
      `name="revision" value="abc123"`,
      "Confirm clear"
    ])
      expect(body).toContain(want)
    await post(web, "/app/admin/access", {
      section: "access",
      action: "save-provider",
      provider: "oidc",
      origin: "https://lb.example.com",
      registrationId: "google",
      registrationName: "Google",
      issuer: "https://accounts.google.com",
      clientId: "cid",
      publicClient: "1",
      permissions: ["models:read", "inference:chat"]
    })
    const sent = JSON.stringify(f.sent[0])
    expect(sent).toContain(`"action":"upsert-oidc"`)
    expect(sent).toContain(`"clientAuthentication":{"kind":"none"}`)
    expect(sent).toContain(`"permissions":["inference:chat","models:read"]`)
    const bad = await post(web, "/app/admin/access", { section: "access", action: "apply-policy", policy: "{nope" })
    expect(bad.body).toContain("The policy is not valid JSON.")
    await post(web, "/app/admin/access", { section: "access", action: "clear-policy", revision: "abc123" })
    expect(last(f).action).toBe("clear-policy")
    expect(last(f).expectedPolicyRevision).toBe("abc123")
  })

  test("shows a new key's secret once", async () => {
    const { web, f } = adminUI("models:read", "keys:read", "keys:manage")
    f.reply.create = `{"key":{},"secret":"lb_sekret_value"}`
    const w = await post(web, "/app/admin/keys", {
      action: "create",
      name: "ci",
      expiresDays: "30",
      scopes: "models:read"
    })
    expect(f.sent[0]?.name).toBe("ci")
    expect(f.sent[0]?.expiresDays).toBe(30)
    expect(f.sent[0]?.scopes).toEqual(["models:read"])
    expect(w.body).toContain(`aria-label="New API key secret" hx-history="false"`)
    expect((await get(web, "/app/admin?section=keys")).headers.get("Cache-Control")).toBe("no-store")
    expect(w.body).toContain("lb_sekret_value")
    expect(w.body).toContain("Copy this secret now")
    expect(w.headers.get("Cache-Control")).toBe("no-store")
    expect((await get(web, "/app/admin?section=keys")).body).not.toContain("lb_sekret_value")
    const frac = await post(web, "/app/admin/keys", { action: "create", name: "x", expiresDays: "1.5" })
    expect(frac.body).toContain("whole number of days")
    const body = (await get(web, "/app/admin?section=keys")).body
    expect(body.split(">Rotate</summary>").length - 1).toBe(1)
    expect(body).toContain("The current secret will stop working immediately.")
    const reader = adminUI("models:read", "keys:read")
    expect((await post(reader.web, "/app/admin/keys", { action: "revoke", keyId: "key_1" })).status).toBe(403)
  })

  test("edits a key's scopes in its own sheet", async () => {
    const { web } = adminUI("keys:read", "keys:manage", "access:read")
    const body = (await get(web, "/app/admin?section=keys")).body
    for (const want of [
      `data-open-sheet="new-key" aria-haspopup="dialog"`,
      `<dialog id="new-key" class="sheet`,
      `<ul class="list-group" aria-label="API keys">`,
      `<nav aria-label="Administration" class="segmented`,
      `>People</a>`,
      `>Access</a>`
    ])
      expect(body).toContain(want)
  })

  test("shows the API's refusal to lock everyone out", async () => {
    const { web, f } = adminUI("access:read", "access:manage")
    f.fail["apply-policy"] = POLICY_LOCKOUT_MESSAGE
    const out = await post(web, "/app/admin/access", {
      section: "access",
      action: "apply-policy",
      revision: "abc123",
      policy: `{"roles":[],"bindings":[],"defaultRole":null}`
    })
    expect(out.body).toContain(POLICY_LOCKOUT_MESSAGE)
  })

  const page = async (access: string) => {
    const { web, f } = adminUI("access:read", "access:manage")
    f.access = access
    return (await get(web, "/app/admin?section=access")).body
  }

  test("says how many bindings match nobody", async () => {
    expect(await page(ADMIN_ACCESS)).not.toContain("data-unbound-bindings")
    const got = await page(ADMIN_ACCESS.replace(`"emailDelivery":null,`, `"emailDelivery":null,"unboundBindings":3,`))
    for (const want of [
      "3 bindings and invitations",
      "local-base access bindings adopt --issuer &lt;issuer&gt;",
      "grant nothing"
    ])
      expect(got).toContain(want)
  })

  test("shows who can sign in and who has", async () => {
    const plain = await page(ADMIN_ACCESS)
    expect(plain).not.toContain("data-open-sign-in")
    expect(plain).not.toContain("data-signed-in")
    const got = await page(
      ADMIN_ACCESS.replace(
        `"emailDelivery":null,`,
        `"emailDelivery":null,"openSignIn":"Anyone who can sign in through Google gets: inference:chat.","signedIn":[{"email":"someone@example.org","issuer":"https://accounts.example.org","lastSeen":"2026-11-02T20:00:00Z"},{"issuer":"https://accounts.example.org","lastSeen":"2026-11-01T20:00:00Z"}],`
      )
    )
    for (const want of [
      "Anyone who can sign in through Google gets: inference:chat.",
      "someone@example.org",
      "https://accounts.example.org",
      "2026-11-02T20:00:00Z",
      "An account with no verified address"
    ])
      expect(got).toContain(want)
  })

  test("gives the starter policy no default role", async () => {
    const { web, f, who } = adminUI("access:read", "access:manage")
    who.p = {
      ...who.p,
      identity: { issuer: "https://accounts.example.org", subject: "o", verifiedEmail: "owner@example.org" }
    }
    const w = await post(web, "/app/admin/access", { action: "starter-policy" })
    expect(w.status).toBe(200)
    expect(f.sent.length).toBe(1)
    expect(f.sent[0]?.action).toBe("apply-policy")
    const policy = obj(f.sent[0]?.policy)
    expect("defaultRole" in policy).toBe(true)
    expect(policy.defaultRole).toBeNull()
    const bindings = policy.bindings as Array<Record<string, unknown>>
    expect(bindings.length).toBe(1)
    expect(bindings[0]?.email).toBe("owner@example.org")
    expect(bindings[0]?.role).toBe("admin")
    expect(JSON.stringify(policy.roles)).toContain("member")
  })

  test("says so when saving a role that doesn't exist, and sends nothing", async () => {
    const { web, f } = adminUI("models:read", "access:read", "access:manage")
    const before = f.sent.length
    const send = (name: string, description: string) =>
      post(
        web,
        "/app/admin/access",
        { section: "people", action: "save-role", name, description },
        {
          edit: (h) => h.set("Sec-Fetch-Site", "same-origin")
        }
      )
    const out = (await send("ghost", "x")).body
    expect(out).toContain("No role named ghost.")
    expect(out).not.toContain("Role ghost saved.")
    expect(f.sent.length).toBe(before)
    await send("chat", "Talks")
    expect(f.sent.length).toBe(before + 1)
    expect(f.sent[before]?.action).toBe("apply-policy")
  })
})
