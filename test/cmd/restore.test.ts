// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { HELD_KEY_LINE } from "../../src/backup/layout.ts"
import { type Cli, sandbox } from "./harness.ts"

const box = sandbox()

const backupOf = async (cli: Cli): Promise<string> => {
  const file = box.path("b.lbbackup")
  await cli.ok("backup --unencrypted-secrets --output", file)
  return file
}

const secretWorks = async (cli: Cli, secret: string) =>
  (await cli.store((st) => st.resolveAPIKey(secret))) !== undefined

const writeJSON = (cli: Cli, name: string, value: unknown) => {
  mkdirSync(join(cli.dir, name, ".."), { recursive: true, mode: 0o700 })
  writeFileSync(join(cli.dir, name), JSON.stringify(value), { mode: 0o600 })
}

// The report is what a person reads before saying yes, so a file cannot move the cursor and erase the line
// saying what would run as them; --json keeps the real value for programs.
test("a dry run says what would change and run, with control characters escaped", async () => {
  const cli = await box.root()
  writeJSON(cli, "backends.d/custom.json", {
    ...{ schema: "localbase.backend/v1", id: "custom", name: "Custom", engine: "fake-engine", capabilities: [] },
    ...{ adapter: "process-openai/v1", tasks: ["chat"], formats: ["gguf"], architectures: { supported: ["x"] } },
    platforms: [{ os: process.platform, arch: process.arch, accelerator: "cpu" }],
    launch: {
      ...{
        command: "/bin/sh",
        args: ["-c", "run", "--port", "{port}", "\x1b[1A\x1b[2Kplanted"],
        healthPath: "/health"
      },
      memory: { assumption: "none", weightsFactor: 1, overheadGb: 0 }
    }
  })
  await cli.ok("speech marking off")
  await cli.ok("configure --no-create-key --web-search http://192.168.1.20:8080")
  const file = await backupOf(cli)
  const target = box.noRoot()
  const text = await target.ok("restore --no-port-probe --dry-run", file)
  expect(text).not.toContain("\x1b")
  expect(text).toContain("\\x1b[1A\\x1b[2Kplanted")
  expect(text).toContain("  Marks synthesized speech as made by AI: off (a new root has it on)\n")
  expect(text).toContain("  web-search.address: http://192.168.1.20:8080\n")
  expect(text).toContain("Dry run: nothing was changed.")
  const { report } = await target.json("restore --no-port-probe --dry-run", file)
  expect(report.programs[0].command.at(-1)).toBe("\x1b[1A\x1b[2Kplanted")
  expect(report.ownSettings).toContainEqual({ setting: "speech.provenance-marking", value: "off" })
})

// By the values, and not by what the file calls them.
test("the report says who can sign in, and holds no secrets", async () => {
  const secrets = ["planted-client-id", "planted-client-secret", "planted-username", "planted-password"]
  const [clientId, clientSecret, username, password] = secrets
  const cli = await box.root()
  writeJSON(cli, "ui-access.json", {
    provider: {
      kind: "direct",
      registrations: [
        {
          ...{ kind: "oidc", id: "google", name: "A friendly name", issuer: "https://sign-in.example.com", clientId },
          clientAuthentication: { kind: "client-secret-basic", clientSecret }
        }
      ]
    },
    origin: "https://localbase.example.com",
    permissions: ["access:manage", "keys:manage"]
  })
  writeJSON(cli, "email-delivery.json", {
    ...{ host: "smtp.example.com", port: 587, security: "starttls", from: "a@example.com" },
    authentication: { kind: "password", username, password }
  })
  const file = await backupOf(cli)
  const text = await box.noRoot().ok("restore --dry-run --no-port-probe", file)
  for (const want of [
    "Who can sign in:\n  https://sign-in.example.com (this file names it oidc:google)\n",
    "Everyone who signs in through a provider gets: access:manage, keys:manage\n",
    "Address people sign in at: https://localbase.example.com\n",
    "Mail server, which can read sign-in links: smtp.example.com:587\n"
  ])
    expect(text).toContain(want)
  const json = await box.noRoot().ok("--json restore --dry-run --no-port-probe", file)
  expect(json).toContain(`"https://sign-in.example.com"`)
  for (const secret of [...secrets, "A friendly name"]) expect(text + json).not.toContain(secret)
})

test("a key that can do more than make requests stays out until it is named", async () => {
  const cli = await box.root()
  const admin = await cli.store((st) => st.createAPIKey("admin", ["inference:chat", "keys:manage"]))
  const ordinary = await cli.store((st) => st.createAPIKey("laptop", ["inference:chat"]))
  const file = await backupOf(cli)
  const restore = "restore --yes --no-port-probe"
  const named = `--bring-back-key ${admin.key.id}`

  const held = box.noRoot()
  const said = await held.ok(restore, file)
  expect(said).toContain(`\n  ${admin.key.id} (admin): keys:manage\n    To bring it back: ${named}\n`)
  expect(said).toContain(`local-base --root '${held.dir}' restore --replace ${named} '${file}'\n`)
  expect(said).toContain(HELD_KEY_LINE)
  expect([await secretWorks(held, admin.raw), await secretWorks(held, ordinary.raw)]).toEqual([false, true])
  expect(held.file("logs/events.jsonl")).toContain(`"keysheldback":1`)

  // What that line says, after the restore has finished.
  await held.ok(`${restore} --replace ${named}`, file)
  expect([await secretWorks(held, admin.raw), await secretWorks(held, ordinary.raw)]).toEqual([true, true])

  const fresh = box.noRoot()
  expect(await fresh.ok(`${restore} ${named}`, file)).toContain(`\n  ${admin.key.id} (admin): can do keys:manage\n`)
  expect(await secretWorks(fresh, admin.raw)).toBe(true)
})
