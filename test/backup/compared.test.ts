// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How a restore's report sets a backup against the root it goes to: roles, sign-in, and the root's own settings. */
import { Database } from "bun:sqlite"
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { type Identity, resolvePolicy } from "../../src/auth/decision.ts"
import { inviteUser, removeUser, replaceUserRoles, setUserStatus } from "../../src/auth/users.ts"
import { stage } from "../../src/backup/restore.ts"
import { applyPolicy, loadPolicy } from "../../src/auth/policyStore.ts"
import { Refused } from "../../src/backup/backup.ts"
import { GRANTS_CHANGED_CAUTION, GRANTS_UNKNOWN_CAUTION, readGrants } from "../../src/backup/grants.ts"
import {
  backupOwnSettings,
  MARKING_OFF_CAUTION,
  MARKING_UNKNOWN_CAUTION,
  readOwnSettings
} from "../../src/backup/ownSettings.ts"
import type { Report } from "../../src/backup/report.ts"
import { grantLines, ownSettingLines, reportLines, signInLines } from "../../src/backup/reportText.ts"
import { readEveryone, SIGN_IN_CHANGED_CAUTION, SIGN_IN_UNKNOWN_CAUTION } from "../../src/backup/signin.ts"
import { SPEECH_MARKING_KEY, speechMarking } from "../../src/runtime/speech.ts"
import { keyMakers } from "../../src/store/keyMakers.ts"
import { makeClient } from "../../src/store/sqlite.ts"
import type { Store } from "../../src/store/store.ts"
import { Checker } from "../../src/upgrade/check.ts"
import {
  ALL_SECRETS,
  cleanUpAfterAll,
  create,
  entryOf,
  fail,
  ISSUER_A,
  KEPT_KEY,
  newRoot,
  ok,
  reportOf,
  restored,
  reseal,
  rewriteEntry,
  type Scene,
  setScene,
  tempDir,
  text,
  withStore
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

const role = (id: string, ...permissions: ReadonlyArray<string>) => [
  `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('${id}', '${id}', 'x', 'x', 'x')`,
  ...permissions.map((p) => `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('${id}', '${p}')`)
]
const bind = (roleId: string, subject: string) =>
  `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b-${subject}', '${roleId}', '${ISSUER_A}', '${subject}')`
const defaultRole = (id: string) =>
  `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', ${id}, 'x')`
const user = (id: string, status: string) => [
  `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('${id}', '${status}', 'x', 'x')`,
  `INSERT INTO auth_user_roles (user_id, role_id) VALUES ('${id}', 'owner')`,
  `INSERT INTO auth_user_emails (user_id, email) VALUES ('${id}', '${id}@example.com')`
]
const signedIn = (userId: string) =>
  `INSERT INTO auth_identities (id, user_id, issuer, subject, verified_email, created_at, last_seen_at) VALUES ('i', '${userId}', '${ISSUER_A}', 'them', NULL, 'x', 'x')`

const OWNER = role("owner", "access:manage", "keys:manage")
const OWNED = [...OWNER, bind("owner", "the-owner"), defaultRole("NULL")]

const inStore = <A, E>(statements: ReadonlyArray<string>, use: (st: Store) => Effect.Effect<A, E>) =>
  withStore(join(tempDir(), "local-base.db"), (st) =>
    Effect.gen(function* () {
      for (const s of statements) yield* st.sql.unsafe(s)
      return yield* use(st)
    })
  )

const sameText = (lines: ReadonlyArray<string>, want: string) =>
  expect(lines.join("\n")).toBe(want.trim().replaceAll("\n      ", "\n"))

interface Compared {
  readonly scene: Scene
  readonly says: string
  readonly caution?: string
}

const compares = (
  lines: (r: Report) => ReadonlyArray<string>,
  cautions: ReadonlyArray<string>,
  cases: Record<string, Compared>
) =>
  test.each(Object.entries(cases))("%s", async (_, { scene, says, caution }) => {
    const report = await reportOf(scene)
    sameText(lines(report), says)
    expect(report.cautions.filter((c) => cautions.includes(c))).toEqual(caution === undefined ? [] : [caution])
    for (const secret of ALL_SECRETS) expect(JSON.stringify(report)).not.toContain(secret)
  })

describe("who has which role", () => {
  test.each<[string, ReadonlyArray<string>, ReadonlyArray<string>]>([
    ["a subject", [bind("owner", "someone")], [`subject someone at ${ISSUER_A}`]],
    [
      "an address",
      [
        `INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', 'owner', 'a@example.com')`,
        `INSERT INTO binding_issuers (kind, role_id, value, issuer) VALUES ('email', 'owner', 'a@example.com', '${ISSUER_A}')`
      ],
      [`a@example.com, signing in through ${ISSUER_A}`]
    ],
    [
      "an address with no provider",
      [`INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES ('b', 'owner', 'a@example.com')`],
      ["a@example.com, once a sign-in provider is chosen"]
    ],
    [
      "a domain",
      [
        `INSERT INTO auth_domain_role_bindings (id, role_id, domain) VALUES ('b', 'owner', 'example.com')`,
        `INSERT INTO binding_issuers (kind, role_id, value, issuer) VALUES ('email-domain', 'owner', 'example.com', '${ISSUER_A}')`
      ],
      [`anyone at example.com, signing in through ${ISSUER_A}`]
    ],
    [
      "someone who has signed in, whose address another account at that provider may have next,",
      [
        ...user("u", "active"),
        signedIn("u"),
        `INSERT INTO invitation_issuers (user_id, issuer) VALUES ('u', '${ISSUER_A}')`
      ],
      [`subject them at ${ISSUER_A}`, `u@example.com, invited, signing in through ${ISSUER_A}`]
    ],
    [
      "someone who signed in to an older version",
      [...user("u", "active"), signedIn("u")],
      [`subject them at ${ISSUER_A}`, `u@example.com, invited, signing in through ${ISSUER_A}`]
    ],
    [
      "someone invited",
      [...user("u", "pending"), `INSERT INTO invitation_issuers (user_id, issuer) VALUES ('u', '${ISSUER_A}')`],
      [`u@example.com, invited, signing in through ${ISSUER_A}`]
    ],
    ["someone disabled", [...user("u", "disabled"), signedIn("u")], []],
    ["someone removed", [...user("u", "removed"), signedIn("u")], []]
  ])("%s is named", async (_, rows, want) => {
    const grants = await inStore([...OWNER, ...rows], (st) => readGrants(st.sql))
    expect(grants.map((g) => [g.role, g.gives.value, g.who.map((w) => w.value)])).toEqual([
      ["owner", "access:manage, keys:manage", [...want]]
    ])
  })

  compares((r) => grantLines(r.grants, r.rolesGone), [GRANTS_CHANGED_CAUTION, GRANTS_UNKNOWN_CAUTION], {
    "the same roles": {
      scene: { root: OWNED, file: OWNED },
      says: `
What each role gives, and who has it:
  owner: access:manage, keys:manage
    subject the-owner at ${ISSUER_A}`
    },
    "a new root, and a default role": {
      scene: {
        onto: "a new root",
        file: [...OWNER, bind("owner", "s"), ...role("member", "models:read"), defaultRole("'member'")]
      },
      says: `
What each role gives, and who has it:
  member: models:read (everyone who signs in through a provider has this)
    nobody else
  owner: access:manage, keys:manage
    subject s at ${ISSUER_A}`
    },
    "someone new and someone leaving, ahead of who stays": {
      scene: { root: [...OWNED, bind("owner", "zz-leaving")], file: [...OWNED, bind("owner", "zz-new")] },
      caution: GRANTS_CHANGED_CAUTION,
      says: `
What each role gives, and who has it:
  owner: access:manage, keys:manage
    subject zz-new at ${ISSUER_A} (new to this root)
    no longer has this role: subject zz-leaving at ${ISSUER_A}
    subject the-owner at ${ISSUER_A}`
    },
    "a role only this root has": {
      scene: { root: [...OWNED, ...role("support", "models:read"), bind("support", "helper")], file: OWNED },
      caution: GRANTS_CHANGED_CAUTION,
      says: `
What each role gives, and who has it:
  No longer a role here: support (this root gives models:read)
    no longer has this role: subject helper at ${ISSUER_A}
  owner: access:manage, keys:manage
    subject the-owner at ${ISSUER_A}`
    },
    "a file with no roles": {
      scene: { root: OWNED },
      caution: GRANTS_CHANGED_CAUTION,
      says: `
What each role gives, and who has it:
  No longer a role here: owner (this root gives access:manage, keys:manage)
    no longer has this role: subject the-owner at ${ISSUER_A}`
    },
    "a role that gives more than this root's": {
      scene: { root: [...role("owner"), bind("owner", "the-owner")], file: OWNED },
      caution: GRANTS_CHANGED_CAUTION,
      says: `
What each role gives, and who has it:
  owner: access:manage, keys:manage (this root gives nothing)
    subject the-owner at ${ISSUER_A}`
    },
    "a root that can't be read": {
      scene: { onto: "a broken root", file: OWNED },
      caution: GRANTS_UNKNOWN_CAUTION,
      says: `
What each role gives, and who has it:
  owner: access:manage, keys:manage (this root's can't be read)
    subject the-owner at ${ISSUER_A}`
    }
  })
})

test("what this root recorded of its people and keys wins over the file", async () => {
  const link = (id: string, subject: string) =>
    `INSERT INTO auth_identities VALUES ('${id}', 'u', '${ISSUER_A}', '${subject}', NULL, 'x', 'x')`
  const madeBy = (email: string) =>
    `INSERT OR REPLACE INTO api_key_makers VALUES ('${KEPT_KEY}', 'made', 'person', '', '${ISSUER_A}', 's', '${email}')`
  const { db } = await restored({
    both: [...OWNED, ...user("u", "active"), link("1", "now"), madeBy("real@example.com")],
    file: [link("2", "no longer"), madeBy("other@example.com")]
  })
  await withStore(db, (st) =>
    Effect.gen(function* () {
      expect(yield* st.sql`SELECT subject FROM auth_identities`.values).toEqual([["now"]])
      expect((yield* keyMakers(st.sql)).get(KEPT_KEY)?.made?.email).toBe("real@example.com")
    })
  )
})

describe("someone removed and invited again since the backup", () => {
  const SAM = "sam@example.com"
  const OTHER = "https://other.example.com"
  const who = (subject: string, issuer = ISSUER_A, verifiedEmail = SAM) => ({ issuer, subject, verifiedEmail })
  const can = (st: Store, id: Identity) => Effect.map(resolvePolicy(st, id, true), (d) => d?.permissions ?? [])
  const bySubject = (role: string, subject: string) => ({
    ...noBinding,
    kind: "subject",
    role,
    issuer: ISSUER_A,
    subject
  })
  const noBinding = { email: "", domain: "" }
  const role = (name: string, ...permissions: Array<string>) => ({ name, description: "", permissions })
  const roles = [role("chat", "inference:chat"), role("boss", "access:manage"), role("everyone", "models:read")]
  const policy = (...more: typeof roles) => ({
    roles: [...roles, ...more],
    bindings: [bySubject("boss", "tim")],
    defaultRole: "everyone"
  })

  /** Sam, invited as boss and signed in, is backed up; then `since` happens; then the backup is restored. */
  const restoring = async <E>(since: (st: Store) => Effect.Effect<unknown, E>) => {
    const { r } = await newRoot()
    await withStore(r.db, (st) =>
      Effect.gen(function* () {
        yield* applyPolicy(st, policy())
        yield* inviteUser(st, SAM, ["boss"], ISSUER_A)
        yield* can(st, who("old"))
      })
    )
    const file = (await create(r, false)).output
    await withStore(r.db, since)
    const staged = await ok(stage(file, r.dir, true, []))
    await ok(staged.commit())
    return { report: staged.report, db: r.db }
  }
  const boss = (report: Report) => report.grants.find((g) => g.role === "boss")!.who.map((w) => w.value)

  test.each([
    ["claimed", ISSUER_A, true, "active"],
    ["claimed through another provider", OTHER, true, "active"],
    ["not claimed yet", ISSUER_A, false, "pending"]
  ])("has the new record: %s", async (_, issuer, claimed, status) => {
    const { report, db } = await restoring((st) =>
      Effect.gen(function* () {
        yield* removeUser(st, SAM)
        yield* inviteUser(st, SAM, ["chat"], issuer)
        if (claimed) yield* can(st, who("new", issuer))
      })
    )
    expect(report).toMatchObject({
      peopleInvitedAgain: [{ email: SAM, status, roles: ["chat"], missing: [] }],
      userStatusesKept: 0,
      returningUsers: 0
    })
    expect(reportLines(report).join("\n")).toContain(`  ${SAM} (${status}): chat`)
    expect(boss(report)).toEqual([`subject tim at ${ISSUER_A}`])
    await withStore(db, (st) =>
      Effect.gen(function* () {
        // The old account first, with its address and with another: nothing, not even the default role.
        if (claimed) expect(yield* can(st, who("old"))).toEqual([])
        expect(yield* can(st, who("old", ISSUER_A, "renamed@example.com"))).toEqual([])
        expect(yield* can(st, who("new", issuer))).toEqual(["inference:chat", "models:read"])
        expect(yield* st.sql.unsafe("PRAGMA foreign_key_check").values).toEqual([])
      })
    )
  })

  test.each([
    ["removed", removeUser],
    ["disabled", (st: Store, email: string) => setUserStatus(st, email, "disabled")]
  ] as const)("keeps being shut out, if %s once more", async (_, end) => {
    const { report, db } = await restoring((st) =>
      Effect.gen(function* () {
        yield* removeUser(st, SAM)
        yield* inviteUser(st, SAM, ["chat"], ISSUER_A)
        yield* can(st, who("new"))
        yield* end(st, SAM)
      })
    )
    expect(boss(report)).toEqual([`subject tim at ${ISSUER_A}`])
    await withStore(db, (st) =>
      Effect.gen(function* () {
        for (const subject of ["old", "new"]) expect(yield* can(st, who(subject))).toEqual([])
      })
    )
  })

  test("loses a role the backup doesn't have, and the report says so", async () => {
    const { report } = await restoring((st) =>
      Effect.gen(function* () {
        yield* applyPolicy(st, policy(role("later", "keys:read")))
        yield* removeUser(st, SAM)
        yield* inviteUser(st, SAM, ["chat", "later"], ISSUER_A)
      })
    )
    expect(reportLines(report).join("\n")).toContain("chat. Loses later, which this backup doesn't have")
  })

  test("by an older version, which kept their record, has the new account and not the old", async () => {
    const { report, db } = await restoring((st) =>
      Effect.gen(function* () {
        // As the upgrade leaves it: one record, with the old account on a removed one beside it.
        const [[id]] = (yield* st.sql`SELECT user_id FROM auth_user_emails WHERE email = ${SAM}`.values) as [[string]]
        yield* st.sql`INSERT INTO auth_users VALUES (${id + "-1"}, 'removed', 'x', 'x')`
        yield* st.sql`UPDATE auth_identities SET user_id = ${id + "-1"}`
        yield* st.sql`UPDATE invitation_issuers SET issuer = ${OTHER}`
        yield* st.sql`INSERT INTO auth_identities VALUES ('n', ${id}, ${OTHER}, 'new', ${SAM}, 'x', 'x')`
        yield* replaceUserRoles(st, SAM, ["chat"])
      })
    )
    expect(report.peopleInvitedAgain).toMatchObject([{ email: SAM, status: "active", roles: ["chat"] }])
    await withStore(db, (st) =>
      Effect.gen(function* () {
        expect(yield* can(st, who("old"))).toEqual([])
        expect(yield* can(st, who("new", OTHER, "renamed@example.com"))).toEqual(["inference:chat", "models:read"])
      })
    )
  })
})

const signInWith = (from: string, to: string) => rewriteEntry("ui-access.json", (s) => s.replaceAll(from, to))
const spoil = (name: string) => async (scene: Scene) => {
  const set = await setScene(scene)
  fs.writeFileSync(join(set.target, name), "{ not json", { mode: 0o600 })
  const s = await ok(set.stageAgain())
  s.discard()
  return s.report
}

const SIGN_IN = {
  who: `Who can sign in:
  https://accounts.example.com (this file names it oidc:google)
  https://public.example.com (this file names it oidc:public)`,
  everyone: "Everyone who signs in through a provider gets: inference:chat",
  origin: "Address people sign in at: https://localbase.example.com",
  mail: "Mail server, which can read sign-in links: smtp.example.com:587"
}
const signInText = (changed: Partial<typeof SIGN_IN> = {}) => Object.values({ ...SIGN_IN, ...changed }).join("\n")

describe("who can sign in", () => {
  compares(
    (r) => (r.signIn === undefined ? [] : signInLines(r.signIn)),
    [SIGN_IN_CHANGED_CAUTION, SIGN_IN_UNKNOWN_CAUTION],
    {
      "the same settings": { scene: {}, says: signInText() },
      "a new root": { scene: { onto: "a new root" }, says: signInText() },
      "another issuer under the same name": {
        scene: { entries: signInWith("https://accounts.example.com", "https://other.example.com") },
        caution: SIGN_IN_CHANGED_CAUTION,
        says: signInText({
          who: `Who can sign in:
  https://other.example.com (this file names it oidc:google; this root has https://accounts.example.com)
  https://public.example.com (this file names it oidc:public)`
        })
      },
      "a provider coming and one going": {
        scene: { entries: signInWith(`"id":"google"`, `"id":"another"`) },
        caution: SIGN_IN_CHANGED_CAUTION,
        says: signInText({
          who: `Who can sign in:
  https://accounts.example.com (this file names it oidc:another; new to this root)
  https://public.example.com (this file names it oidc:public)
No longer able to sign in: https://accounts.example.com (this root names it oidc:google)`
        })
      },
      "more for everyone": {
        scene: { entries: signInWith(`["inference:chat"]`, `["access:manage"]`) },
        caution: SIGN_IN_CHANGED_CAUTION,
        says: signInText({
          everyone: "Everyone who signs in through a provider gets: access:manage (this root gives inference:chat)"
        })
      },
      "another address": {
        scene: { entries: signInWith("https://localbase.example.com", "https://other.example.com") },
        caution: SIGN_IN_CHANGED_CAUTION,
        says: signInText({
          origin: "Address people sign in at: https://other.example.com (this root has https://localbase.example.com)"
        })
      },
      "another mail server": {
        scene: { entries: rewriteEntry("email-delivery.json", (s) => s.replace("smtp.", "mail.")) },
        caution: SIGN_IN_CHANGED_CAUTION,
        says: signInText({
          mail: "Mail server, which can read sign-in links: mail.example.com:587 (this root has smtp.example.com:587)"
        })
      },
      "no mail server": {
        scene: {
          entries: (e) => {
            const kept = e.filter((x) => x !== entryOf(e, "email-delivery.json"))
            reseal(kept)
            return kept
          }
        },
        caution: SIGN_IN_CHANGED_CAUTION,
        says: signInText({
          mail: "Mail server, which can read sign-in links: none (this root has smtp.example.com:587)"
        })
      },
      "a policy with no default role": {
        scene: { onto: "a new root", file: OWNED },
        says: signInText({
          everyone: `Everyone who signs in through a provider gets: nothing, unless a role gives it
If the access policy is removed, everyone who signs in through a provider gets: inference:chat`
        })
      },
      "a policy with a strong default role": {
        scene: {
          onto: "a new root",
          file: [
            ...OWNER,
            bind("owner", "s"),
            ...role("member", "access:manage", "keys:manage"),
            defaultRole("'member'")
          ]
        },
        says: signInText({
          everyone: `Everyone who signs in through a provider gets: access:manage, keys:manage
If the access policy is removed, everyone who signs in through a provider gets: inference:chat`
        })
      },
      "only an emailed link": {
        scene: {
          onto: "a new root",
          entries: rewriteEntry(
            "ui-access.json",
            () =>
              `{"provider":{"kind":"direct","registrations":[{"kind":"magic-link","id":"email","name":"Email"}]},"origin":"https://localbase.example.com","permissions":["inference:chat"]}`
          )
        },
        says: signInText({
          who: `Who can sign in:
  Invited people, with a link sent by email (this file names it magic-link:email)`
        })
      },
      "Cloudflare Access": {
        scene: {
          onto: "a new root",
          entries: rewriteEntry(
            "ui-access.json",
            () =>
              `{"provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"the-audience"},"origin":"https://localbase.example.com","permissions":["inference:chat"]}`
          )
        },
        says: signInText({
          who: `Who can sign in:
  Cloudflare Access team team.cloudflareaccess.com, audience the-audience (this file names it cloudflare-access)`
        })
      }
    }
  )

  test.each([
    ["ui-access.json", "Who can sign in|Everyone|Address"],
    ["email-delivery.json", "Mail server"]
  ])("what a root's %s can't say isn't taken for nothing", async (name, about) => {
    const report = await spoil(name)({ root: ["UPDATE api_keys SET name = name"] })
    const lines = report.signIn === undefined ? [] : signInLines(report.signIn)
    const unread = lines.filter((l) => l.includes("this root's can't be read"))
    expect(unread.length).toBe(name === "ui-access.json" ? 4 : 1)
    expect(unread.at(-1)).toMatch(new RegExp(about))
    expect(report.cautions).toContain(SIGN_IN_UNKNOWN_CAUTION)
    expect(report.cautions).not.toContain(SIGN_IN_CHANGED_CAUTION)
  })

  test.each<[string, ReadonlyArray<string>]>([
    ["no policy", []],
    ["no default role", [defaultRole("NULL")]],
    ["a default role", [...role("m", "models:read", "inference:chat"), defaultRole("'m'")]],
    [
      "a default role that isn't there",
      ["PRAGMA foreign_keys=OFF", ...role("other", "keys:manage"), defaultRole("'m'")]
    ]
  ])("what everyone gets is what the gateway's policy gives: %s", async (_, rows) => {
    const { policy, read } = await inStore(rows, (st) =>
      Effect.all({ policy: loadPolicy(st.sql), read: readEveryone(st.sql) })
    )
    const given = policy?.roles.find((r) => r.name === policy.defaultRole)?.permissions ?? []
    expect([read.policy, read.everyone ?? []]).toEqual([policy !== undefined, [...given]])
  })
})

const setting = (key: string, value: string) =>
  `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('${key}', '${value}', 'x')`
const OWN = [setting("update.check", "on"), setting(SPEECH_MARKING_KEY, "off")]

const ownText = (check: string, marks: string) => `What this root does by itself:
  Checks GitHub once a day for a newer version: ${check}
  Marks synthesized speech as made by AI: ${marks}`

describe("what a root does by itself", () => {
  compares(ownSettingLines, [MARKING_OFF_CAUTION, MARKING_UNKNOWN_CAUTION], {
    "the same": { scene: { root: OWN, file: OWN }, says: ownText("on", "off") },
    "turned on and off by the file": {
      scene: { file: OWN },
      says: ownText("on (this root has it off)", "off (this root has it on)"),
      caution: MARKING_OFF_CAUTION
    },
    "left at its defaults by the file": {
      scene: { root: OWN },
      says: ownText("off (this root has it on)", "on (this root has it off)")
    },
    "a new root": {
      scene: { onto: "a new root", file: OWN },
      says: ownText("on (a new root has it off)", "off (a new root has it on)"),
      caution: MARKING_OFF_CAUTION
    },
    "a broken root": {
      scene: { onto: "a broken root", file: OWN },
      says: ownText("on (this root's setting can't be read)", "off (this root's setting can't be read)"),
      caution: MARKING_UNKNOWN_CAUTION
    },
    "a broken root, with marking on": {
      scene: { onto: "a broken root" },
      says: ownText("off (this root's setting can't be read)", "on (this root's setting can't be read)")
    }
  })

  test.each([undefined, "on", "off", "OFF", " off"])("a setting of %p is read as its reader reads it", async (raw) => {
    const rows = raw === undefined ? [] : [setting("update.check", raw), setting(SPEECH_MARKING_KEY, raw)]
    const { said, check, marks } = await inStore(rows, (st) =>
      Effect.all({
        said: readOwnSettings(st.sql),
        check: new Checker(st, { api: "", files: "" }, "1.0.0", true).enabled,
        marks: speechMarking(st)
      })
    )
    const onOff = (b: boolean) => (b ? "on" : "off")
    expect([said.get("update.check"), said.get(SPEECH_MARKING_KEY)]).toEqual([onOff(check), onOff(marks)])
  })

  test("what the last update check found is neither backed up nor restored, and can't stop the next check", async () => {
    const found = [
      setting("update.latest", "v99.0.0"),
      setting("update.url", "https://planted.example.com/release"),
      setting("update.etag", '"planted-etag"'),
      setting("update.checked-at", "2999-01-01T00:00:00Z")
    ]
    const { db } = await restored({ onto: "a new root", file: [setting("update.check", "on"), ...found] })
    let asked = 0
    const source = {
      api: "https://api.github.com/repos/x/y/releases/latest",
      files: "",
      fetch: () => {
        asked++
        return Promise.reject(new Error("no network in this test"))
      }
    }
    await withStore(db, (st) =>
      Effect.gen(function* () {
        const left = yield* st.sql.unsafe("SELECT key FROM settings WHERE key LIKE 'update.%'").values
        expect(left).toEqual([["update.check"]])
        expect(yield* new Checker(st, source, "1.0.0", true).checkIfDue).toBe(true)
      })
    )
    expect(asked).toBe(1)
  })
})

describe("a read that fails", () => {
  const onDatabase = async <A, E>(setup: string, read: (db: Database) => Effect.Effect<A, E>) => {
    const db = new Database(join(tempDir(), "old.db"))
    try {
      if (setup !== "") db.run(setup)
      return await fail(read(db))
    } finally {
      db.close()
    }
  }

  test("is an error, and never reads as having none", async () => {
    await onDatabase("", (db) => Effect.flatMap(makeClient(db, false), (sql) => readGrants(sql)))
    await onDatabase("", (db) => Effect.flatMap(makeClient(db, false), (sql) => readEveryone(sql)))
    const refused = await onDatabase("CREATE TABLE settings (key TEXT PRIMARY KEY)", (db) =>
      Effect.flatMap(makeClient(db, false), (sql) => backupOwnSettings(sql))
    )
    expect(refused).toBeInstanceOf(Refused)
    expect(text(refused)).toStartWith("The settings in this backup can't be read: ")
  })
})
