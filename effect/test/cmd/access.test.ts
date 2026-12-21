// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: access_tree_test.go, access_providers_test.go, access_email_test.go,
// access_users_invite_test.go, invite_email_test.go, access_policy_normalize_test.go,
// access_policy_test_cmd_test.go, access_unchanged_test.go, access_policy_issuers_test.go,
// session_audit_test.go and dash_args_test.go's session tests.
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join } from "node:path"
import { saveProfile } from "../../src/acquire/profiles.ts"
import { saveAccess } from "../../src/auth/access.ts"
import { createLocalSession, findLocalSession, revokeAllLocal } from "../../src/auth/local.ts"
import { createSession, findSession } from "../../src/auth/users.ts"
import type { Command } from "../../src/cli/cli.ts"
import { findError } from "../../src/cli/printable.ts"
import { accessCommand } from "../../src/cmd/access.ts"
import * as root from "../../src/root/root.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"
import * as Store from "../../src/store/store.ts"
import { goQuote } from "../../src/termsafe/termsafe.ts"
import { configuredRoot, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** A store on the database at path, for f; closed after. */
const withStore = <A, E>(path: string, f: (st: Store.Store) => Effect.Effect<A, E>) =>
  run(
    Effect.scoped(
      Effect.flatMap(
        Effect.acquireRelease(Store.open(path), (s) => Effect.ignore(s.close)),
        f
      )
    )
  )

/** The root's audit records, as JSON objects. */
const auditRecords = (dir: string): Array<{ eventName: string; attributes: Record<string, unknown> }> => {
  const file = join(dir, "logs", "audit.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const ev = JSON.parse(l) as { eventName: string; attributes?: Record<string, unknown> } // an audit record
      return { eventName: ev.eventName, attributes: ev.attributes ?? {} }
    })
}

/** runner: commands on one root. ok fails the test on a non-zero exit. */
const runner = (dir: string) => {
  const r = (...args: Array<string>) => runApp(["--root", dir, ...args])
  const ok = async (...args: Array<string>) => {
    const got = await r(...args)
    if (got.code !== 0) throw new Error(`${args.join(" ")}: exit ${got.code}, ${got.out}`)
    return got.out
  }
  return { run: r, ok }
}

/** The access tree as text, in Go's format: each command's fields, then the help it prints. */
const accessTree = async (): Promise<string> => {
  let b = ""
  const walk = async (path: Array<string>, c: Command<unknown>) => {
    const subs = (c.sub ?? []).map((s) => s.name)
    b += `== ${path.join(" ")}\nsummary ${goQuote(c.summary ?? "")}\nusage ${goQuote(c.usage ?? "")}\n`
    b += `args ${c.minArgs ?? 0}-${c.maxArgs ?? 0} id=${c.idArg === true}\n`
    b += `run=${c.run !== undefined} exitCodeFor=${c.exitCodeFor !== undefined} inputExit=${c.inputExitCode ?? 0}\n`
    b += `subs [${subs.join(" ")}]\n`
    for (const o of c.options ?? []) {
      b += `option {Name:${o.name} Alias:${o.alias ?? ""} Bool:${o.bool === true} Repeatable:${o.repeatable === true} Value:${o.value ?? ""} Help:${o.help ?? ""} Default:${o.default ?? ""}}\n`
    }
    for (const e of c.examples ?? []) b += `example ${goQuote(e)}\n`
    const r = await runApp([...path, "--help"])
    b += `help exit ${r.code}:\n${r.out}\n`
    for (const s of c.sub ?? []) await walk([...path, s.name], s)
  }
  await walk(["access"], accessCommand())
  return b
}

