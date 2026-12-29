// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { createLocalSession, findLocalSession } from "../../src/auth/local.ts"
import { createSession, findSession } from "../../src/auth/users.ts"
import { COMPUTER } from "../../src/store/keyMakers.ts"
import { createAPIKey } from "../../src/store/keys.ts"
import { type Cli, sandbox } from "./harness.ts"

const box = sandbox()

const ORIGIN = "https://lb.example.com"
const A = "https://a.example.com"
const B = "https://b.example.com"
const C = "https://c.example.com"
const SECRET = "a-secret-for-the-test"

const oidc = (id: string, issuer: string) =>
  `access oidc add --id ${id} --name P --issuer ${issuer} --client-id x --public-client --origin ${ORIGIN}`
const magicLink = (id: string) => `access magic-link add --id ${id} --name Email --origin ${ORIGIN}`
const email = (host = "smtp.example", port = "587") =>
  `access email configure --host ${host} --port ${port} --security starttls --username user --password-env ACCESS_SECRET --from sender@example.com`
const cloudflare = `access cloudflare --team-domain team.cloudflareaccess.com --audience aud --origin ${ORIGIN}`
const starter = "access policy starter --email owner@example.com"
const invite = (address: string) => `access users invite --email ${address} --roles member`

/** A configured root, with these commands already run on it. */
const accessRoot = async (...commands: Array<string>): Promise<Cli> => {
  box.env({ ACCESS_SECRET: SECRET })
  const cli = await box.root()
  for (const c of commands) await cli.ok(c)
  return cli
}

/** Writes a policy that makes these addresses admins, and returns the apply command. */
const applying = (address: string, issuer?: string) => {
  const roles = [
    { name: "admin", description: "Admin", permissions: ["access:manage", "access:read"] },
    { name: "member", description: "Member", permissions: ["models:read"] }
  ]
  const bindings = [{ kind: "email", role: "admin", email: address, ...(issuer === undefined ? {} : { issuer }) }]
  return `access policy apply --file ${box.write("policy.json", JSON.stringify({ roles, bindings, defaultRole: null }))}`
}

test("a refused provider says why and writes nothing", async () => {
  const cli = await accessRoot()
  const saved = () => cli.file("ui-access.json")
  await cli.refused("Configure email delivery before enabling magic-link authentication.", magicLink("email"))
  await cli.refused("invalid Cloudflare Access settings", cloudflare.replace("team.cloudflareaccess.com", "Bad"))
  await cli.refused("Expected an HTTPS OIDC issuer", oidc("idp", "http://id.example.com"))
  writeFileSync(join(cli.dir, "email-delivery.json"), "{", { mode: 0o600 })
  await cli.fails("Invalid email-delivery.json.", magicLink("email"))
  expect(saved()).toBeUndefined()

  await cli.ok(email()) // replaces the unreadable file
  await cli.ok(magicLink("email"))
  const before = saved()
  await cli.refused("Remove magic-link registration email before adding another.", magicLink("email2"))
  // The remove commands look only at registrations of their own kind.
  await cli.refused("OpenID Connect registration email not found.", "access oidc remove email")
  await cli.refused("Magic-link registration other not found.", "access magic-link remove other")
  await cli.refused("Remove the magic-link registration before disabling email", "access email disable")
  expect(saved()).toBe(before)
  expect(cli.file("email-delivery.json")).toContain(`"host": "smtp.example"`)

  expect(await cli.ok("access magic-link remove email")).toContain("Removed email and disabled browser access.")
  expect(saved()).toBeUndefined()
  await cli.ok("access email disable")
  expect(cli.file("email-delivery.json")).toBeUndefined()
})

test("permissions are kept when a new provider omits them", async () => {
  const cli = await accessRoot(`${oidc("idp", A)} --permissions models:read`)
  const provider = () => JSON.parse(cli.file("ui-access.json") ?? "")
  await cli.ok(cloudflare)
  expect(provider()).toMatchObject({ provider: { kind: "cloudflare-access" }, permissions: ["models:read"] })
  await cli.ok(email())
  await cli.ok(magicLink("email"))
  expect(provider()).toMatchObject({ provider: { kind: "direct" }, permissions: ["models:read"] })
})

