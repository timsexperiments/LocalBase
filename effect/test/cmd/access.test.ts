// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { saveProfile } from "../../src/acquire/profiles.ts"
import { saveAccess } from "../../src/auth/access.ts"
import { createLocalSession, findLocalSession, revokeAllLocal } from "../../src/auth/local.ts"
import { createSession, findSession } from "../../src/auth/users.ts"
import { findError } from "../../src/cli/printable.ts"
import * as root from "../../src/root/root.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"
import { auditLog, busyPort, cliOn, configuredRoot, onStore, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const ORIGIN = "https://lb.example.com"
const A = "https://a.example.com"
const B = "https://b.example.com"
const C = "https://c.example.com"

// One variable for every secret the commands read from the environment.
const SECRET = "a-secret-for-the-test"
beforeAll(() => void (process.env["ACCESS_TEST_SECRET"] = SECRET))
afterAll(() => void delete process.env["ACCESS_TEST_SECRET"])

const emailConfigure = (host = "smtp.example", port = "587") => [
  "access",
  "email",
  "configure",
  "--host",
  host,
  "--port",
  port,
  "--security",
  "starttls",
  "--username",
  "user",
  "--password-env",
  "ACCESS_TEST_SECRET",
  "--from",
  "sender@example.com"
]

const oidcAdd = (id: string, issuer: string, ...more: Array<string>) => [
  "access",
  "oidc",
  "add",
  "--id",
  id,
  "--name",
  "P",
  "--issuer",
  issuer,
  "--client-id",
  "x",
  "--public-client",
  "--origin",
  "https://lb.example.com",
  ...more
]

const magicAdd = (id: string) => ["access", "magic-link", "add", "--id", id, "--name", "Email", "--origin", ORIGIN]

const starter = ["access", "policy", "starter", "--email", "owner@example.com"]
const invite = (email: string, ...more: Array<string>) => [
  "access",
  "users",
  "invite",
  "--email",
  email,
  "--roles",
  "member",
  ...more
]

const configuredCli = async () => {
  const dir = await configuredRoot(box.path())
  const file = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "(none)")
  const cli = cliOn(dir)
  const refused = async (code: number, want: string, ...args: Array<string>) => {
    const got = await cli.run(...args)
    expect({ args, code: got.code, out: got.out }).toEqual({ args, code, out: expect.stringContaining(want) })
  }
  return { dir, file, refused, ...cli }
}

describe("access providers", () => {
  test("a refused change says why and writes nothing", async () => {
    const { dir, file, ok, refused } = await configuredCli()
    const saved = () => file("ui-access.json")
    await refused(2, "Configure email delivery before enabling magic-link authentication.", ...magicAdd("email"))
    await refused(
      2,
      "provider: invalid Cloudflare Access settings",
      ...["access", "cloudflare", "--team-domain", "Bad", "--audience", "aud", "--origin", ORIGIN]
    )
    await refused(2, "Expected an HTTPS OIDC issuer", ...oidcAdd("idp", "http://id.example.com"))
    expect(saved()).toBe("(none)")
    writeFileSync(join(dir, "email-delivery.json"), "{", { mode: 0o600 })
    await refused(1, "Invalid email-delivery.json.", ...magicAdd("email"))
    expect(saved()).toBe("(none)")

    await ok(...emailConfigure())
    await ok(...magicAdd("email"))
    const before = saved()
    await refused(2, "Remove magic-link registration email before adding another.", ...magicAdd("email2"))
    // The remove commands look only at registrations of their own kind.
    await refused(2, "OpenID Connect registration email not found.", "access", "oidc", "remove", "email")
    await refused(2, "Magic-link registration other not found.", "access", "magic-link", "remove", "other")
    expect(saved()).toBe(before)
  }, 60_000)

  test("permissions are kept when omitted, and removing the last registration disables access", async () => {
    const { file, ok } = await configuredCli()
    const saved = () => file("ui-access.json")
    const kept = `"permissions": [\n    "models:read"\n  ]`
    await ok(...oidcAdd("idp", A, "--permissions", "models:read"))
    await ok(
      "access",
      "cloudflare",
      "--team-domain",
      "team.cloudflareaccess.com",
      "--audience",
      "aud",
      "--origin",
      ORIGIN
    )
    expect(saved()).toContain(`"cloudflare-access"`)
    expect(saved()).toContain(kept)
    await ok(...emailConfigure())
    await ok(...magicAdd("email"))
    expect(saved()).not.toContain(`"cloudflare-access"`)
    expect(saved()).toContain(kept)
    expect(await ok("access", "magic-link", "remove", "email")).toContain("Removed email and disabled browser access.")
    expect(saved()).toBe("(none)")
  }, 60_000)

  test("email delivery replaces an unreadable file and stays while magic links need it", async () => {
    const { dir, file, ok, refused } = await configuredCli()
    const saved = () => file("email-delivery.json")
    writeFileSync(join(dir, "email-delivery.json"), "{", { mode: 0o600 })
    await ok(...emailConfigure())
    expect(saved()).toContain(`"host": "smtp.example"`)
    await ok(...magicAdd("email"))
    await refused(
      2,
      "Remove the magic-link registration before disabling email delivery.",
      "access",
      "email",
      "disable"
    )
    expect(saved()).not.toBe("(none)")
    await ok("access", "magic-link", "remove", "email")
    expect(await ok("access", "email", "disable")).toContain("Disabled email delivery.")
    expect(saved()).toBe("(none)")
    expect(await ok("access", "email", "disable")).toContain("Email delivery was already disabled.")
  }, 60_000)
})

