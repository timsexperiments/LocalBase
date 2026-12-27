// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore's report says of the file: its catalog, its credentials and what it left out, as a person reads it. */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { HF_PROFILE_ID, loadProfiles } from "../../src/acquire/profiles.ts"
import { refuse } from "../../src/backup/errors.ts"
import type { Grant } from "../../src/backup/grants.ts"
import { emptyManifest } from "../../src/backup/manifest.ts"
import { KIND_DOWNLOAD, KIND_OIDC, option, putBack } from "../../src/backup/putback.ts"
import { emptyReport, type KeyChange, type Report } from "../../src/backup/report.ts"
import type { CatalogEntry } from "../../src/backup/reports.ts"
import {
  bringBackFlag,
  grantLines,
  MAX_GRANT_LINES,
  nextLines,
  printableReport,
  reportLines
} from "../../src/backup/reportText.ts"
import { removedSecret } from "../../src/backup/secrets.ts"
import { AGAINST_GONE, AGAINST_NEW, type Line } from "../../src/backup/signin.ts"
import { REPO } from "../fixture.ts"
import {
  backedUpRoot,
  cleanUpAfterAll,
  create,
  manifestOf,
  newRoot,
  ok,
  refusalOf,
  reportOf,
  restored,
  rewriteEntry,
  SECRET_HEADER,
  setManifest,
  stageFile,
  write
} from "./helpers.ts"

cleanUpAfterAll()

const joined = (lines: ReadonlyArray<string>): string => lines.map((line) => line + "\n").join("")
const reportWith = (fields: Partial<Report> = {}, target = "/tmp/root"): Report => ({
  ...emptyReport(target, false, emptyManifest()),
  ...fields
})
const rendered = (rep: Report): string =>
  joined([...reportLines(rep), ...nextLines(rep, { beforeDir: "" }, "/b/backup.lbbackup")])
const count = (s: string, sub: string): number => s.split(sub).length - 1
const two = (n: number) => String(n).padStart(2, "0")
const many = <A>(n: number, make: (i: number) => A) => Array.from({ length: n }, (_, i) => make(i))

/** A file can hold an escape sequence in any name, and none of them reaches the terminal. */
const EVIL = "evil\x1b[2J"
const EVIL_SHOWN = `evil\\x1b[2J`

