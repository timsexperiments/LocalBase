// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { configuredRoot, runApp, sandbox } from "./harness.ts"

const box = sandbox()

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

describe("printed values (commands)", () => {
  // Each command that prints a value someone else chose, given one: as an argument here, or stored in the
  // root by the step before. A command may refuse it, or fail. Either way what it prints is safe.
  test.each(Object.entries(hostileValues))(
    "commands print hostile values safely: %s",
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
  test("commands leave ordinary text alone", async () => {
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
  ])("a root path holding control characters is shown not obeyed: %s", async (_name, name, want) => {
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
