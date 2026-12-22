// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { HELD_KEY_LINE } from "../../src/backup/layout.ts"
import { configuredRoot, onStore, runApp, sandbox } from "./harness.ts"

const box = sandbox()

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
