// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { Grant } from "../../src/backup/grants.ts"
import { emptyManifest } from "../../src/backup/manifest.ts"
import { emptyReport, type KeyChange, type Report } from "../../src/backup/report.ts"
import type { CatalogEntry, DownloadCredential } from "../../src/backup/reports.ts"
import {
  bringBackFlag,
  grantLines,
  MAX_GRANT_LINES,
  nextLines,
  ownSettingLines,
  printableReport,
  reportLines,
  signInLines
} from "../../src/backup/reportText.ts"
import {
  AGAINST_DIFFERS,
  AGAINST_GONE,
  AGAINST_NEW,
  AGAINST_UNREADABLE,
  type Line,
  type SignIn
} from "../../src/backup/signin.ts"

const text = (lines: ReadonlyArray<string>): string => lines.map((line) => line + "\n").join("")

const reportWith = (f: (r: Report) => void = () => {}, target = "/tmp/root"): Report => {
  const r = emptyReport(target, false, emptyManifest())
  f(r)
  return r
}

const rendered = (rep: Report): string =>
  text([...reportLines(rep), ...nextLines(rep, { beforeDir: "" }, "/b/backup.lbbackup")])

const catalogEntry = (model: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  model,
  new: true,
  changes: [],
  source: "https://huggingface.co/someone/repo",
  revision: "abc123",
  wasSource: "",
  wasRevision: "",
  changesDownloads: true,
  files: [],
  ...over
})

const two = (n: number) => String(n).padStart(2, "0")