describe("access_tree_test.go", () => {
  // The access command tree, every command's fields and help, is exactly Go's golden one.
  // LOCALBASE_UPDATE_GOLDEN=1 rewrites the golden.
  test("TestTheAccessCommandTreeIsUnchanged", async () => {
    const got = await accessTree()
    const path = join(import.meta.dir, "testdata", "access_tree.golden")
    if (process.env["LOCALBASE_UPDATE_GOLDEN"] === "1") writeFileSync(path, got)
    const want = readFileSync(path, "utf8").split("\n")
    const lines = got.split("\n")
    for (let i = 0; i < Math.max(want.length, lines.length); i++) {
      expect({ line: i + 1, got: lines[i] }).toEqual({ line: i + 1, got: want[i] })
    }
  }, 60_000)
})

describe("access_providers_test.go", () => {
  // The provider commands say why a change was refused in their own words, and a refused change writes
  // nothing.
  test("TestProviderCommandsSayWhyAChangeWasRefused", async () => {
    process.env["PROVIDERS_TEST_SMTP_PASSWORD"] = "pw"
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    const origin = ["--origin", "https://lb.example.com"]
    const accessFile = join(dir, "ui-access.json")
    const saved = () => (existsSync(accessFile) ? readFileSync(accessFile, "utf8") : "(none)")
    const refused = async (want: string, ...args: Array<string>) => {
      const before = saved()
      const got = await r(...args)
      expect({ args, code: got.code, has: got.out.includes(want) }).toEqual({ args, code: 2, has: true })
      expect(saved()).toBe(before)
    }
    try {
      await refused(
        "Configure email delivery before enabling magic-link authentication.",
        ...["access", "magic-link", "add", "--id", "email", "--name", "Email", ...origin]
      )
      await refused(
        "provider: invalid Cloudflare Access settings",
        ...["access", "cloudflare", "--team-domain", "Bad", "--audience", "aud", ...origin]
      )
      await refused(
        "Expected an HTTPS OIDC issuer without credentials, query, or fragment.",
        ...[
          "access",
          "oidc",
          "add",
          "--id",
          "idp",
          "--name",
          "Provider",
          "--issuer",
          "http://id.example.com",
          "--client-id",
          "c",
          "--public-client",
          ...origin
        ]
      )

      // An email delivery file that can't be read is said as such, exit 1, and nothing is written.
      writeFileSync(join(dir, "email-delivery.json"), "{", { mode: 0o600 })
      {
        const before = saved()
        const got = await r("access", "magic-link", "add", "--id", "email", "--name", "Email", ...origin)
        expect(got.code).toBe(1)
        expect(got.out).toContain("Invalid email-delivery.json. Configure email delivery again with the LocalBase CLI.")
        expect(saved()).toBe(before)
      }

      await ok(
        "access",
        "email",
        "configure",
        "--host",
        "smtp.example",
        "--port",
        "587",
        "--security",
        "starttls",
        "--username",
        "user",
        "--password-env",
        "PROVIDERS_TEST_SMTP_PASSWORD",
        "--from",
        "sender@example.com"
      )
      await ok("access", "magic-link", "add", "--id", "email", "--name", "Email", ...origin)
      await refused(
        "Remove magic-link registration email before adding another.",
        ...["access", "magic-link", "add", "--id", "email2", "--name", "Email", ...origin]
      )
      // The remove commands look only at registrations of their own kind.
      await refused("OpenID Connect registration email not found.", "access", "oidc", "remove", "email")
      await refused("Magic-link registration other not found.", "access", "magic-link", "remove", "other")

      // Without --permissions a provider command keeps the current set; Cloudflare replaces the
      // registrations and keeps them too.
      await ok(
        "access",
        "oidc",
        "add",
        "--id",
        "idp",
        "--name",
        "Provider",
        "--issuer",
        "https://id.example.com",
        "--client-id",
        "c",
        "--public-client",
        "--permissions",
        "models:read",
        ...origin
      )
      await ok("access", "cloudflare", "--team-domain", "team.cloudflareaccess.com", "--audience", "aud", ...origin)
      const kept = `"permissions": [\n    "models:read"\n  ]`
      expect(saved()).toContain(`"cloudflare-access"`)
      expect(saved()).toContain(kept)
      await ok("access", "magic-link", "add", "--id", "email", "--name", "Email", ...origin)
      expect(saved()).toContain(`"magic-link"`)
      expect(saved()).not.toContain(`"cloudflare-access"`)
      expect(saved()).toContain(kept)

      // Removing the last registration turns browser access off.
      expect(await ok("access", "magic-link", "remove", "email")).toContain(
        "Removed email and disabled browser access."
      )
      expect(saved()).toBe("(none)")
    } finally {
      delete process.env["PROVIDERS_TEST_SMTP_PASSWORD"]
    }
  }, 60_000)
})