describe("access users invite", () => {
  test("an invitation gives the sign-in page, and sends nothing unasked", async () => {
    const { ok, json, refused } = await configuredCli()
    await ok(...oidcAdd("a", A))
    await ok(...starter)
    expect(await json(...invite("one@example.com"))).toMatchObject({
      signInUrl: `${ORIGIN}/app/login`,
      emailDelivered: false
    })
    await refused(2, "Configure email delivery before sending", ...invite("two@example.com", "--send-email"))
    expect(await ok("--json", "access", "users", "list")).not.toContain("two@example.com")
  }, 60_000)

  test("an invitation whose email fails says so without the secret", async () => {
    const { ok, run: r } = await configuredCli()
    const port = await busyPort()
    port.close()
    await ok(...oidcAdd("a", A))
    await ok(...emailConfigure("127.0.0.1", port.port))
    await ok(...starter)
    const got = await r(...invite("invited@example.com", "--send-email"))
    expect(got.code).toBe(0)
    expect(got.out).toContain("Invited invited@example.com, but the email could not be sent. Sign in at ")
    expect(got.out).not.toContain(SECRET)
  }, 60_000)
})

describe("access policy", () => {
  /** Writes a policy of one admin role with these bindings, and returns the apply command. */
  const applying = (bindings: string) => {
    const file = box.path("policy.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      `{"roles":[{"name":"admin","description":"Admin","permissions":["access:manage","access:read"]},{"name":"member","description":"Member","permissions":["models:read"]}],` +
        `"bindings":[${bindings}],"defaultRole":null}`,
      { mode: 0o600 }
    )
    return ["access", "policy", "apply", "--file", file]
  }
  const binding = (email: string, issuer?: string) =>
    JSON.stringify({ kind: "email", role: "admin", email, ...(issuer === undefined ? {} : { issuer }) })

  test("apply refuses a binding it cannot place, and stores nothing", async () => {
    const { ok, refused } = await configuredCli()
    await ok(...oidcAdd("a", A))
    await ok(...oidcAdd("b", B))
    const shown = () => ok("--json", "access", "policy", "show")
    const before = await shown()
    await refused(
      2,
      `${C} is not a configured sign-in provider; these are: ${A}, ${B}.`,
      ...applying(binding("owner@example.com", C))
    )
    // The refusal names the normalized address.
    await refused(2, "A binding for owner@example.com must name", ...applying(binding("Owner@Example.COM")))
    expect(await shown()).toBe(before)
    await ok(...applying(binding("owner@example.com", B)))
  }, 60_000)

  const NEEDS = "must name the sign-in provider that vouches for it"
  const UNKNOWN = `${C} is not a configured sign-in provider`

  test("every command's issuer refusal is bad input", async () => {
    const { ok, refused } = await configuredCli()
    await refused(2, "no provider is", "access", "bindings", "adopt", "--issuer", C)
    await ok(...oidcAdd("a", A))
    await ok(...oidcAdd("b", B))
    await refused(2, NEEDS, ...starter)
    await refused(2, UNKNOWN, ...starter, "--issuer", C)
    await ok(...starter, "--issuer", A)
    await refused(2, NEEDS, ...invite("friend@example.com"))
    await refused(2, UNKNOWN, ...invite("friend@example.com", "--issuer", C))
    await refused(2, UNKNOWN, "access", "bindings", "adopt", "--issuer", C)
  }, 60_000)

  test("test reports what a policy gives an identity", async () => {
    const { ok, json, refused } = await configuredCli()
    const args = ["access", "policy", "test", "--issuer", A, "--subject", "s", "--email", "owner@example.com"]
    await refused(2, "Configure a browser identity provider first.", ...args)
    await ok(...oidcAdd("a", A, "--permissions", "models:read"))
    expect(await json(...args)).toEqual({ policyConfigured: false, matchedRoles: [], permissions: ["models:read"] })
    await ok(...starter)
    expect(await json(...args)).toMatchObject({ policyConfigured: true, matchedRoles: ["admin"] })
  }, 60_000)

  test("clear needs no provider", async () => {
    const { dir, ok, json } = await configuredCli()
    expect(await ok("access", "policy", "clear")).toContain("Browser access policy was already clear.")
    await ok(...oidcAdd("a", A))
    await ok(...starter)
    await ok("access", "disable")
    const before = auditLog(dir).length
    expect(await json("access", "policy", "clear")).toMatchObject({ cleared: true })
    expect(auditLog(dir).length).toBe(before + 1)
    expect(await json("access", "policy", "show")).toEqual({ policy: null })
  }, 60_000)

  test("saving what is already saved writes no audit record", async () => {
    const { dir, ok } = await configuredCli()
    const records = async (args: Array<string>) => {
      const before = auditLog(dir).length
      await ok(...args)
      return auditLog(dir).length - before
    }
    const friend = ["--email", "friend@example.com"]
    const cloudflare = ["access", "cloudflare", "--team-domain", "team.cloudflareaccess.com", "--audience", "aud"]
    const repeated: ReadonlyArray<Array<string>> = [
      oidcAdd("a", A),
      emailConfigure(),
      applying(binding("owner@example.com")),
      [...cloudflare, "--origin", ORIGIN]
    ]
    for (const args of repeated) {
      expect(await records(args)).toBe(1)
      expect(await records(args)).toBe(0)
    }
    await ok(...invite("friend@example.com"))
    for (const args of [
      ["access", "users", "roles", ...friend, "--roles", "member,admin"],
      ["access", "users", "disable", ...friend],
      ["access", "users", "enable", ...friend]
    ]) {
      expect(await records(args)).toBe(1)
      expect(await records(args)).toBe(0)
    }
    expect(await records(["access", "users", "remove", ...friend])).toBe(1)
  }, 60_000)
})