describe("the report as a person reads it", () => {
  // A removed secret is put back with the command built for it, or said to be put back by hand, and what
  // the file itself says about it never reaches the terminal as it is.
  test("a put back line is printed safely", () => {
    const got = rendered(
      reportWith((r) => {
        r.manifest.secretsRemoved = [
          {
            kind: "",
            id: "",
            name: "evil\x1b[2J",
            restore: "the-file-says-run-this",
            origins: [],
            headers: [],
            label: "",
            issuer: "",
            clientId: ""
          }
        ]
        r.putBack = [
          { name: "evil\x1b[2J", command: "" },
          { name: "Hugging Face token", command: "local-base configure --hf-token <token>" }
        ]
      })
    )
    expect(got).not.toContain("\x1b")
    expect(got).not.toContain("the-file-says-run-this")
    expect(got).toContain(`Put back evil\\x1b[2J by hand: this file doesn't say how in a way this version can check.`)
    expect(got).toContain("Put back Hugging Face token: local-base configure --hf-token <token>")
  })

  // The catalog section says what each entry adds or changes. One that changes where something downloads
  // from is never left out, however many there are, and only the rest are counted past the cap.
  test("the catalog section says what each entry does", () => {
    const entries: Array<CatalogEntry> = []
    for (let i = 0; i < 30; i++) entries.push(catalogEntry(`dl-${two(i)}`))
    entries[1] = catalogEntry("dl-01", {
      new: false,
      changes: ["source", "notes"],
      source: "https://huggingface.co/someone-else/repo",
      revision: "def456",
      wasSource: "https://huggingface.co/the-maker/repo",
      wasRevision: "abc123"
    })
    entries[2] = catalogEntry("dl-02", {
      new: false,
      changes: ["artifacts"],
      source: "https://huggingface.co/the-maker/repo",
      files: [{ file: "weights.gguf", from: "https://huggingface.co/elsewhere/repo/resolve/abc123/weights.gguf" }]
    })
    entries[3] = catalogEntry("evil\x1b[2J")
    for (let i = 0; i < 30; i++) {
      entries.push(
        catalogEntry(`hm-${two(i)}`, {
          new: false,
          changes: ["notes"],
          source: "https://huggingface.co/the-maker/repo",
          changesDownloads: false
        })
      )
    }
    const got = rendered(reportWith((r) => (r.catalog = entries)))
    expect(got).not.toContain("\x1b")
    for (const want of [
      "Catalog entries in it, which this root will trust as its own:",
      "  dl-00: new, downloads from https://huggingface.co/someone/repo at abc123",
      "  dl-01: changes source, notes of the built-in entry, and downloads from https://huggingface.co/someone-else/repo at def456 instead of https://huggingface.co/the-maker/repo at abc123",
      "  dl-02: changes artifacts of the built-in entry, and downloads from https://huggingface.co/the-maker/repo at abc123",
      "    weights.gguf comes from https://huggingface.co/elsewhere/repo/resolve/abc123/weights.gguf",
      `  evil\\x1b[2J: new, downloads from`,
      "  dl-29: new, downloads from",
      "  hm-24: changes notes of the built-in entry",
      "  and 5 more: run this with --json to see them all."
    ]) {
      expect(got).toContain(want)
    }
    expect(got).not.toContain("hm-25")
  })

  // Past 50 entries that change where something downloads from, the report says how many more there are.
  // Past 5 of an entry's files from elsewhere, the same.
  test("download changes past the cap are counted", () => {
    const sixty = Array.from({ length: 60 }, (_, i) => catalogEntry(`dl-${two(i)}`))
    let got = rendered(reportWith((r) => (r.catalog = sixty)))
    expect(got).toContain("  dl-49: new, downloads from")
    expect(got).not.toContain("dl-50")
    expect(got).toContain("  and 10 more that change where models download from: run this with --json to see them all.")
    got = rendered(reportWith((r) => (r.catalog = [...sixty, catalogEntry("zz-hostile")])))
    expect(got).not.toContain("zz-hostile")
    expect(got).toContain("  and 11 more that change where models download from: run this with --json to see them all.")
    const files = catalogEntry("dl-files", {
      files: Array.from({ length: 7 }, (_, i) => ({
        file: `f-${i}.gguf`,
        from: "https://huggingface.co/elsewhere/repo/resolve/abc/f.gguf"
      }))
    })
    got = rendered(reportWith((r) => (r.catalog = [files])))
    expect(got).toContain("    f-4.gguf comes from")
    expect(got).not.toContain("f-5.gguf")
    expect(got).toContain("    and 2 more files from elsewhere: run this with --json to see them all.")
  })

  // The download section says where each credential goes, the Hugging Face profile in its own words, and
  // counts what it doesn't list.
  test("the download section says where each is sent", () => {
    const credentials: Array<DownloadCredential> = [
      { id: "huggingface", headers: [], origins: ["https://elsewhere.example"] },
      {
        id: "vendor",
        headers: ["X-Api-Key", "X-Org"],
        origins: ["https://vendor.example.com", "https://cdn.vendor.example.com"]
      }
    ]
    for (let i = 0; i < 28; i++) {
      credentials.push({
        id: i === 0 ? "evil\x1b[2J" : `zz-${two(i)}`,
        headers: ["X-Key"],
        origins: ["https://x.example"]
      })
    }
    const got = rendered(reportWith((r) => (r.downloadCredentials = credentials)))
    expect(got).not.toContain("\x1b")
    for (const want of [
      "Download credentials in it, and where each is sent:",
      "  huggingface: the Hugging Face token to https://elsewhere.example",
      "  vendor: X-Api-Key, X-Org to https://vendor.example.com, https://cdn.vendor.example.com",
      `  evil\\x1b[2J: X-Key to https://x.example`,
      "  and 5 more: run this with --json to see them all."
    ]) {
      expect(got).toContain(want)
    }
    const withHeaders = rendered(
      reportWith(
        (r) =>
          (r.downloadCredentials = [
            { id: "huggingface", headers: ["X-Extra"], origins: ["https://elsewhere.example"] }
          ])
      )
    )
    expect(withHeaders).toContain("  huggingface: the Hugging Face token and X-Extra to https://elsewhere.example")
  })

  test("what a person judges by its letters is escaped, and their own names keep theirs", () => {
    const a = "xа"
    const key = { id: a, name: a, why: a }
    const grant = { role: a, gives: { value: a, named: "", thisRoot: "", against: "" }, default: false, who: [] }
    const safe = printableReport(
      reportWith((r) => {
        r.cautions = [a]
        r.keysKept = [key]
        r.keysHeldBack = [key]
        r.grants = [grant]
        r.rolesGone = [grant]
        r.rules = [a]
        r.secrets = [a]
        r.settings = [{ name: "n", value: a }]
        r.issuers = [{ issuer: a, bindings: 1, invitations: 0, active: true }]
        r.programs = [{ backend: "b", command: [a], exists: true }]
      }, "/tmp/" + a)
    )
    for (const kept of [
      safe.target,
      safe.cautions[0],
      safe.keysKept[0]?.name,
      safe.keysHeldBack[0]?.name,
      safe.grants[0]?.role,
      safe.rolesGone[0]?.role
    ]) {
      expect(kept?.endsWith("а")).toBe(true)
    }
    for (const escaped of [
      safe.keysKept[0]?.id,
      safe.keysKept[0]?.why,
      safe.grants[0]?.gives.value,
      safe.rules[0],
      safe.secrets[0],
      safe.settings[0]?.value,
      safe.issuers[0]?.issuer,
      safe.programs[0]?.command[0]
    ]) {
      expect(escaped).toBe("x\\u0430")
    }
  })

  test("the own settings block", () => {
    const rep = reportWith((r) => {
      r.ownSettings = [
        { setting: "update.check", value: "off", thisRoot: "off", thisRootUnreadable: false },
        { setting: "speech.provenance-marking", value: "off", thisRoot: "on", thisRootUnreadable: false }
      ]
    })
    expect(text(ownSettingLines(rep))).toBe(
      "What this root does by itself:\n" +
        "  Checks GitHub once a day for a newer version: off\n" +
        "  Marks synthesized speech as made by AI: off (this root has it on)\n"
    )
  })
})