const emailConfigure = (host: string, port: string, passwordEnv: string) => [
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
  passwordEnv,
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

describe("access_email_test.go", () => {
  // configure replaces a file it can't read, and disable is refused, writing nothing, while a magic-link
  // registration needs email delivery.
  test("TestEmailCommandsKeepTheirRules", async () => {
    process.env["EMAIL_TEST_SMTP_PASSWORD"] = "pw"
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    const file = join(dir, "email-delivery.json")
    const saved = () => (existsSync(file) ? readFileSync(file, "utf8") : "(none)")
    try {
      writeFileSync(file, "{", { mode: 0o600 })
      await ok(...emailConfigure("smtp.example", "587", "EMAIL_TEST_SMTP_PASSWORD"))
      expect(saved()).toContain(`"host": "smtp.example"`)
      await ok("access", "magic-link", "add", "--id", "email", "--name", "Email", "--origin", "https://lb.example.com")
      const before = saved()
      const got = await r("access", "email", "disable")
      expect(got.code).toBe(2)
      expect(got.out).toContain("Remove the magic-link registration before disabling email delivery.")
      expect(saved()).toBe(before)
      await ok("access", "magic-link", "remove", "email")
      expect(await ok("access", "email", "disable")).toContain("Disabled email delivery.")
      expect(saved()).toBe("(none)")
      expect(await ok("access", "email", "disable")).toContain("Email delivery was already disabled.")
    } finally {
      delete process.env["EMAIL_TEST_SMTP_PASSWORD"]
    }
  }, 60_000)
})

describe("access_users_invite_test.go", () => {
  test("TestAnInviteGivesTheSignInPage", async () => {
    const dir = await configuredRoot(box.path())
    const { ok } = runner(dir)
    const origin = "https://lb.example.com"
    await ok(...oidcAdd("a", "https://a.example.com"))
    await ok("access", "policy", "starter", "--email", "owner@example.com")
    const json = await ok("--json", "access", "users", "invite", "--email", "one@example.com", "--roles", "member")
    expect(json).toContain(`"signInUrl":"${origin}/app/login"`)
    expect(json).toContain(`"emailDelivered":false`)
    expect(await ok("access", "users", "invite", "--email", "two@example.com", "--roles", "member")).toContain(
      `Invited two@example.com. Sign in at ${origin}/app/login`
    )
  }, 60_000)

  // --send-email needs email delivery: with none it's bad input (exit 2); with a file that can't be read
  // it says so (exit 1), and invites nobody either way.
  test("TestAnInviteThatMustSendNeedsReadableEmail", async () => {
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    await ok(...oidcAdd("a", "https://a.example.com"))
    await ok("access", "policy", "starter", "--email", "owner@example.com")
    const invite = ["access", "users", "invite", "--email", "one@example.com", "--roles", "member", "--send-email"]
    let got = await r(...invite)
    expect(got.code).toBe(2)
    expect(got.out).toContain("Configure email delivery before sending an invitation email.")
    writeFileSync(join(dir, "email-delivery.json"), "{", { mode: 0o600 })
    got = await r(...invite)
    expect(got.code).toBe(1)
    expect(got.out).toContain("Invalid email-delivery.json. Configure email delivery again with the LocalBase CLI.")
    expect((await r("--json", "access", "users", "list")).out).not.toContain("one@example.com")
  }, 60_000)
})

/** A loopback port nothing listens on: one the system handed out, then let go. */
const unusedPort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
      const a = s.address()
      const port = typeof a === "object" && a !== null ? a.port : 0
      s.close(() => resolve(port))
    })
  })