/** A new local session on the root's database: its token and id. */
const newLocalSession = (db: string): Promise<{ readonly token: string; readonly id: string }> =>
  onStore(db, (st) => createLocalSession(st))

describe("session audit", () => {
  // The sign-in link and session commands each write their own record: login-link issues one (its link
  // id, never the token), login-link --revoke ends every local session (a count), sessions revoke <id>
  // ends one (its id, and a count of 1), and sessions revoke --all ends every session.
  test("the session commands are audited", async () => {
    const dir = await configuredRoot(box.path())
    const db = join(dir, "local-base.db")
    const { ok } = cliOn(dir)
    const last = (want: string) => {
      const evs = auditLog(dir)
      expect(evs[evs.length - 1]?.eventName).toBe(want)
      return evs[evs.length - 1]?.attributes ?? {}
    }
    await ok("access", "login-link")
    let a = last("audit.local-login-issued")
    expect(a["actor_kind"]).toBe("cli")
    expect(a["forced"]).toBe(false)
    expect(typeof a["link_id"] === "string" && a["link_id"] !== "").toBe(true)

    const one = (await newLocalSession(db)).id
    await newLocalSession(db)
    await ok("access", "sessions", "revoke", one)
    a = last("audit.local-sessions-revoked")
    expect([a["session_id"], a["count"], a["actor_kind"]]).toEqual([one, 1, "cli"])

    await ok("access", "login-link", "--revoke")
    a = last("audit.local-sessions-revoked")
    expect([a["session_id"], a["count"], a["actor_kind"]]).toEqual([undefined, 1, "cli"])

    await newLocalSession(db)
    await newLocalSession(db)
    await ok("access", "sessions", "revoke", "--all")
    a = last("audit.sessions-revoked")
    expect([a["count"], a["actor_kind"]]).toEqual([2, "cli"])
  }, 60_000)
})