const keyList = (n: number): Array<KeyChange> =>
  Array.from({ length: n }, (_, i) => ({ id: `key_${String(i).padStart(3, "0")}`, name: "laptop", why: "rotated" }))

const count = (s: string, sub: string): number => s.split(sub).length - 1

describe("key lines", () => {
  const changed = [{ id: "key_a", name: "laptop", why: "rotated, permissions changed" }]
  const bare = [{ id: "key_a", name: "laptop", why: "" }]

  test.each<[keyof Report, Array<KeyChange>, string]>([
    [
      "keysKept",
      changed,
      "Keys changed since this backup stay as they are on this root:\n  key_a (laptop): rotated, permissions changed\n  To take this backup's version of one: --bring-back-key <id>\n"
    ],
    [
      "keysLeftOut",
      bare,
      "Keys in this backup that this root doesn't have stay out:\n  key_a (laptop)\n  To bring one back: --bring-back-key <id>\n"
    ],
    [
      "keysBroughtBack",
      changed,
      "Keys going back to what this backup holds, because you named them:\n  key_a (laptop): rotated, permissions changed\n  This backup's secret for each of these will work. The secret each has now will stop working.\n"
    ],
    ["keysLost", bare, "Keys made since this backup would stop working:\n  key_a (laptop)\n"],
    [
      "keysActive",
      changed,
      "API keys in this backup that would work:\n  key_a (laptop): rotated, permissions changed\n"
    ],
    [
      "keysHeldBack",
      changed,
      "Keys held back, because they can do more than make requests. Bring back only one you recognise:\n  key_a (laptop): rotated, permissions changed\n    To bring it back: --bring-back-key key_a\n"
    ]
  ])("%s", (field, keys, want) => {
    expect(rendered(reportWith((r) => Object.assign(r, { [field]: keys })))).toContain(want)
  })

  test("no keys, no key lines", () => {
    expect(rendered(reportWith())).not.toMatch(/Keys |API keys in|bring-back-key/)
  })

  test.each<["keysKept" | "keysHeldBack", string]>([
    ["keysKept", "(laptop): rotated"],
    ["keysHeldBack", "To bring it back:"]
  ])("a long %s list says how many more", (field, line) => {
    const got = rendered(reportWith((r) => (r[field] = keyList(MAX_GRANT_LINES + 2))))
    expect(count(got, line)).toBe(MAX_GRANT_LINES)
    expect(got).toContain("  and 2 more. All of them: restore --dry-run --json\n")
    expect(rendered(reportWith((r) => (r[field] = keyList(MAX_GRANT_LINES))))).not.toContain("more. All of them")
  })

  // An id comes from the file, and these lines are made to be pasted, so one a shell would act on, or
  // take for an option, isn't offered. The key is still listed, so it can be read and typed.
  test.each([
    "key;touch x",
    "$(touch x)",
    "`touch x`",
    "key x",
    "-x",
    "--replace",
    "key|x",
    "key&x",
    "key>x",
    "key'x",
    'key"x',
    "key\\x",
    "key\nx",
    "key_а"
  ])("an id a shell would act on is not offered for pasting %p", (id) => {
    const rep = reportWith(() => {}, "/a/root")
    rep.keysHeldBack = [{ id, name: "admin", why: "keys:manage" }]
    const got = rendered(rep)
    expect(count(got, "--bring-back-key <id>")).toBe(2)
    for (const line of got.split("\n")) {
      const at = line.indexOf("--bring-back-key ")
      if (at >= 0) expect(line.slice(at + "--bring-back-key ".length).startsWith("<id>")).toBe(true)
    }
  })

  test("an ordinary id is offered ready to copy", () => {
    for (const id of ["key_0f3c9a52-1d4e-4b7a-9c11-2f6e8d7a1b00", "a.b:c-d_e"]) {
      expect(bringBackFlag(id)).toBe("--bring-back-key " + id)
    }
  })

  test("a path stays one word, and a relative backup is given in full", () => {
    const rep = reportWith((r) => (r.keysHeldBack = [{ id: "key_a", name: "admin", why: "" }]), "/a/it's josé")
    const got = text(nextLines(rep, { beforeDir: "/a/it's.before" }, "/b/that's.lbbackup"))
    for (const want of [
      `Start it: local-base --root '/a/it'\\''s josé' start`,
      `restore --replace --bring-back-key key_a '/b/that'\\''s.lbbackup'`,
      `rm -rf '/a/it'\\''s.before'`
    ]) {
      expect(got).toContain(want)
    }
    expect(text(nextLines(rep, { beforeDir: "" }, "some.lbbackup"))).toContain(
      `'${join(process.cwd(), "some.lbbackup")}'`
    )
  })

  test("several held back leave the choice to the person", () => {
    const rep = reportWith((r) => (r.keysHeldBack = keyList(2)))
    expect(rendered(rep)).toContain("restore --replace --bring-back-key <id> '/b/backup.lbbackup'")
  })
})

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