test("an invitation gives the sign-in page, sends nothing unasked, and never shows the mail password", async () => {
  const cli = await accessRoot(oidc("a", A), starter)
  expect(await cli.json(invite("one@example.com"))).toMatchObject({
    signInUrl: `${ORIGIN}/app/login`,
    emailDelivered: false
  })
  await cli.refused("Configure email delivery before sending", `${invite("two@example.com")} --send-email`)
  expect(await cli.ok("--json access users list")).not.toContain("two@example.com")

  await cli.ok(email("127.0.0.1", await box.busyPort()))
  await box.stopServers()
  const said = await cli.ok(`${invite("three@example.com")} --send-email`)
  expect(said).toContain("Invited three@example.com, but the email could not be sent. Sign in at ")
  expect(said).not.toContain(SECRET)
})

test("removing someone names the keys they made, and how to end them", async () => {
  const cli = await accessRoot(oidc("a", A), starter, invite("sam@example.com"))
  const sam = { ...COMPUTER, kind: "person", issuer: A, subject: "s", email: "sam@example.com" } as const
  const id = await cli.store((st) => Effect.map(createAPIKey(st.sql, "laptop", [], 0, sam), (made) => made.key.id))
  await cli.ok("keys create --name mine")
  const listed = await cli.ok("keys list")
  expect(listed).toMatch(/laptop.*made by=sam@example\.com/)
  expect(listed).toMatch(/mine.*made by=this computer/)
  const said = await cli.ok("access users remove --email sam@example.com")
  expect(said).toContain("API keys keep working until you revoke them.")
  expect(said).toContain(`laptop: local-base keys revoke ${id}`)
  expect(said).not.toContain("mine")
})

test("a binding must name a configured provider, and a refused one stores nothing", async () => {
  const cli = await accessRoot()
  await cli.refused("no provider is", `access bindings adopt --issuer ${C}`)
  await cli.ok(oidc("a", A))
  await cli.ok(oidc("b", B))
  const shown = () => cli.json("access policy show")
  const before = await shown()
  const unknown = `${C} is not a configured sign-in provider; these are: ${A}, ${B}.`
  const unnamed = "must name the sign-in provider that vouches for it"
  await cli.refused(unknown, applying("owner@example.com", C))
  await cli.refused("A binding for owner@example.com must name", applying("Owner@Example.COM"))
  await cli.refused(unnamed, starter)
  await cli.refused(unknown, `${starter} --issuer ${C}`)
  expect(await shown()).toEqual(before)
  await cli.ok(applying("owner@example.com", B))
  await cli.refused(unnamed, invite("friend@example.com"))
  await cli.refused(unknown, `${invite("friend@example.com")} --issuer ${C}`)
  await cli.refused(unknown, `access bindings adopt --issuer ${C}`)
})

test("a role older than some permissions is shown with the command that adds them, and that adds them", async () => {
  const cli = await accessRoot(oidc("a", A), starter)
  const command = "access policy grant admin"
  expect(await cli.json("access policy show")).not.toHaveProperty("newerPermissions")
  expect(await cli.ok(command)).toContain("no permission is newer than the role admin")
  // As a version from before the later permissions left it.
  await cli.store((st) =>
    Effect.all([
      st.sql`DELETE FROM auth_role_permissions WHERE permission IN ('web:search', 'system:manage')`,
      st.sql`DELETE FROM settings WHERE key = 'access.roles-known'`
    ])
  )
  expect(await cli.ok("access policy show")).toContain(
    `web:search, system:manage. Unless that is on purpose, add them with: local-base ${command}`
  )
  expect(await cli.json("access policy show")).toMatchObject({
    newerPermissions: { admin: ["web:search", "system:manage"] }
  })

  expect(await cli.ok("configure --no-create-key --web-search http://192.168.1.20:8080")).toContain(
    `No role was let search the web, so nobody who signs in can yet. To let one: local-base ${command} --permissions web:search`
  )
  await cli.fails("Unknown browser access role: owner", "access policy grant owner")
  await cli.refused("permissions: Invalid option", `${command} --permissions everything`)
  const from = cli.audit().length
  expect(await cli.json(command)).toEqual({ role: "admin", added: ["web:search", "system:manage"] })
  expect(cli.audit().length).toBe(from + 1)
  expect(await cli.json(command)).toMatchObject({ added: [] })
  expect(cli.audit().length).toBe(from + 1)
  expect(await cli.json(`access policy test --issuer ${A} --subject s --email owner@example.com`)).toMatchObject({
    permissions: expect.arrayContaining(["web:search", "system:manage"])
  })
  expect(await cli.ok("configure --no-create-key --web-search http://192.168.1.20:8080")).not.toContain("nobody")
})