describe("sessions revoke", () => {
  // A session whose id starts with '-' can be revoked, written after the separator.
  test("revoke a session whose ID starts with a dash", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    const { token, id } = await newLocalSession(r.db)
    const dashed = "-AnZqiOlvvn8"
    await onStore(r.db, (st) => st.sql`UPDATE local_sessions SET id = ${dashed} WHERE id = ${id}`)
    const got = await runApp(["--root", dir, "--json", "access", "sessions", "revoke", dashed])
    expect({ code: got.code, out: got.out }).toEqual({ code: 0, out: got.out })
    expect(await onStore(r.db, (st) => findLocalSession(st, token))).toBeUndefined()
  })

  // New ids cannot be mistaken for options, whoever types them.
  test("new session ids never start with a dash", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    for (let i = 0; i < 200; i++) {
      const { id } = await newLocalSession(r.db)
      expect(id.startsWith("-")).toBe(false)
      await onStore(r.db, (st) => revokeAllLocal(st.sql))
    }
  }, 60_000)

  // `revoke --all` ends every session; it takes no id, and needs one or the other.
  test("revoke all sessions command", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    const identity = { issuer: "https://i", subject: "s", verifiedEmail: "" }
    const token = await onStore(r.db, (st) => createSession(st, "owner", identity))
    const revoke = (...args: Array<string>) =>
      runApp(["--root", dir, "--json", "access", "sessions", "revoke", ...args])
    expect((await revoke()).code).not.toBe(0)
    expect((await revoke("--all", "some-id")).code).not.toBe(0)
    const all = await revoke("--all")
    expect(all.code).toBe(0)
    expect(all.out).toContain(`"revoked":1`)
    expect(await onStore(r.db, (st) => findSession(st, token, new Set(["https://i"])))).toBeUndefined()
  })
})

describe("settings writers", () => {
  // The settings writers refuse a link planted where their file goes, and leave its target alone; a
  // normal root's file is written private.
  test.each([
    [
      "ui-access.json",
      "ui-access.json",
      (dir: string): Effect.Effect<unknown, unknown> =>
        saveAccess(dir, {
          provider: {
            kind: "cloudflare-access",
            teamDomain: "team.cloudflareaccess.com",
            audience: "aud",
            registrations: []
          },
          origin: "https://lb.example.com",
          permissions: ["models:read"]
        })
    ],
    [
      "auth profiles",
      join("credentials", "auth-profiles.json"),
      (dir: string): Effect.Effect<unknown, unknown> =>
        saveProfile(dir, { id: "vendor", origins: ["https://cdn.example.com"], headers: { "X-Key": "secret" } })
    ]
  ] as const)("settings writers refuse a planted link: %s", async (_name, rel, write) => {
    const scratch = box.path("scratch")
    mkdirSync(scratch, { recursive: true })
    const target = join(scratch, "victim")
    const content = "someone's own file\n"
    writeFileSync(target, content, { mode: 0o644 })
    const dir = box.path("planted")
    const path = join(dir, rel)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    symlinkSync(target, path)
    const refused = await run(Effect.result(write(dir)))
    expect(
      Result.isFailure(refused) && findError(refused.failure, (x) => x instanceof UnsafeFileError) !== undefined
    ).toBe(true)
    expect(readFileSync(target, "utf8")).toBe(content)
    // A normal root writes, private.
    const clean = box.path("clean")
    mkdirSync(clean, { recursive: true })
    await run(write(clean))
    expect(statSync(join(clean, rel)).mode & 0o777).toBe(0o600)
  })
})