describe("invite_email_test.go", () => {
  test("TestAnInviteWhoseEmailFailsSaysSo", async () => {
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    // An SMTP server that isn't there: every send fails.
    const port = String(await unusedPort())
    const issuer = "https://identity.example"
    const origin = "https://lb.example"
    const invited = "invited@example.com"
    process.env["INVITE_TEST_CLIENT_SECRET"] = "a-client-secret-for-the-test"
    process.env["INVITE_TEST_SMTP_PASSWORD"] = "an-smtp-password-for-the-test"
    try {
      await ok(
        "access",
        "oidc",
        "add",
        "--id",
        "idp",
        "--name",
        "Provider",
        "--issuer",
        issuer,
        "--client-id",
        "client",
        "--client-secret-env",
        "INVITE_TEST_CLIENT_SECRET",
        "--origin",
        origin
      )
      await ok(...emailConfigure("127.0.0.1", port, "INVITE_TEST_SMTP_PASSWORD"))
      await ok("access", "policy", "starter", "--email", "owner@example.com", "--issuer", issuer)
      const got = await r(
        "access",
        "users",
        "invite",
        "--email",
        invited,
        "--roles",
        "admin",
        "--issuer",
        issuer,
        "--send-email"
      )
      expect(got.code).toBe(0)
      expect(got.out).toContain(`Invited ${invited}, but the email could not be sent. Sign in at `)
      expect(got.out).not.toContain("an-smtp-password-for-the-test")
    } finally {
      delete process.env["INVITE_TEST_CLIENT_SECRET"]
      delete process.env["INVITE_TEST_SMTP_PASSWORD"]
    }
  }, 60_000)
})

describe("access_policy_normalize_test.go", () => {
  test("TestPolicyApplyBindsTheNormalizedPolicy", async () => {
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    await ok(...oidcAdd("a", "https://a.example.com").map((v) => (v === "x" ? "c" : v)))
    await ok(...oidcAdd("b", "https://b.example.com").map((v) => (v === "x" ? "c" : v)))
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const file = join(tmp, "policy.json")
    writeFileSync(
      file,
      `{"roles":[{"name":"admin","description":"Admin","permissions":["access:manage","access:read"]}],` +
        `"bindings":[{"kind":"email","role":"admin","email":"Owner@Example.COM"}],"defaultRole":null}`,
      { mode: 0o600 }
    )
    const got = await r("access", "policy", "apply", "--file", file)
    expect(got.code).not.toBe(0)
    expect(got.out).toContain("A binding for owner@example.com must name the sign-in provider")
  }, 60_000)
})

describe("access_policy_test_cmd_test.go", () => {
  test("TestPolicyTestCommand", async () => {
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    const a = "https://a.example.com"
    const testArgs = [
      "--json",
      "access",
      "policy",
      "test",
      "--issuer",
      a,
      "--subject",
      "s",
      "--email",
      "owner@example.com"
    ]
    const none = await r(...testArgs)
    expect(none.code).toBe(2)
    expect(none.out).toContain("Configure a browser identity provider first.")
    await ok(...oidcAdd("a", a, "--permissions", "models:read"))
    let out = await ok(...testArgs)
    expect(out).toContain(`"matchedRoles":[]`)
    expect(out).toContain(`"permissions":["models:read"]`)
    expect(out).toContain(`"policyConfigured":false`)
    await ok("access", "policy", "starter", "--email", "owner@example.com")
    out = await ok(...testArgs)
    expect(out).toContain(`"matchedRoles":["admin"]`)
    expect(out).toContain(`"policyConfigured":true`)
    expect(await ok("access", "policy", "test", "--issuer", a, "--subject", "x")).toContain(
      "Matched 0 roles and 0 permissions."
    )
  }, 60_000)
})