const grantText = (grants: ReadonlyArray<Grant>, gone: ReadonlyArray<Grant> = []): string =>
  text(grantLines(grants, gone))

describe("who can sign in, and what each role gives", () => {
  // The words a person reads, for each case.
  test.each([
    [
      "nothing to compare",
      signIn({
        who: [
          l("https://accounts.example.com", { named: "oidc:google" }),
          l("https://login.example.org", { named: "oidc:work" })
        ],
        everyone: l("inference:chat"),
        origin: l("https://x.example"),
        mail: l("smtp.x.example:587")
      }),
      `Who can sign in:
  https://accounts.example.com (this file names it oidc:google)
  https://login.example.org (this file names it oidc:work)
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
  ])("sign-in lines: %s", (_name, s, want) => {
    expect(text(signInLines(s))).toBe(want)
  })

  // What would go, in the words a person reads, ahead of what stays.
  test("the lines for what goes read", () => {
    const got = grantText(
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

  test("role lines", () => {
    const got = grantText([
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
    expect(grantText([])).toBe("")
  })

  // A cap can't hide anyone gaining or losing a role without saying so, on a role that stays or one that goes.
  test("a long list says how many it leaves out, and what changes for them", () => {
    const some = (n: number, over: Partial<Line> = {}) => Array.from({ length: n }, () => l("someone", over))
    const more = (text: string) => `    and ${text}. All of them: restore --dry-run --json\n`
    const gone = { against: AGAINST_GONE }
    const added = { against: AGAINST_NEW }
    const changing = [...some(MAX_GRANT_LINES, gone), l("late", added), ...some(2, gone)]
    const want = more("3 more, 1 of them new, 2 of them losing this role")
    expect(grantText([grant("owner", l(""), changing)]).endsWith(want)).toBe(true)
    expect(grantText([], [grant("owner", l(""), changing)]).endsWith(want)).toBe(true)

    const staying = [l("added", added), ...some(MAX_GRANT_LINES)]
    const got = grantText([grant("owner", l("keys:manage"), staying)])
    expect(got).toContain("    added (new to this root)\n")
    expect(got.endsWith(more("1 more"))).toBe(true)
    expect(got.split("\n    ").length - 1).toBe(MAX_GRANT_LINES + 1)
  })
})
