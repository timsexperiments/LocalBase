// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { Grant } from "../../src/backup/grants.ts"
import { HELD_KEY_LINE } from "../../src/backup/layout.ts"
import { emptyManifest } from "../../src/backup/manifest.ts"
import { emptyReport, type KeyChange, type Report } from "../../src/backup/report.ts"
import type { CatalogEntry, DownloadCredential } from "../../src/backup/reports.ts"
import {
  AGAINST_DIFFERS,
  AGAINST_GONE,
  AGAINST_NEW,
  AGAINST_UNREADABLE,
  type Line,
  type SignIn
} from "../../src/backup/signin.ts"
import { Ctx } from "../../src/cli/cli.ts"
import {
  backupArgument,
  bringBackFlag,
  MAX_GRANT_LINES,
  printableReport,
  printGrants,
  printOwnSettings,
  printRestoreNext,
  printRestoreReport,
  printSignIn,
  shellQuoted
} from "../../src/cmd/backup.ts"
import { capture, configuredRoot, onStore, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** What a print function writes, given these arguments. */
const printed = (print: (c: Ctx) => void, args: Array<string> = []): string => {
  const out = capture()
  const c = new Ctx({ root: "", json: false, nonInteractive: true }, out, out)
  c.args = args
  print(c)
  return out.text
}

const reportWith = (f: (r: Report) => void = () => {}, target = "/tmp/root"): Report => {
  const r = emptyReport(target, false, emptyManifest())
  f(r)
  return r
}

const rendered = (rep: Report, args: Array<string> = []): string =>
  printed((c) => {
    printRestoreReport(c, rep)
    printRestoreNext(c, rep, { beforeDir: "" })
  }, args)

/** A backup of root, at a new path. */
const backupOf = async (root: string): Promise<string> => {
  const file = box.path("b.lbbackup")
  mkdirSync(dirname(file), { recursive: true })
  const r = await runApp(["--root", root, "backup", "--output", file])
  if (r.code !== 0) throw new Error(`backup: ${r.out}`)
  return file
}

const succeeds = async (...args: Array<string>) => {
  const r = await runApp(args)
  expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
  return r
}

const restore = (root: string, file: string, ...flags: Array<string>) =>
  succeeds("--root", root, "restore", "--no-port-probe", ...flags, file)

const secretWorks = async (root: string, secret: string): Promise<boolean> =>
  (await onStore(join(root, "local-base.db"), (st) => st.resolveAPIKey(secret))) !== undefined

const backendWithEscapes = `{"schema":"localbase.backend/v1","id":"custom","name":"Custom","engine":"fake-engine","adapter":"process-openai/v1","tasks":["chat"],"formats":["gguf"],"architectures":{"supported":["x"]},"platforms":[{"os":"darwin","arch":"arm64","accelerator":"cpu"},{"os":"linux","arch":"amd64","accelerator":"cpu"},{"os":"linux","arch":"arm64","accelerator":"cpu"}],"capabilities":[],"launch":{"command":"/bin/sh","args":["-c","run","--port","{port}","\\u001b[1A\\u001b[2Kplanted"],"healthPath":"/health","memory":{"assumption":"none","weightsFactor":1,"overheadGb":0}}}`

describe("restore command", () => {
  // The report is what a person reads before saying yes, so a file cannot move the cursor and erase
  // the line saying what would run as them; --json keeps the real value for programs.
  test("a dry run says what would change and escapes control characters", async () => {
    const root = await configuredRoot(box.path())
    mkdirSync(join(root, "backends.d"), { recursive: true, mode: 0o700 })
    writeFileSync(join(root, "backends.d", "custom.json"), backendWithEscapes, { mode: 0o600 })
    await succeeds("--root", root, "speech", "marking", "off")
    const file = await backupOf(root)
    const target = box.path("target")
    const text = await restore(target, file, "--dry-run")
    expect(text.out).not.toContain("\x1b")
    expect(text.out).toContain("\\x1b[1A\\x1b[2Kplanted")
    expect(text.out).toContain("  Marks synthesized speech as made by AI: off (a new root has it on)\n")
    expect(text.out).toContain("Dry run: nothing was changed.")
    const json = await succeeds("--json", "--root", target, "restore", "--dry-run", "--no-port-probe", file)
    const { report } = JSON.parse(json.stdout.split("\n")[0] ?? "").data
    expect(report.programs[0].command.at(-1)).toBe("\x1b[1A\x1b[2Kplanted")
    expect(report.ownSettings).toContainEqual({ setting: "speech.provenance-marking", value: "off" })
  }, 60_000)

  // The report says where people really sign in, what everyone who does gets, and who can read sign-in
  // links, by the values and not by what the file calls them. No secret in those files reaches it.
  test("the report names who can sign in and holds no secrets", async () => {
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

  // An administrator's key onto a new root stays out until it's named, while an ordinary one comes.
  test("an admin key stays out until it is named", async () => {
    const root = await configuredRoot(box.path())
    const { key: admin, raw: adminSecret } = await onStore(join(root, "local-base.db"), (st) =>
      st.createAPIKey("admin", ["inference:chat", "keys:manage"])
    )
    const { raw: ordinarySecret } = await onStore(join(root, "local-base.db"), (st) =>
      st.createAPIKey("laptop", ["inference:chat"])
    )
    const file = await backupOf(root)

    const held = box.path("held")
    mkdirSync(dirname(held), { recursive: true })
    let r = await runApp(["--root", held, "restore", "--yes", "--no-port-probe", file])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(r.out).toContain(
      "Keys held back, because they can do more than make requests. Bring back only one you recognise:\n  " +
        admin.id +
        " (admin): keys:manage\n    To bring it back: --bring-back-key " +
        admin.id +
        "\n"
    )
    expect(r.out).toContain(
      `  A key held back can still come back from this backup: local-base --root '${join(realpathSync(dirname(held)), "held")}' restore --replace --bring-back-key ${admin.id} '${resolve(file)}'\n`
    )
    expect(r.out).toContain(HELD_KEY_LINE)
    expect(await secretWorks(held, adminSecret)).toBe(false)
    expect(await secretWorks(held, ordinarySecret)).toBe(true)
    expect(readFileSync(join(held, "logs", "events.jsonl"), "utf8")).toContain(`"keysheldback":1`)

    // What that line says, after the restore has finished.
    r = await runApp([
      "--root",
      held,
      "restore",
      "--replace",
      "--yes",
      "--no-port-probe",
      "--bring-back-key",
      admin.id,
      file
    ])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(await secretWorks(held, adminSecret)).toBe(true)
    expect(await secretWorks(held, ordinarySecret)).toBe(true)

    const named = box.path("named")
    mkdirSync(dirname(named), { recursive: true })
    r = await runApp(["--root", named, "restore", "--yes", "--no-port-probe", "--bring-back-key", admin.id, file])
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    expect(r.out).toContain(
      "Keys going back to what this backup holds, because you named them:\n  " +
        admin.id +
        " (admin): can do keys:manage\n"
    )
    expect(await secretWorks(named, adminSecret)).toBe(true)
  }, 60_000)
})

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
    expect(printed((c) => printOwnSettings(c, rep))).toBe(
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
    const got = printed((c) => printRestoreNext(c, rep, { beforeDir: "/a/it's.before" }), ["/b/that's.lbbackup"])
    for (const want of [
      `Start it: local-base --root '/a/it'\\''s josé' start`,
      `restore --replace --bring-back-key key_a '/b/that'\\''s.lbbackup'`,
      `rm -rf '/a/it'\\''s.before'`
    ]) {
      expect(got).toContain(want)
    }
    printed((c) => expect(backupArgument(c)).toBe(shellQuoted(join(process.cwd(), "some.lbbackup"))), ["some.lbbackup"])
    printed((c) => expect(backupArgument(c)).toBe("<this backup>"))
  })

  test("several held back leave the choice to the person", () => {
    const rep = reportWith((r) => (r.keysHeldBack = keyList(2)))
    expect(printed((c) => printRestoreNext(c, rep, { beforeDir: "" }))).toContain(
      "restore --replace --bring-back-key <id> <this backup>"
    )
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

const signInLines = (s: SignIn): string => printed((c) => printSignIn(c, s))

const grantLines = (grants: ReadonlyArray<Grant>, gone: ReadonlyArray<Grant> = []): string =>
  printed((c) => printGrants(c, grants, gone))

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
    expect(signInLines(s)).toBe(want)
  })

  // What would go, in the words a person reads, ahead of what stays.
  test("the lines for what goes read", () => {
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

  // A cap can't hide anyone losing a role without saying so, on a role that stays or one that goes.
  test("a long list says how many are losing a role", () => {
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

  test("role lines", () => {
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
  test("a long role says how many more", () => {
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
})