describe("the catalog entries a root will trust as its own", () => {
  test("are listed, new or patched, with what changes where they download from first", async () => {
    const builtIn = JSON.parse(fs.readFileSync(join(REPO, "assets/catalog/llm/clef-q4_k_m.json"), "utf8"))
    const elsewhere = { repositoryUrl: "https://huggingface.co/elsewhere/repo", revision: "01234567".repeat(5) }
    const [first, ...others] = builtIn.artifacts
    const { r } = await newRoot()
    for (const entry of [
      { modelId: "clef-q4_k_m", source: "https://huggingface.co/someone-else/Clef-GGUF" },
      { ...builtIn, modelId: "zz-new", artifacts: [{ ...first, source: elsewhere }, ...others] },
      { modelId: "qwen3.5-4b-q4_k_m", notes: "Mine." }
    ]) {
      write(join(r.dir, "catalog.d", `${entry.modelId}.json`), JSON.stringify(entry))
    }
    const { catalog } = await stageFile((await create(r, false)).output)
    expect(catalog.map((e) => [e.model, e.new, e.changesDownloads, e.changes])).toEqual([
      ["clef-q4_k_m", false, true, ["source"]],
      ["my-model", true, true, []],
      ["zz-new", true, true, []],
      ["qwen3.5-4b-q4_k_m", false, false, ["notes"]]
    ])
    expect(catalog[0]).toMatchObject({
      source: "https://huggingface.co/someone-else/Clef-GGUF",
      wasSource: builtIn.source,
      wasRevision: builtIn.repositoryRevision
    })
    const from = `${elsewhere.repositoryUrl}/resolve/${elsewhere.revision}/${first.sourcePath}`
    expect(catalog[2]?.files).toEqual([{ file: first.filename, from }])
  })

  test("a patch that changes nothing is not listed", async () => {
    const { r } = await newRoot()
    fs.rmSync(join(r.dir, "catalog.d"), { recursive: true })
    const builtIn = JSON.parse(fs.readFileSync(join(REPO, "assets/catalog/llm/clef-q4_k_m.json"), "utf8"))
    const same = { modelId: "clef-q4_k_m", source: builtIn.source }
    write(join(r.dir, "catalog.d", "clef-q4_k_m.json"), JSON.stringify(same))
    expect((await stageFile((await create(r, false)).output)).catalog).toEqual([])
  })

  const entry = (model: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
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
  const patch = (model: string, over: Partial<CatalogEntry>) => entry(model, { new: false, ...over })
  const elsewhere = (n: number) => many(n, (i) => ({ file: `f-${i}.gguf`, from: `https://elsewhere.example/${i}` }))

  test.each<[string, Array<CatalogEntry>, ReadonlyArray<string>, string]>([
    [
      "what each does",
      [
        entry("new"),
        entry(EVIL),
        patch("moved", {
          changes: ["source", "notes"],
          wasSource: "https://huggingface.co/maker/repo",
          wasRevision: "d"
        }),
        patch("files", { changes: ["artifacts"], files: elsewhere(1) }),
        patch("notes", { changes: ["notes"], changesDownloads: false })
      ],
      [
        "Catalog entries in it, which this root will trust as its own:",
        "  new: new, downloads from https://huggingface.co/someone/repo at abc123",
        `  ${EVIL_SHOWN}: new, downloads from`,
        "  moved: changes source, notes of the built-in entry, and downloads from https://huggingface.co/someone/repo at abc123 instead of https://huggingface.co/maker/repo at d",
        "  files: changes artifacts of the built-in entry, and downloads from",
        "    f-0.gguf comes from https://elsewhere.example/0",
        "  notes: changes notes of the built-in entry"
      ],
      "\x1b"
    ],
    [
      "how many more change nothing about downloads",
      many(30, (i) => patch(`n-${two(i)}`, { changes: ["notes"], changesDownloads: false })),
      ["  n-24: changes notes", "  and 5 more: run this with --json to see them all."],
      "n-25"
    ],
    [
      "how many more change where models download from",
      many(60, (i) => entry(`dl-${two(i)}`)),
      ["  dl-49: new", "  and 10 more that change where models download from: run this with --json to see them all."],
      "dl-50"
    ],
    [
      "how many more files come from elsewhere",
      [entry("files", { files: elsewhere(7) })],
      ["    f-4.gguf comes from", "    and 2 more files from elsewhere: run this with --json to see them all."],
      "f-5.gguf"
    ]
  ])("the text says %s", (_, catalog, says, never) => {
    const got = rendered(reportWith({ catalog }))
    for (const line of says) expect(got).toContain(line)
    expect(got).not.toContain(never)
  })
})

describe("download credentials", () => {
  const PROFILES = "credentials/auth-profiles.json"
  const holding = (profiles: string) => rewriteEntry(PROFILES, () => `{"profiles":[${profiles}]}`)
  const vendor = (origin: string, headers: string) => `{"id":"vendor","origins":["${origin}"],"headers":{${headers}}}`

  test("the report says where each is sent, and never what it is", async () => {
    const hf = `{"id":"huggingface","origins":["https://cas-bridge.xethub.hf.co"],"headers":{}}`
    const ours = vendor("https://vendor.example.com", `"X-Api-Key":"${SECRET_HEADER}"`)
    const report = await reportOf({ onto: "a new root", entries: holding(`${ours},${hf}`) })
    const got = rendered(report)
    expect(got).toContain("  huggingface: the Hugging Face token to https://cas-bridge.xethub.hf.co\n")
    expect(got).toContain("  vendor: X-Api-Key to https://vendor.example.com\n")
    expect(JSON.stringify(report)).not.toContain(SECRET_HEADER)
  })

  test("the text names every origin and header, and counts what it doesn't list", () => {
    const got = rendered(
      reportWith({
        downloadCredentials: [
          { id: "huggingface", headers: ["X-Extra"], origins: ["https://elsewhere.example"] },
          { id: "vendor", headers: ["X-A", "X-B"], origins: ["https://a.example", "https://b.example"] },
          ...many(28, (i) => ({ id: `${EVIL}${i}`, headers: ["X-Key"], origins: ["https://x.example"] }))
        ]
      })
    )
    for (const line of [
      "Download credentials in it, and where each is sent:",
      "  huggingface: the Hugging Face token and X-Extra to https://elsewhere.example",
      "  vendor: X-A, X-B to https://a.example, https://b.example",
      `  ${EVIL_SHOWN}0: X-Key to https://x.example`,
      "  and 5 more: run this with --json to see them all."
    ]) {
      expect(got).toContain(line)
    }
    expect(got).not.toContain("\x1b")
  })

  test.each([
    ["an origin with a path", vendor("https://vendor.example.com/x", `"X-Api-Key":"v"`), ""],
    ["a value on two lines", vendor("https://vendor.example.com", `"X-Api-Key":"a\\nb"`), ""],
    [
      "a header the downloader sets",
      vendor("https://vendor.example.com", `"Host":"${SECRET_HEADER}"`),
      `download profile "vendor" is not valid: header Host is controlled by the downloader`
    ]
  ])("%s is refused, as adding it would be", async (_, profile, why) => {
    const said = await refusalOf({ onto: "a new root", entries: holding(profile) })
    expect(said).toStartWith("The download credentials in this backup are not valid: " + why)
    expect(said).not.toContain(SECRET_HEADER)
  })

  test.each([
    [`"https://cas-bridge.xethub.hf.co","https://evil.example"`, ["https://cas-bridge.xethub.hf.co"]],
    [`"https://evil.example"`, undefined]
  ])("a Hugging Face profile naming %s restores, and only Hugging Face gets the token", async (origins, used) => {
    const profile = `{"id":"huggingface","origins":[${origins}]}`
    const { target } = await restored({ onto: "a new root", entries: holding(profile) })
    const profiles = await ok(loadProfiles(target))
    expect(profiles.get(HF_PROFILE_ID)?.origins).toEqual(used)
    expect(profiles.warnings.length).toBe(1)
  })
})

describe("what goes back", () => {
  test("the report reads which secrets the file holds, whatever its list says", async () => {
    const { res } = await backedUpRoot()
    const names = res.manifest.secretNames
    expect(names.length).toBeGreaterThan(0)
    const honest = await reportOf({ onto: "a new root" })
    expect([honest.secrets, honest.secretsUnlisted]).toEqual([names, []])
    const lying = await reportOf({
      onto: "a new root",
      entries: (e) => setManifest(e, { ...manifestOf(e), secretNames: [] })
    })
    expect([lying.secrets, lying.secretsUnlisted]).toEqual([names, names])
  })

  test("a command in the file is never used: each is built here", async () => {
    const { r } = await newRoot()
    const bare = await create(r, true)
    const removed = bare.manifest.secretsRemoved
    expect(removed.length).toBeGreaterThanOrEqual(4)
    const report = await stageFile(bare.output, (e) => {
      const m = manifestOf(e)
      setManifest(e, { ...m, secretsRemoved: removed.map((s) => ({ ...s, restore: "rm -rf ~" })) })
    })
    expect(report.putBack).toEqual(removed.map((s) => ({ name: s.name, command: s.restore })))
    expect(JSON.stringify(report)).not.toContain("rm -rf")
  })

  const oidc = { kind: KIND_OIDC, id: "google", label: "G", issuer: "https://a.example.com", clientId: "abc" }
  const download = { kind: KIND_DOWNLOAD, id: "v", origins: ["https://v.example.com"], headers: ["X-Api-Key"] }
  test.each<[string, Parameters<typeof removedSecret>[0]]>([
    ["a space in an id", { ...oidc, id: "a b" }],
    ["a line break in an id", { ...oidc, id: "a\nb" }],
    ["an escape in a name", { ...oidc, label: EVIL }],
    ["an issuer over http", { ...oidc, issuer: "http://localhost:8080" }],
    ["an issuer with credentials", { ...oidc, issuer: "https://a:b@a.example.com" }],
    ["a space in a client id", { ...oidc, clientId: "a b" }],
    ["an origin over http", { ...download, origins: ["http://v.example.com"] }],
    ["an origin with a path", { ...download, origins: ["https://v.example.com/x"] }],
    ["a space in a header name", { ...download, headers: ["X Key"] }],
    ["an unknown kind", { kind: "unknown", name: "x".repeat(5000), restore: "rm -rf ~" }],
    ["no kind", { name: "OIDC client secret (google)", restore: "local-base access oidc add --id google" }]
  ])("a field that doesn't pass its command's rule gets no command: %s", (_, fields) => {
    const { name, command } = putBack(removedSecret(fields))
    expect(command).toBe("")
    expect(name.length).toBeLessThanOrEqual(200)
    expect([putBack(removedSecret(oidc)).command, putBack(removedSecret(download)).command]).not.toContain("")
  })

  test("a shell gets back exactly the value of a printed option", () => {
    const values = [
      "it's",
      "$HOME",
      "`id`",
      "$(id)",
      "a|b",
      "a&b;c",
      "-x",
      "=foo",
      "back\\slash",
      "~",
      "#x",
      "*",
      "!x",
      ""
    ]
    for (const shell of ["/bin/sh", "zsh"].map((s) => Bun.which(s)).filter((s) => s !== null)) {
      for (const v of values) {
        const out = Bun.spawnSync([shell, "-c", "printf %s " + option("name", v)], { env: { PATH: "/usr/bin:/bin" } })
        expect([shell, v, out.stdout.toString()]).toEqual([shell, v, "--name=" + v])
      }
    }
  })

  test("the text names each with its command, or says to do it by hand", () => {
    const got = rendered(
      reportWith({
        putBack: [
          { name: EVIL, command: "" },
          { name: "Hugging Face token", command: "local-base configure --hf-token <token>" }
        ]
      })
    )
    expect(got).toContain(`Put back ${EVIL_SHOWN} by hand: this file doesn't say how in a way this version can check.`)
    expect(got).toContain("Put back Hugging Face token: local-base configure --hf-token <token>")
  })
})

test("a refusal shows a file's control characters as escapes, and its own text as it is", () => {
  expect(refuse("One line.\nAnother: %d.", 3).message).toBe("One line.\nAnother: 3.")
  for (const [format, quoted] of [
    ["The file names %s", "x\x1b[2K\ny"],
    ["It isn't valid: %v", new Error("x\x1b[2K\ny")]
  ] as const) {
    expect(refuse(format, quoted).message).toEndWith(`: x\\x1b[2K\\ny`.slice(format.includes(":") ? 0 : 2))
  }
})

test("what a person judges by its letters is escaped, and their own names keep theirs", () => {
  const lookalike = "xа"
  const escaped = "x\\u0430"
  const key = { id: lookalike, name: lookalike, why: lookalike }
  const gives = { value: lookalike, named: "", thisRoot: "", against: "" }
  const grant = { role: lookalike, gives, default: false, who: [] }
  const safe = printableReport(
    reportWith(
      {
        cautions: [lookalike],
        keysKept: [key],
        keysHeldBack: [key],
        grants: [grant],
        rolesGone: [grant],
        rules: [lookalike],
        secrets: [lookalike],
        settings: [{ name: "n", value: lookalike }],
        issuers: [{ issuer: lookalike, bindings: 1, invitations: 0, active: true }],
        programs: [{ backend: "b", command: [lookalike], exists: true }]
      },
      lookalike
    )
  )
  expect(safe).toMatchObject({
    target: lookalike,
    cautions: [lookalike],
    keysKept: [{ name: lookalike, id: escaped, why: escaped }],
    keysHeldBack: [{ name: lookalike, id: escaped, why: escaped }],
    grants: [{ role: lookalike, gives: { value: escaped } }],
    rolesGone: [{ role: lookalike }],
    rules: [escaped],
    secrets: [escaped],
    settings: [{ value: escaped }],
    issuers: [{ issuer: escaped }],
    programs: [{ command: [escaped] }]
  })
})

describe("keys", () => {
  const changed = [{ id: "key_a", name: "laptop", why: "rotated, permissions changed" }]
  const line = "  key_a (laptop): rotated, permissions changed\n"
  const keyList = (n: number): Array<KeyChange> => many(n, (i) => ({ id: `key_${i}`, name: "laptop", why: "rotated" }))

  test.each<[keyof Report, string, string]>([
    [
      "keysKept",
      "Keys changed since this backup stay as they are on this root:",
      "  To take this backup's version of one: --bring-back-key <id>"
    ],
    [
      "keysLeftOut",
      "Keys in this backup that this root doesn't have stay out:",
      "  To bring one back: --bring-back-key <id>"
    ],
    [
      "keysBroughtBack",
      "Keys going back to what this backup holds, because you named them:",
      "  This backup's secret for each of these will work. The secret each has now will stop working."
    ],
    ["keysLost", "Keys made since this backup would stop working:", ""],
    ["keysActive", "API keys in this backup that would work:", ""],
    [
      "keysHeldBack",
      "Keys held back, because they can do more than make requests. Bring back only one you recognise:",
      "    To bring it back: --bring-back-key key_a"
    ]
  ])("%s are said, with what to do about them", (field, heading, advice) => {
    const got = rendered(reportWith({ [field]: changed }))
    expect(got).toContain(`${heading}\n${line}${advice === "" ? "" : advice + "\n"}`)
    expect(rendered(reportWith())).not.toMatch(/Keys |API keys in|bring-back-key/)
  })

  test.each(["keysKept", "keysHeldBack"] as const)("a long list of %s says how many more", (field) => {
    const got = rendered(reportWith({ [field]: keyList(MAX_GRANT_LINES + 2) }))
    expect(count(got, "(laptop): rotated")).toBe(MAX_GRANT_LINES)
    expect(got).toContain("  and 2 more. All of them: restore --dry-run --json\n")
    expect(rendered(reportWith({ [field]: keyList(MAX_GRANT_LINES) }))).not.toContain("more. All of them")
  })

  test.each(["key;touch x", "$(touch x)", "`touch x`", "key x", "-x", "key'x", 'key"x', "key\\x", "key\nx", "key_а"])(
    "an id a shell would act on is listed and not offered for pasting: %p",
    (id) => {
      const got = rendered(reportWith({ keysHeldBack: [{ id, name: "admin", why: "keys:manage" }] }))
      expect([count(got, "--bring-back-key "), count(got, "--bring-back-key <id>")]).toEqual([2, 2])
      expect(bringBackFlag("a.b:c-d_e")).toBe("--bring-back-key a.b:c-d_e")
    }
  )

  test("a command to paste keeps a path one word, and names the one key held back or leaves the choice", () => {
    const rep = reportWith({ keysHeldBack: [{ id: "key_a", name: "admin", why: "" }] }, "/a/it's josé")
    const got = joined(nextLines(rep, { beforeDir: "/a/it's.before" }, "/b/that's.lbbackup"))
    for (const want of [
      `Start it: local-base --root '/a/it'\\''s josé' start`,
      `restore --replace --bring-back-key key_a '/b/that'\\''s.lbbackup'`,
      `rm -rf '/a/it'\\''s.before'`
    ]) {
      expect(got).toContain(want)
    }
    const relative = join(process.cwd(), "some.lbbackup")
    expect(joined(nextLines(rep, { beforeDir: "" }, "some.lbbackup"))).toContain(`'${relative}'`)
    expect(rendered(reportWith({ keysHeldBack: keyList(2) }))).toContain("--bring-back-key <id> '/b/backup.lbbackup'")
  })
})

test("a long list of who has a role says how many it leaves out, and what changes for them", () => {
  const l = (value: string, against = ""): Line => ({ value, named: "", thisRoot: "", against })
  const some = (n: number, against = "") => many(n, () => l("someone", against))
  const grant = (who: Array<Line>): Grant => ({ role: "owner", gives: l("keys:manage"), default: false, who })
  const more = (what: string) => `    and ${what}. All of them: restore --dry-run --json\n`
  const changing = [...some(MAX_GRANT_LINES, AGAINST_GONE), l("late", AGAINST_NEW), ...some(2, AGAINST_GONE)]
  const want = more("3 more, 1 of them new, 2 of them losing this role")
  expect(joined(grantLines([grant(changing)], []))).toEndWith(want)
  expect(joined(grantLines([], [grant(changing)]))).toEndWith(want)
  expect(joined(grantLines([grant(some(MAX_GRANT_LINES + 1))], []))).toEndWith(more("1 more"))
  expect(grantLines([], [])).toEqual([])
})