describe("access_unchanged_test.go", () => {
  test("TestSavingWhatIsSavedWritesNoAuditLine", async () => {
    process.env["UNCHANGED_TEST_SMTP_PASSWORD"] = "pw"
    const dir = await configuredRoot(box.path())
    const { ok } = runner(dir)
    const lines = async (args: Array<string>) => {
      const before = auditRecords(dir).length
      await ok(...args)
      return auditRecords(dir).length - before
    }
    const origin = ["--origin", "https://lb.example.com"]
    const oidc = (name: string, perms: string) => [
      "access",
      "oidc",
      "add",
      "--id",
      "a",
      "--name",
      name,
      "--issuer",
      "https://a.example.com",
      "--client-id",
      "x",
      "--public-client",
      "--permissions",
      perms,
      ...origin
    ]
    const email = (host: string) => emailConfigure(host, "587", "UNCHANGED_TEST_SMTP_PASSWORD")
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const policy = (roles: string, bindings: string) => {
      const file = join(tmp, "policy.json")
      writeFileSync(file, `{"roles":[${roles}],"bindings":[${bindings}],"defaultRole":null}`, { mode: 0o600 })
      return ["access", "policy", "apply", "--file", file]
    }
    const chat = `{"name":"chat","description":"Chat","permissions":["inference:chat"]}`
    const admin = `{"name":"admin","description":"Admin","permissions":["access:manage","access:read"]}`
    const owner = `{"kind":"email","role":"admin","email":"owner@example.com"}`
    const domain = `{"kind":"email-domain","role":"chat","domain":"example.com"}`
    const cloudflare = (perms: string) => [
      "access",
      "cloudflare",
      "--team-domain",
      "team.cloudflareaccess.com",
      "--audience",
      "aud",
      "--permissions",
      perms,
      ...origin
    ]
    const steps: ReadonlyArray<readonly [string, () => Array<string>, number]> = [
      ["a registration", () => oidc("A", "inference:chat,models:read"), 1],
      ["the same again", () => oidc("A", "inference:chat,models:read"), 0],
      ["its permissions in another order", () => oidc("A", "models:read,inference:chat"), 0],
      ["its name changed", () => oidc("Renamed", "inference:chat,models:read"), 1],
      ["email delivery", () => email("smtp.example.com"), 1],
      ["the same again", () => email("smtp.example.com"), 0],
      ["another host", () => email("mail.example.com"), 1],
      ["a policy", () => policy(chat + "," + admin, owner + "," + domain), 1],
      ["the same again", () => policy(chat + "," + admin, owner + "," + domain), 0],
      ["its roles and bindings in another order", () => policy(admin + "," + chat, domain + "," + owner), 0],
      ["a binding fewer", () => policy(chat + "," + admin, owner), 1],
      ["Cloudflare", () => cloudflare("inference:chat"), 1],
      ["the same again", () => cloudflare("inference:chat"), 0],
      ["another permission", () => cloudflare("inference:chat,models:read"), 1]
    ]
    try {
      for (const [name, args, want] of steps) {
        expect({ name, lines: await lines(args()) }).toEqual({ name, lines: want })
      }
    } finally {
      delete process.env["UNCHANGED_TEST_SMTP_PASSWORD"]
    }
  }, 60_000)

  // The same roles, or the same status, writes no line.
  test("TestAPersonLeftAsTheyWereWritesNoAuditLine", async () => {
    const dir = await configuredRoot(box.path())
    const { ok } = runner(dir)
    await ok(...oidcAdd("a", "https://a.example.com"))
    await ok("access", "policy", "starter", "--email", "owner@example.com")
    await ok("access", "users", "invite", "--email", "friend@example.com", "--roles", "member")
    const friend = ["--email", "friend@example.com"]
    const steps: ReadonlyArray<readonly [string, Array<string>, number]> = [
      ["roles changed", ["access", "users", "roles", ...friend, "--roles", "member,admin"], 1],
      ["the same roles", ["access", "users", "roles", ...friend, "--roles", "member,admin"], 0],
      ["the same roles in another order", ["access", "users", "roles", ...friend, "--roles", "admin,member"], 0],
      ["disabled", ["access", "users", "disable", ...friend], 1],
      ["disabled again", ["access", "users", "disable", ...friend], 0],
      ["enabled", ["access", "users", "enable", ...friend], 1],
      ["enabled again", ["access", "users", "enable", ...friend], 0],
      ["removed", ["access", "users", "remove", ...friend], 1]
    ]
    for (const [name, args, want] of steps) {
      const before = auditRecords(dir).length
      await ok(...args)
      expect({ name, lines: auditRecords(dir).length - before }).toEqual({ name, lines: want })
    }
  }, 60_000)
})

