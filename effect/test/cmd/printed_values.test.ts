// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/printed_values_test.go, for this unit's commands. Go walks its AST for prints that
// bypass Ctx.Info; here Ctx.info/error/out take template literals, so their formats are literal by
// type, and the source is read for the writes and TextErrors that go around them.
import { describe, expect, test } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { configuredRoot, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const SRC = resolve(import.meta.dir, "../../src")

/** Every .ts file under dir, as paths relative to src. */
const sources = (dir: string, recurse: boolean): Array<string> =>
  readdirSync(join(SRC, dir), { withFileTypes: true }).flatMap((d) => {
    const rel = `${dir}/${d.name}`
    if (d.isDirectory()) return recurse ? sources(rel, true) : []
    return d.name.endsWith(".ts") ? [rel] : []
  })

const count = (text: string, re: RegExp): number => [...text.matchAll(re)].length

/**
 * printsDirectly: every file that writes to a terminal without Ctx.info, Ctx.error or Ctx.out, how many
 * times, and why that's safe.
 */
const printsDirectly: Record<string, readonly [number, string]> = {
  "cli/cli.ts": [
    9,
    "the escaping itself (info, error, out), JSON envelopes, the failure (through shownMessage), this program's version and help"
  ],
  "cmd/usage.ts": [1, "printUsage: a table's writer; each outside value goes through printable"],
  "cmd/logs.ts": [2, "--follow --json lines, unchanged, which a script reads (to a stream, or a test's writer)"],
  "cmd/models.ts": [2, "a percentage"],
  "cmd/backup.ts": [2, "the Continue? question, and the interruption message: both this program's own words"],
  "cmd/upgrade.ts": [1, "the Continue? question, this program's own words"],
  "cmd/labdebug.ts": [1, "the lab listener's own failure, in a non-release build"],
  "audit/audit.ts": [
    1,
    "its writer is the command's, with no Ctx; the class is a word of ours and the path goes through printable"
  ]
}

/** keepsLineBreaks: every value printed with line breaks of its own, documents this program encoded. */
const keepsLineBreaks: Record<string, string> = {
  "cmd/config.ts": "TOML, which writes a line break in a value as \\n",
  "cmd/imports.ts": "JSON: models export and backends show",
  "cmd/connect.ts": "snippets a person copies, from this program's templates"
}

/** writesItsOwnLines: everywhere that builds a TextError, which prints unescaped. */
const writesItsOwnLines: Record<string, readonly [number, string]> = {
  "install/reason.ts": [
    2,
    "integrityError and messageError; their messages escape each value where install builds them"
  ]
}

const DIRECT = /\b(?:stdout|stderr)\.write\(|\bconsole\.(?:log|error|warn|info)\(|\bw\.write\(/g

describe("printed_values_test.go", () => {
  // A TextError prints as it is, on trust, so a new one fails until someone has read it.
  test("TestEveryTextErrorIsNamed", () => {
    const seen: Record<string, number> = {}
    for (const f of sources(".", true).map((p) => p.slice(2))) {
      const n = count(readFileSync(join(SRC, f), "utf8"), /new TextError\(/g)
      if (n > 0) seen[f] = n
    }
    expect(seen).toEqual(Object.fromEntries(Object.entries(writesItsOwnLines).map(([f, [n]]) => [f, n])))
  })

  // Every value on a terminal is escaped, so a stored name can't move the cursor or fake a line. That
  // holds only if nothing prints around info and error, so this reads the source for anything that does.
  test("TestEveryPrintedValueIsEscaped", () => {
    const direct: Record<string, number> = {}
    const lines: Array<string> = []
    for (const f of [...sources("cmd", false), ...sources("cli", false), ...sources("audit", false)]) {
      const text = readFileSync(join(SRC, f), "utf8")
      // Comments don't print.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
      const n = count(code, DIRECT)
      if (n > 0) direct[f] = n
      if (/new Lines\(/.test(code)) lines.push(f)
    }
    expect(direct).toEqual(Object.fromEntries(Object.entries(printsDirectly).map(([f, [n]]) => [f, n])))
    expect(lines.sort()).toEqual(Object.keys(keepsLineBreaks).sort())
  })
})

/** hostileValues: what a stored name or an argument might hold. Go's "not utf-8" ("x\xffy") has no JS
 * string: an argument's bytes reach a Bun program decoded. */
const hostileValues: Record<string, string> = {
  "erase and a fake line": "x\x1b[2K\nFAKE-LINE",
  "c1 control": "x\u009b1A",
  "reversed text": "x‮y",
  "line separator": "x y",
  nul: "a\x00b"
}

/** unsafeOnATerminal: what in printed text could still move the cursor, reorder it or fake a line. */
const unsafeOnATerminal = (out: string): string => {
  for (const r of ["\x1b", "\x07", "\u009b", "‮", " ", "\x00"]) if (out.includes(r)) return JSON.stringify(r)
  for (const line of out.split("\n")) if (line.trim().startsWith("FAKE-LINE")) return "a value started its own line"
  return ""
}

const lineWith = (out: string, what: string): string =>
  out.split("\n").find((l) => unsafeOnATerminal(l) === what || l.trim().startsWith("FAKE-LINE")) ?? ""

describe("printed_values_test.go (commands)", () => {
  // Each command that prints a value someone else chose, given one: as an argument here, or stored in the
  // root by the step before. A command may refuse it, or fail. Either way what it prints is safe. (Go's
  // list also has the other units' commands: connect, access, local sessions, models export/import,
  // feed, backends, auth-profiles, diagnostics.)
  test.each(Object.entries(hostileValues))(
    "TestCommandsPrintHostileValuesSafely: %s",
    async (_name, hostile) => {
      const root = await configuredRoot(box.path())
      for (const args of [
        ["keys", "create", "--name", hostile],
        ["keys", "list"],
        ["keys", "revoke", hostile],
        ["keys", "rotate", hostile],
        ["keys", "scopes", hostile],
        ["configure", "--llm-models", hostile],
        ["connect", hostile],
        ["connect", "curl", "--create-key", "--name", hostile],
        ["access", "show"],
        ["access", "users", "list"],
        ["access", "users", "show", hostile],
        ["access", "email", "show"],
        ["access", "policy", "show"],
        ["access", "bindings"],
        ["local", "sessions", "list"],
        ["models", "list"],
        ["models", "show", hostile],
        ["models", "export", hostile],
        ["models", "import", hostile],
        ["feed", "status"],
        ["feed", "use", hostile],
        ["backends", "list"],
        ["backends", "show", hostile],
        ["auth-profiles", "list"],
        ["voices", "list"],
        ["usage"],
        ["status"],
        ["doctor"],
        ["service", "status"],
        ["logs"],
        ["diagnostics", "--output", join(root, "bundle-" + hostile.length + ".zip")],
        [hostile]
      ]) {
        const r = await runApp(["--root", root, ...args])
        // Only the line it's in: some commands print a new key's secret.
        const what = unsafeOnATerminal(r.out)
        expect({ args, what, line: what === "" ? "" : lineWith(r.out, what).slice(0, 200) }).toEqual({
          args,
          what: "",
          line: ""
        })
      }
    },
    180_000
  )

  // Ordinary text in another alphabet, and a backslash someone wrote, are left alone.
  test("TestCommandsLeaveOrdinaryTextAlone", async () => {
    const root = await configuredRoot(box.path())
    for (const name of ["日本語", "written \\x1b out"]) {
      const made = await runApp(["--root", root, "keys", "create", "--name", name])
      expect(made.code).toBe(0)
      expect((await runApp(["--root", root, "keys", "list"])).out).toContain(name)
    }
  })

  // A root's path comes back in many messages. It's shown as it is, and nothing in it acts on the
  // terminal, including the kind of sequence redaction would have removed.
  test.each([
    ["erase line", "x\x1b[2Ky", "x\\x1b[2Ky"],
    ["osc", "x\x1b]0;x\x07y", "x\\x1b]0;x\\x07y"],
    ["bare esc", "x\x1by", "x\\x1by"],
    ["c1", "x\u009b1Ay", "x\\x9b1Ay"]
  ])("TestARootPathHoldingControlCharactersIsShownNotObeyed: %s", async (_name, name, want) => {
    // A file where the root should be: the refusal names the path.
    const dir = box.path("files")
    mkdirSync(dir, { recursive: true })
    const path = join(dir, name)
    writeFileSync(path, "not a root", { mode: 0o600 })
    const r = await runApp(["--root", path, "keys", "list"])
    expect(r.code).not.toBe(0)
    expect(unsafeOnATerminal(r.out)).toBe("")
    expect(r.out).toContain(want)
  })
})
