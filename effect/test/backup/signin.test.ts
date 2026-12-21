// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Who can sign in, as a restore's report says it (signin_test.go). */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import {
  AGAINST_DIFFERS,
  AGAINST_NEW,
  AGAINST_UNREADABLE,
  type Line,
  lineText,
  readEveryone,
  type SignIn,
  SIGN_IN_CHANGED_CAUTION,
  SIGN_IN_UNKNOWN_CAUTION
} from "../../src/backup/signin.ts"
import { loadPolicy } from "../../src/auth/policyStore.ts"
import {
  cleanUpAfterAll,
  create,
  editDB,
  fail,
  newRoot,
  pack,
  read,
  reseal,
  SECRET_OIDC,
  SECRET_SMTP,
  stageReport,
  tempDir,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

/** A backup with one of its files changed, and the root it came from. */
const crafted = async (name: string, change: (s: string) => string) => {
  const { r } = await newRoot(tempDir())
  const e = await read((await create(r, false)).output)
  const x = e.find((x) => x.header.name === backup.FILES_PREFIX + name)
  if (x === undefined) throw new Error(`no ${name} in the backup`)
  x.body = new TextEncoder().encode(change(Buffer.from(x.body).toString()))
  reseal(e)
  const file = join(tempDir(), "crafted" + backup.EXTENSION)
  pack(file, e)
  return { root: r.dir, file }
}

const swap = (from: string, to: string) => (s: string) => {
  if (!s.includes(from)) throw new Error(from + " isn't there")
  return s.replaceAll(from, to)
}

const signInOf = (rep: { readonly signIn: SignIn | undefined }): SignIn => {
  if (rep.signIn === undefined) throw new Error("no sign-in in the report")
  return rep.signIn
}

const lines = (s: SignIn): Array<Line> => {
  const out = [...s.who, s.everyone]
  if (s.origin !== undefined) out.push(s.origin)
  if (s.mail !== undefined) out.push(s.mail)
  return out
}

describe("who can sign in", () => {
  // A label in the file says nothing about where people really sign in.
  test("the report names the real issuer, not the label", async () => {
    const { file } = await crafted("ui-access.json", swap("https://accounts.example.com", "https://other.example.com"))
    const got = signInOf(await stageReport(file, join(tempDir(), "target"), false)).who[0]
    expect(got?.value).toBe("https://other.example.com")
    expect(got?.named).toBe("oidc:google")
    expect(lineText(got ?? { value: "", named: "", thisRoot: "", against: "" }, "has")).toBe(
      "https://other.example.com (this file names it oidc:google)"
    )
  })

  test("a restore to a new root compares with nothing", async () => {
    const { r } = await newRoot(tempDir())
    const rep = await stageReport((await create(r, false)).output, join(tempDir(), "target"), false)
    for (const l of lines(signInOf(rep))) expect([l.against, l.thisRoot]).toEqual(["", ""])
    expect(signInOf(rep).goes).toEqual([])
    expect(rep.cautions).not.toContain(SIGN_IN_CHANGED_CAUTION)
  })

  test("a restore of the same values says nothing more", async () => {
    const { r } = await newRoot(tempDir())
    const rep = await stageReport((await create(r, false)).output, r.dir, true)
    for (const l of lines(signInOf(rep))) expect([l.value, l.against, l.thisRoot]).toEqual([l.value, "", ""])
    expect(signInOf(rep).goes).toEqual([])
    expect(rep.cautions).not.toContain(SIGN_IN_CHANGED_CAUTION)
  })

  // Each line says what the root has now, and any difference gets the one caution before the question.
  for (const [name, file, from, to, pick, thisRoot, text] of [
    [
      "an issuer",
      "ui-access.json",
      "https://accounts.example.com",
      "https://other.example.com",
      (s: SignIn) => s.who[0],
      "https://accounts.example.com",
      "https://other.example.com (this file names it oidc:google; this root has https://accounts.example.com)"
    ],
    [
      "what everyone gets",
      "ui-access.json",
      `"permissions":["inference:chat"]`,
      `"permissions":["access:manage"]`,
      (s: SignIn) => s.everyone,
      "inference:chat",
      "access:manage (this root gives inference:chat)"
    ],
    [
      "the address",
      "ui-access.json",
      "https://localbase.example.com",
      "https://other.example.com",
      (s: SignIn) => s.origin,
      "https://localbase.example.com",
      "https://other.example.com (this root has https://localbase.example.com)"
    ],
    [
      "the mail server",
      "email-delivery.json",
      "smtp.example.com",
      "smtp.other.example.com",
      (s: SignIn) => s.mail,
      "smtp.example.com:587",
      "smtp.other.example.com:587 (this root has smtp.example.com:587)"
    ]
  ] as const) {
    test(`each difference from this root is said: ${name}`, async () => {
      const c = await crafted(file, swap(from, to))
      const rep = await stageReport(c.file, c.root, true)
      const l = pick(signInOf(rep))
      expect(l?.against).toBe(AGAINST_DIFFERS)
      expect(l?.thisRoot).toBe(thisRoot)
      if (l !== undefined) expect(lineText(l, name === "what everyone gets" ? "gives" : "has")).toBe(text)
      expect(rep.cautions).toContain(SIGN_IN_CHANGED_CAUTION)
    })
  }

  // A provider the root doesn't have, and one it has that the file doesn't.
  test("a provider coming or going is said", async () => {
    const c = await crafted("ui-access.json", swap(`"id":"google"`, `"id":"another"`))
    const rep = await stageReport(c.file, c.root, true)
    const s = signInOf(rep)
    const got = s.who[0]
    expect(got?.against).toBe(AGAINST_NEW)
    if (got !== undefined) {
      expect(lineText(got, "has")).toBe(
        "https://accounts.example.com (this file names it oidc:another; new to this root)"
      )
    }
    expect(s.goes.map((g) => [g.named, g.value])).toEqual([["oidc:google", "https://accounts.example.com"]])
    expect(rep.cautions).toContain(SIGN_IN_CHANGED_CAUTION)
  })

  // What the root has can't be read: that's said, and it isn't taken for having none.
  for (const [name, file, pick] of [
    ["the access file", "ui-access.json", (s: SignIn) => [s.who[0], s.who[1], s.everyone, s.origin]],
    ["the mail settings", "email-delivery.json", (s: SignIn) => [s.mail]]
  ] as const) {
    test(`what this root has being unreadable is said: ${name}`, async () => {
      const { r } = await newRoot(tempDir())
      const backupFile = (await create(r, false)).output
      fs.writeFileSync(join(r.dir, file), "{ not json", { mode: 0o600 })
      const rep = await stageReport(backupFile, r.dir, true)
      for (const l of pick(signInOf(rep))) {
        expect(l?.against).toBe(AGAINST_UNREADABLE)
        if (l !== undefined) expect(lineText(l, "has")).toContain("this root's can't be read")
      }
      expect(rep.cautions).toContain(SIGN_IN_UNKNOWN_CAUTION)
      expect(rep.cautions).not.toContain(SIGN_IN_CHANGED_CAUTION)
    })
  }

  // The file has none and the root has one: that's a change too, not a line to leave out.
  test("a line the file does not have is still compared", async () => {
    const { r } = await newRoot(tempDir())
    const kept = (await read((await create(r, true)).output)).filter(
      (x) => x.header.name !== backup.FILES_PREFIX + "email-delivery.json"
    )
    reseal(kept)
    const file = join(tempDir(), "crafted" + backup.EXTENSION)
    pack(file, kept)
    const mail = signInOf(await stageReport(file, r.dir, true)).mail
    expect(mail?.value).toBe("none")
    expect(mail?.thisRoot).toBe("smtp.example.com:587")
  })

  // What everyone gets depends on whether there's a policy, so each case is said for what it is.
  const role = (id: string, perm: string) => [
    `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('${id}', '${id}', 'x', 'x', 'x')`,
    `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('${id}', '${perm}')`
  ]
  const owner = [
    ...role("owner", "access:manage"),
    `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'owner', 'https://accounts.example.com', 's')`
  ]
  for (const c of [
    { name: "no policy", rows: [], everyone: "inference:chat", later: "" },
    {
      name: "no policy and nothing in the file",
      rows: [],
      access: swap(`"permissions":["inference:chat"]`, `"permissions":[]`),
      everyone: "",
      later: ""
    },
    {
      name: "a policy with no default role",
      rows: [...owner, `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', NULL, 'x')`],
      everyone: "",
      later: "inference:chat"
    },
    {
      name: "a policy with a default role",
      rows: [
        ...owner,
        ...role("everyone", "models:read"),
        `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'everyone', 'x')`
      ],
      everyone: "models:read",
      later: "inference:chat"
    }
  ] as ReadonlyArray<{
    name: string
    rows: ReadonlyArray<string>
    access?: (s: string) => string
    everyone: string
    later: string
  }>) {
    test(`what everyone gets: ${c.name}`, async () => {
      const { r } = await newRoot(tempDir())
      const e = await read((await create(r, false)).output)
      if (c.access !== undefined) {
        const change = c.access
        for (const x of e) {
          if (x.header.name === backup.FILES_PREFIX + "ui-access.json") {
            x.body = new TextEncoder().encode(change(Buffer.from(x.body).toString()))
          }
        }
        reseal(e)
      }
      if (c.rows.length > 0) editDB(e, ...c.rows)
      const file = join(tempDir(), "crafted" + backup.EXTENSION)
      pack(file, e)
      const s = signInOf(await stageReport(file, join(tempDir(), "target"), false))
      expect([s.everyone.value, s.ifPolicyRemoved]).toEqual([c.everyone, c.later])
    })
  }

  // A root that gives nobody anything says so in words, so the comparison doesn't read as missing.
  test("this root giving nothing is said", async () => {
    const { r } = await newRoot(tempDir())
    const file = (await create(r, false)).output
    const p = join(r.dir, "ui-access.json")
    fs.writeFileSync(p, swap(`"permissions":["inference:chat"]`, `"permissions":[]`)(fs.readFileSync(p, "utf8")))
    const s = signInOf(await stageReport(file, r.dir, true))
    expect(lineText(s.everyone, "gives")).toBe("inference:chat (this root gives nothing)")
  })

  // A real role can be strong and be the default. The report has to say so.
  test("a strong default role is said", async () => {
    const { r } = await newRoot(tempDir())
    const e = await read((await create(r, false)).output)
    editDB(
      e,
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('owner', 'owner', 'x', 'x', 'x'), ('member', 'member', 'x', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('owner', 'access:manage'), ('member', 'access:manage'), ('member', 'keys:manage')`,
      `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES ('b', 'owner', 'https://accounts.example.com', 's')`,
      `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'member', 'x')`
    )
    const file = join(tempDir(), "crafted" + backup.EXTENSION)
    pack(file, e)
    expect(signInOf(await stageReport(file, join(tempDir(), "target"), false)).everyone.value).toBe(
      "access:manage, keys:manage"
    )
  })

  // Each way of signing in that has no issuer is said in words, and Cloudflare by both of its values.
  test("ways with no issuer are said in words", async () => {
    const access = `{"provider":{"kind":"direct","registrations":[
		{"kind":"github-oauth","id":"gh","name":"GitHub","clientId":"cid","clientSecret":"secret"},
		{"kind":"magic-link","id":"email","name":"Email"}
	]},"origin":"https://localbase.example.com","permissions":[]}`
    let c = await crafted("ui-access.json", () => access)
    let s = signInOf(await stageReport(c.file, join(tempDir(), "target"), false))
    expect(s.who.map((l) => lineText(l, "has"))).toEqual([
      "GitHub accounts (this file names it github-oauth:gh)",
      "Invited people, with a link sent by email (this file names it magic-link:email)"
    ])
    const cloudflare = `{"provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"the-audience"},"origin":"https://localbase.example.com","permissions":[]}`
    c = await crafted("ui-access.json", () => cloudflare)
    s = signInOf(await stageReport(c.file, join(tempDir(), "target"), false))
    expect(s.who.map((l) => l.value)).toEqual([
      "Cloudflare Access team team.cloudflareaccess.com, audience the-audience"
    ])
  })

  // Whatever is in those files, the report holds only what decides who can sign in.
  test("the sign-in report holds no secrets", async () => {
    const { r } = await newRoot(tempDir())
    const b = JSON.stringify(
      signInOf(await stageReport((await create(r, false)).output, join(tempDir(), "target"), false))
    )
    for (const secret of [SECRET_OIDC, SECRET_SMTP, `"cid"`, "cid2", "Google", "Public"]) {
      expect(b).not.toContain(secret)
    }
  })
})

describe("what everyone gets, read from the database", () => {
  const readIn = (...rows: ReadonlyArray<string>) =>
    withStore(join(tempDir(), "local-base.db"), (st) =>
      Effect.gen(function* () {
        for (const s of rows) yield* st.sql.unsafe(s)
        return yield* readEveryone(st.sql)
      })
    )
  const everyoneIn = (...rows: ReadonlyArray<string>) =>
    withStore(join(tempDir(), "local-base.db"), (st) =>
      Effect.gen(function* () {
        for (const s of rows) yield* st.sql.unsafe(s)
        const policy = yield* loadPolicy(st.sql)
        const read = yield* readEveryone(st.sql)
        return { policy, read }
      })
    )

  // What everyone gets, read from only the tables that decide it, matches the policy the gateway loads.
  const role = `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('m', 'member', 'x', 'x', 'x')`
  for (const [name, rows] of Object.entries({
    "no policy": [],
    "no default": [`INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', NULL, 'x')`],
    "a default": [
      role,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('m', 'models:read'), ('m', 'inference:chat')`,
      `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'm', 'x')`
    ],
    "it gives none": [role, `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'm', 'x')`],
    "it isn't there": [
      `PRAGMA foreign_keys=OFF`,
      `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'ghost', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('ghost', 'keys:manage')`
    ]
  })) {
    test(`matches the policy: ${name}`, async () => {
      const { policy, read } = await everyoneIn(...rows)
      let want: ReadonlyArray<string> = []
      if (policy !== undefined && policy.defaultRole !== undefined) {
        for (const r of policy.roles) if (r.name === policy.defaultRole) want = r.permissions
      }
      expect([read.policy, (read.everyone ?? []).join(",")]).toEqual([policy !== undefined, want.join(",")])
    })
  }

  // A root last opened by an older version lacks tables added since. What it has is still read.
  test("it is read without the newer tables", async () => {
    const read = await readIn(
      `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES ('m', 'member', 'x', 'x', 'x')`,
      `INSERT INTO auth_role_permissions (role_id, permission) VALUES ('m', 'models:read')`,
      `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', 'm', 'x')`,
      `DROP TABLE go_binding_issuers`,
      `DROP TABLE go_invitation_issuers`
    )
    expect([read.policy, (read.everyone ?? []).join(",")]).toEqual([true, "models:read"])
  })

  // Without each of the tables that decide it there's no policy, and that isn't a failed read.
  for (const table of ["auth_settings", "auth_roles", "auth_role_permissions"]) {
    test(`without ${table} there is no policy`, async () => {
      const r = await withStore(join(tempDir(), "local-base.db"), (st) =>
        Effect.gen(function* () {
          yield* st.sql.unsafe(
            `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', NULL, 'x')`
          )
          yield* st.sql.unsafe(`PRAGMA foreign_keys=OFF`)
          yield* st.sql.unsafe(`DROP TABLE ${table}`)
          return yield* readEveryone(st.sql)
        })
      )
      expect([r.policy, (r.everyone ?? []).length]).toEqual([false, 0])
    })
  }

  test("a failed read of what everyone gets is an error", async () => {
    const path = join(tempDir(), "local-base.db")
    const st = await withStore(path, (st) => Effect.succeed(st))
    // Closed now: a read through it fails.
    await fail(readEveryone(st.sql))
  })
})