describe("access_policy_issuers_test.go", () => {
  test("TestPolicyApplyRefusesANewBindingOnAnUnknownProvider", async () => {
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    const a = "https://a.example.com"
    const b = "https://b.example.com"
    const c = "https://c.example.com"
    await ok(...oidcAdd("a", a))
    await ok(...oidcAdd("b", b))
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const apply = (bindings: string) => {
      const file = join(tmp, "policy.json")
      writeFileSync(
        file,
        `{"roles":[{"name":"admin","description":"Admin","permissions":["access:manage","access:read"]}],` +
          `"bindings":[${bindings}],"defaultRole":null}`,
        { mode: 0o600 }
      )
      return r("access", "policy", "apply", "--file", file)
    }
    const binding = (email: string, issuer: string) =>
      `{"kind":"email","role":"admin","email":"${email}","issuer":"${issuer}"}`
    const shown = () => ok("--json", "access", "policy", "show")

    // A new binding on a provider that isn't configured: refused, and nothing is stored.
    const before = await shown()
    let got = await apply(binding("owner@example.com", c))
    expect(got.code).toBe(2)
    expect(got.out).toContain(`${c} is not a configured sign-in provider; these are: ${a}, ${b}.`)
    expect(await shown()).toBe(before)

    // On a configured provider it is applied; once that provider is removed, the same binding may stay on
    // a re-apply, but a new one naming it is refused.
    expect((await apply(binding("owner@example.com", b))).code).toBe(0)
    await ok("access", "oidc", "remove", "b")
    expect((await apply(binding("owner@example.com", b))).code).toBe(0)
    got = await apply(binding("owner@example.com", b) + "," + binding("new@example.com", b))
    expect(got.code).toBe(2)
    expect(got.out).toContain(`${b} is not a configured sign-in provider; these are: ${a}.`)

    // With several providers, a binding that names none is refused too, as bad input.
    await ok(...oidcAdd("b", b))
    got = await apply(`{"kind":"email","role":"admin","email":"owner@example.com"}`)
    expect(got.code).toBe(2)
    expect(got.out).toContain("must name the sign-in provider that vouches for it")
  }, 60_000)

  // `access policy clear` needs no provider: with no policy it says so, and a policy left behind when
  // browser access was disabled can still be cleared.
  test("TestPolicyClearNeedsNoProvider", async () => {
    const dir = await configuredRoot(box.path())
    const { ok } = runner(dir)
    let before = auditRecords(dir).length
    expect(await ok("--json", "access", "policy", "clear")).toContain(`"cleared":false`)
    expect(await ok("access", "policy", "clear")).toContain("Browser access policy was already clear.")
    expect(auditRecords(dir).length).toBe(before)
    await ok(...oidcAdd("a", "https://a.example.com"))
    await ok("access", "policy", "starter", "--email", "owner@example.com")
    await ok("access", "disable")
    before = auditRecords(dir).length
    expect(await ok("--json", "access", "policy", "clear")).toContain(`"cleared":true`)
    expect(auditRecords(dir).length).toBe(before + 1)
    expect(await ok("--json", "access", "policy", "show")).toContain(`"policy":null`)
  }, 60_000)

  // Every command's issuer refusal is bad input (exit 2), in its own words.
  test("TestIssuerRefusalsAreBadInputEverywhere", async () => {
    const dir = await configuredRoot(box.path())
    const { run: r, ok } = runner(dir)
    const refused = async (want: string, ...args: Array<string>) => {
      const got = await r(...args)
      expect({ args, code: got.code, has: got.out.includes(want) }).toEqual({ args, code: 2, has: true })
    }
    const a = "https://a.example.com"
    const b = "https://b.example.com"
    const c = "https://c.example.com"
    const required = "must name the sign-in provider that vouches for it"
    const unknown = " is not a configured sign-in provider"
    await refused("no provider is", "access", "bindings", "adopt", "--issuer", c)
    await ok(...oidcAdd("a", a))
    await ok(...oidcAdd("b", b))
    await refused(required, "access", "policy", "starter", "--email", "owner@example.com")
    await refused(c + unknown, "access", "policy", "starter", "--email", "owner@example.com", "--issuer", c)
    await ok("access", "policy", "starter", "--email", "owner@example.com", "--issuer", a)
    await refused(required, "access", "users", "invite", "--email", "friend@example.com", "--roles", "member")
    await refused(
      c + unknown,
      ...["access", "users", "invite", "--email", "friend@example.com", "--roles", "member", "--issuer", c]
    )
    await refused(c + unknown, "access", "bindings", "adopt", "--issuer", c)
  }, 60_000)
})

