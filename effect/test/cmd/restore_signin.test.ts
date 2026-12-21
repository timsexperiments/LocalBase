// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: restore_signin_cli_test.go.
import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Grant } from "../../src/backup/grants.ts"
import { emptyManifest } from "../../src/backup/manifest.ts"
import { emptyReport } from "../../src/backup/report.ts"
import {
  AGAINST_DIFFERS,
  AGAINST_GONE,
  AGAINST_NEW,
  AGAINST_UNREADABLE,
  type Line,
  type SignIn
} from "../../src/backup/signin.ts"
import { Ctx } from "../../src/cli/cli.ts"
import { MAX_GRANT_LINES, printGrants, printRestoreReport, printSignIn } from "../../src/cmd/backup.ts"
import { configuredRoot, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** A Ctx writing to text, and the text. */
const capture = () => {
  const out = { text: "" }
  const w = { write: (s: string) => void (out.text += s) }
  return { c: new Ctx({ root: "", json: false, nonInteractive: true }, w, w), out }
}

const l = (value: string, over: Partial<Line> = {}): Line => ({ value, named: "", thisRoot: "", against: "", ...over })

const grant = (role: string, gives: Line, who: Array<Line>, isDefault = false): Grant => ({
  role,
  gives,
  default: isDefault,
  who
})

const signIn = (over: Partial<SignIn>): SignIn => ({
  who: [],
  goes: [],
  everyone: l(""),
  ifPolicyRemoved: "",
  origin: undefined,
  mail: undefined,
  ...over
})

const signInLines = (s: SignIn): string => {
  const { c, out } = capture()
  printSignIn(c, s)
  return out.text
}

const grantLines = (grants: ReadonlyArray<Grant>, gone: ReadonlyArray<Grant> = []): string => {
  const { c, out } = capture()
  printGrants(c, grants, gone)
  return out.text
}

describe("restore_signin_cli_test.go", () => {
  // The report says where people really sign in, what everyone who does gets, and who can read sign-in
  // links, by the values and not by what the file calls them. No secret in those files reaches it.
  test("TestARestoreReportSaysWhoCanSignIn", async () => {
    const clientSecret = "planted-client-secret"
    const password = "planted-smtp-password"
    const clientId = "planted-client-id"
    const root = await configuredRoot(box.path())
    writeFileSync(
      join(root, "ui-access.json"),
      `{"provider":{"kind":"direct","registrations":[
        {"kind":"oidc","id":"google","name":"A friendly name","issuer":"https://sign-in.example.com","clientId":"${clientId}","clientAuthentication":{"kind":"client-secret-basic","clientSecret":"${clientSecret}"}}
      ]},"origin":"https://localbase.example.com","permissions":["access:manage","keys:manage"]}`,
      { mode: 0o600 }
    )
    writeFileSync(
      join(root, "email-delivery.json"),
      `{"host":"smtp.example.com","port":587,"security":"starttls","authentication":{"kind":"password","username":"planted-username","password":"${password}"},"from":"a@example.com"}`,
      { mode: 0o600 }
    )
    const file = box.path("b.lbbackup")
    mkdirSync(dirname(file), { recursive: true })
    expect((await runApp(["--root", root, "backup", "--output", file])).code).toBe(0)
    const text = await runApp(["--root", box.path("target"), "restore", "--dry-run", "--no-port-probe", file])
    expect(text.code).toBe(0)
    for (const want of [
      "Who can sign in:\n  https://sign-in.example.com (this file names it oidc:google)\n",
      "Everyone who signs in through a provider gets: access:manage, keys:manage\n",
      "Address people sign in at: https://localbase.example.com\n",
      "Mail server, which can read sign-in links: smtp.example.com:587\n"
    ]) {
      expect(text.out).toContain(want)
    }
    const json = await runApp(["--json", "--root", box.path("target"), "restore", "--dry-run", "--no-port-probe", file])
    expect(json.code).toBe(0)
    expect(json.out).toContain(`"https://sign-in.example.com"`)
    for (const secret of [clientSecret, password, clientId, "planted-username", "A friendly name"]) {
      expect({ secret, text: text.out.includes(secret), json: json.out.includes(secret) }).toEqual({
        secret,
        text: false,
        json: false
      })
    }
  }, 60_000)

  // The words a person reads, for each case.
  test.each([
    [
      "nothing to compare",
      signIn({
        who: [
          l("https://accounts.example.com", { named: "oidc:google" }),
          l("GitHub accounts", { named: "github-oauth:gh" })
        ],
        everyone: l("inference:chat"),
        origin: l("https://x.example"),
        mail: l("smtp.x.example:587")
      }),
      `Who can sign in:
  https://accounts.example.com (this file names it oidc:google)
  GitHub accounts (this file names it github-oauth:gh)
Everyone who signs in through a provider gets: inference:chat
Address people sign in at: https://x.example
Mail server, which can read sign-in links: smtp.x.example:587
`
    ],
    [
      "each difference",
      signIn({
        who: [
          l("https://new.example", { named: "oidc:public", against: AGAINST_DIFFERS, thisRoot: "https://old.example" }),
          l("https://more.example", { named: "oidc:more", against: AGAINST_NEW })
        ],
        goes: [l("https://gone.example", { named: "oidc:gone" })],
        everyone: l("access:manage, keys:manage", { against: AGAINST_DIFFERS, thisRoot: "nothing" }),
        ifPolicyRemoved: "models:read",
        origin: l("https://x.example", { against: AGAINST_DIFFERS, thisRoot: "https://y.example" }),
        mail: l("none", { against: AGAINST_DIFFERS, thisRoot: "smtp.y.example:587" })
      }),
      `Who can sign in:
  https://new.example (this file names it oidc:public; this root has https://old.example)
  https://more.example (this file names it oidc:more; new to this root)
No longer able to sign in: https://gone.example (this root names it oidc:gone)
Everyone who signs in through a provider gets: access:manage, keys:manage (this root gives nothing)
If the access policy is removed, everyone who signs in through a provider gets: models:read
Address people sign in at: https://x.example (this root has https://y.example)
Mail server, which can read sign-in links: none (this root has smtp.y.example:587)
`
    ],
    [
      "what this root has can't be read",
      signIn({
        who: [l("https://new.example", { named: "oidc:public", against: AGAINST_UNREADABLE })],
        everyone: l("", { against: AGAINST_UNREADABLE }),
        mail: l("smtp.x.example:587", { against: AGAINST_UNREADABLE })
      }),
      `Who can sign in:
  https://new.example (this file names it oidc:public; this root's can't be read)
Everyone who signs in through a provider gets: nothing, unless a role gives it (this root's can't be read)
Mail server, which can read sign-in links: smtp.x.example:587 (this root's can't be read)
`
    ],
    [
      "no provider at all",
      signIn({}),
      `Sign-in: on this computer only, until a provider is added.
Everyone who signs in through a provider gets: nothing, unless a role gives it
`
    ]
  ])("TestTheSignInLinesRead: %s", (_name, s, want) => {
    expect(signInLines(s)).toBe(want)
  })

  // What would go, in the words a person reads, ahead of what stays.
  test("TestTheLinesForWhatGoesRead", () => {
    const got = grantLines(
      [
        grant("owner", l("keys:manage"), [
          l("subject added at https://x.example", { against: AGAINST_NEW }),
          l("subject leaving at https://x.example", { against: AGAINST_GONE }),
          l("subject stays at https://x.example")
        ])
      ],
      [
        grant("support", l("models:read"), [l("subject helper at https://x.example", { against: AGAINST_GONE })]),
        grant("unused", l(""), [])
      ]
    )
    expect(got).toBe(`What each role gives, and who has it:
  No longer a role here: support (this root gives models:read)
    no longer has this role: subject helper at https://x.example
  No longer a role here: unused (this root gives nothing)
  owner: keys:manage
    subject added at https://x.example (new to this root)
    no longer has this role: subject leaving at https://x.example
    subject stays at https://x.example
`)
  })

  // With no role left in the file, the section is still there, since it's all about what goes.
  test("TestTheRoleSectionPrintsWhenOnlyRolesGo", () => {
    expect(
      grantLines([], [grant("owner", l(""), [])]).startsWith(
        "What each role gives, and who has it:\n  No longer a role here: owner"
      )
    ).toBe(true)
  })

  // A cap can't hide anyone losing a role without saying so, on a role that stays or one that goes.
  test("TestALongListSaysHowManyAreLosingARole", () => {
    const who = () => [
      ...Array.from({ length: MAX_GRANT_LINES }, () => l("someone", { against: AGAINST_GONE })),
      l("late", { against: AGAINST_NEW }),
      l("later", { against: AGAINST_GONE }),
      l("last", { against: AGAINST_GONE })
    ]
    const more = "    and 3 more, 1 of them new, 2 of them losing this role. All of them: restore --dry-run --json\n"
    expect(grantLines([grant("owner", l(""), who())]).endsWith(more)).toBe(true)
    expect(grantLines([], [grant("owner", l(""), who())]).endsWith(more)).toBe(true)
  })

  test("TestTheRoleLinesRead", () => {
    const got = grantLines([
      grant("chat", l("inference:chat"), []),
      grant("empty", l(""), [l("subject 1234 at https://x.example")]),
      grant("member", l("models:read"), [], true),
      grant("owner", l("access:manage, keys:manage", { against: AGAINST_DIFFERS, thisRoot: "access:manage" }), [
        l("subject 1234 at https://x.example", { against: AGAINST_NEW }),
        l("a@example.com, signing in through https://x.example")
      ]),
      grant("shared", l("models:read"), [l("b@example.com, once a sign-in provider is chosen")], true)
    ])
    expect(got).toBe(`What each role gives, and who has it:
  chat: inference:chat
    nobody
  empty: nothing
    subject 1234 at https://x.example
  member: models:read (everyone who signs in through a provider has this)
    nobody else
  owner: access:manage, keys:manage (this root gives access:manage)
    subject 1234 at https://x.example (new to this root)
    a@example.com, signing in through https://x.example
  shared: models:read (everyone who signs in through a provider has this)
    b@example.com, once a sign-in provider is chosen
`)
    expect(grantLines([])).toBe("")
  })

  // A long list says how many it didn't print, and how many of those are new, and where to see them.
  test("TestALongRoleSaysHowManyMore", () => {
    const who = [
      l("added", { against: AGAINST_NEW }),
      ...Array.from({ length: MAX_GRANT_LINES + 9 }, () => l("someone")),
      l("late", { against: AGAINST_NEW }),
      l("later", { against: AGAINST_NEW })
    ]
    let got = grantLines([grant("owner", l("keys:manage"), who)])
    expect(got).toContain("    added (new to this root)\n")
    expect(got.endsWith("    and 12 more, 2 of them new. All of them: restore --dry-run --json\n")).toBe(true)
    expect(got.split("\n    ").length - 1).toBe(MAX_GRANT_LINES + 1)
    got = grantLines([grant("owner", l(""), who.slice(1, MAX_GRANT_LINES + 2))])
    expect(got.endsWith("    and 1 more. All of them: restore --dry-run --json\n")).toBe(true)
  })

  // Who has a role is judged by eye too, so a lookalike in it is shown for what it is, through the same
  // copy as the rest of the report.
  test("TestALookalikeInWhoHasARoleIsShownForWhatItIs", () => {
    const { c, out } = capture()
    const rep = emptyReport("", false, emptyManifest())
    rep.grants = [grant("owner", l("keys:manage"), [l("subject 1 at https://аccounts.example.com")])]
    printRestoreReport(c, rep)
    expect(out.text).toContain(`subject 1 at https://\\u0430ccounts.example.com`)
  })
})