test("setting up search says what to do when people sign in without roles", async () => {
  const cli = await accessRoot(`${oidc("a", A)} --permissions inference:chat,models:read`)
  expect(await cli.ok("configure --no-create-key --web-search http://192.168.1.20:8080")).toContain(
    "with --permissions inference:chat,models:read,web:search, then local-base restart"
  )
})

test("policy test says what an identity gets, and clear needs no provider", async () => {
  const cli = await accessRoot()
  const asOwner = `access policy test --issuer ${A} --subject s --email owner@example.com`
  await cli.refused("Configure a browser identity provider first.", asOwner)
  await cli.ok(`${oidc("a", A)} --permissions models:read`)
  expect(await cli.json(asOwner)).toEqual({ policyConfigured: false, matchedRoles: [], permissions: ["models:read"] })
  await cli.ok(starter)
  expect(await cli.json(asOwner)).toMatchObject({ policyConfigured: true, matchedRoles: ["admin"] })
  await cli.ok("access disable")
  expect(await cli.json("access policy clear")).toMatchObject({ cleared: true })
  expect(await cli.json("access policy show")).toEqual({ policy: null })
})

test("saving what is already saved writes no audit record", async () => {
  const cli = await accessRoot()
  const records = async (command: string) => {
    const before = cli.audit().length
    await cli.ok(command)
    return cli.audit().length - before
  }
  const friend = "--email friend@example.com"
  const commands = [
    ...[oidc("a", A), email(), applying("owner@example.com"), cloudflare],
    ...["roles --roles member,admin", "disable", "enable"].map((c) => `access users ${c} ${friend}`)
  ]
  for (const command of commands) {
    if (command.includes("users roles")) await cli.ok(invite("friend@example.com"))
    expect({ command, first: await records(command), again: await records(command) }).toEqual({
      ...{ command, first: 1, again: 0 }
    })
  }
})

test("a session is revoked by its id, which never looks like an option, or with all the others", async () => {
  const cli = await box.root()
  const ids = await cli.store((st) => Effect.all(Array.from({ length: 200 }, () => createLocalSession(st))))
  expect(ids.filter((s) => s.id.startsWith("-"))).toEqual([])

  // One made by an older version can start with a dash.
  const { token, id } = await cli.store((st) => createLocalSession(st))
  const dashed = "-AnZqiOlvvn8"
  await cli.store((st) => st.sql`UPDATE local_sessions SET id = ${dashed} WHERE id = ${id}`)
  await cli.ok("access sessions revoke", dashed)
  expect(await cli.store((st) => findLocalSession(st, token))).toBeUndefined()

  const identity = { issuer: "https://i", subject: "s", verifiedEmail: "" }
  const browser = await cli.store((st) => createSession(st, "owner", identity))
  const stillThere = () => cli.store((st) => findSession(st, browser, new Set(["https://i"])))
  for (const args of ["", "--all some-id"]) expect((await cli.run(`access sessions revoke ${args}`)).code).not.toBe(0)
  expect(await stillThere()).toBeDefined()
  await cli.ok("access sessions revoke --all")
  expect(await stillThere()).toBeUndefined()
})

test.each([
  ["ui-access.json", cloudflare],
  [
    "credentials/auth-profiles.json",
    "auth-profiles add --id v --origin https://cdn.example.com --header-env X=ACCESS_SECRET"
  ]
])("%s is written private, and a link planted in its place is refused", async (name, command) => {
  const planted = await accessRoot()
  const victim = box.write("victim", "someone's own file\n")
  mkdirSync(dirname(join(planted.dir, name)), { recursive: true, mode: 0o700 })
  symlinkSync(victim, join(planted.dir, name))
  expect((await planted.run(command)).code).not.toBe(0)
  expect(readFileSync(victim, "utf8")).toBe("someone's own file\n")

  const clean = await accessRoot(command)
  expect(existsSync(join(clean.dir, name))).toBe(true)
  expect(statSync(join(clean.dir, name)).mode & 0o777).toBe(0o600)
})