/** A new local session on the root's database: its token and id. */
const newLocalSession = (db: string): Promise<{ readonly token: string; readonly id: string }> =>
  withStore(db, (st) => createLocalSession(st))

describe("session_audit_test.go", () => {
  // The sign-in link and session commands each write their own record: login-link issues one (its link
  // id, never the token), login-link --revoke ends every local session (a count), sessions revoke <id>
  // ends one (its id, and a count of 1), and sessions revoke --all ends every session.
  test("TestTheSessionCommandsAreAudited", async () => {
    const dir = await configuredRoot(box.path())
    const db = join(dir, "local-base.db")
    const { ok } = runner(dir)
    const last = (want: string) => {
      const evs = auditRecords(dir)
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

describe("dash_args_test.go (sessions)", () => {
  // A session whose id starts with '-' can be revoked, written after the separator.
  test("TestRevokeASessionWhoseIDStartsWithADash", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    const { token, id } = await newLocalSession(r.db)
    const dashed = "-AnZqiOlvvn8"
    await withStore(r.db, (st) => st.sql`UPDATE local_sessions SET id = ${dashed} WHERE id = ${id}`)
    const got = await runApp(["--root", dir, "--json", "access", "sessions", "revoke", dashed])
    expect({ code: got.code, out: got.out }).toEqual({ code: 0, out: got.out })
    expect(await withStore(r.db, (st) => findLocalSession(st, token))).toBeUndefined()
  })

  // New ids cannot be mistaken for options, whoever types them.
  test("TestNewSessionIDsNeverStartWithADash", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    for (let i = 0; i < 200; i++) {
      const { id } = await newLocalSession(r.db)
      expect(id.startsWith("-")).toBe(false)
      await withStore(r.db, (st) => revokeAllLocal(st.sql))
    }
  }, 60_000)

  // `revoke --all` ends every session; it takes no id, and needs one or the other.
  test("TestRevokeAllSessionsCommand", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    const identity = { issuer: "https://i", subject: "s", verifiedEmail: "" }
    const token = await withStore(r.db, (st) => createSession(st, "owner", identity))
    const revoke = (...args: Array<string>) =>
      runApp(["--root", dir, "--json", "access", "sessions", "revoke", ...args])
    expect((await revoke()).code).not.toBe(0)
    expect((await revoke("--all", "some-id")).code).not.toBe(0)
    const all = await revoke("--all")
    expect(all.code).toBe(0)
    expect(all.out).toContain(`"revoked":1`)
    expect(await withStore(r.db, (st) => findSession(st, token, new Set(["https://i"])))).toBeUndefined()
  })
})

describe("root_writes_test.go", () => {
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
  ] as const)("TestSettingsWritersRefuseAPlantedLink: %s", async (_name, rel, write) => {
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
