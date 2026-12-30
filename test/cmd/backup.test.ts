// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The password of a backup, from a file, from stdin and typed at a real terminal. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { type Cli, runApp, sandbox } from "./harness.ts"

const box = sandbox()
const HF = "hf_BACKUP_PLANTED_1"
const PASSWORD = "PLANTED backup password"
const MAIN = join(import.meta.dir, "..", "..", "src", "main.ts")

/** Puts the key of stored secrets somewhere new, as on another computer. */
const newKey = (): string => {
  const key = join(dirname(fresh()), "key")
  box.env({ LOCALBASE_SECRETS_KEY_FILE: key })
  return key
}

const withToken = async () => {
  newKey()
  const cli = await box.root()
  await cli.ok("configure --hf-token", HF)
  return cli
}

const token = (cli: Cli) => cli.store((st) => st.loadConfig()).then((c) => c?.hfToken)

const fresh = (): string => {
  const dir = box.path("out")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, "b.lbbackup")
}

const passwordFile = (body: string | Uint8Array, mode = 0o600): string => {
  const path = join(dirname(fresh()), "password")
  fs.writeFileSync(path, body, { mode })
  return path
}

/** Runs the real command at a terminal, typing each answer once its question shows. */
const typing = async (cli: Cli, args: ReadonlyArray<string>, ...answers: ReadonlyArray<readonly [string, string]>) => {
  let out = ""
  const left = [...answers]
  let from = 0
  const child = Bun.spawn([process.execPath, MAIN, "--root", cli.dir, ...args], {
    env: process.env,
    terminal: {
      cols: 200,
      rows: 50,
      data(terminal, chunk) {
        out += Buffer.from(chunk).toString()
        const [question, answer] = left[0] ?? []
        if (question === undefined || answer === undefined) return
        const at = out.indexOf(question, from)
        if (at < 0) return
        from = at + question.length
        left.shift()
        terminal.write(answer)
      }
    }
  })
  const code = await child.exited
  child.terminal?.close()
  return { code, out, unasked: left.map(([question]) => question) }
}

const NEW = "Password (blank for none): "
const AGAIN = "The same password again: "
const OPEN = "Its password: "

test("a script is never asked: without a password its backup leaves secrets out, and says how to keep them", async () => {
  const cli = await withToken()
  const file = fresh()
  const said = await cli.run("backup --output", file)
  expect(said.code).toBe(0)
  expect(said.stderr).toContain("leaves out your secrets")
  expect(said.stderr).toContain("--password-file <file>")
  expect(said.stdout).toContain(`Hugging Face token: local-base --root ${cli.dir} configure --hf-token`)
  const there = box.noRoot()
  const restored = await there.ok("restore --yes --no-port-probe", file)
  expect(restored).toContain("Secrets it leaves out, for you to enter again after the restore:\n  Hugging Face token\n")
  expect(restored).toContain(`Put back Hugging Face token: local-base --root ${there.dir} configure --hf-token <token>`)
  expect(await token(there)).toBe("")
  // Over a root that has its own, they go too, and it says so before it asks.
  await cli.refused("Re-run with --yes", "restore --replace --no-port-probe", file)
  expect(await cli.ok("restore --dry-run --replace --no-port-probe", file)).toContain(
    "This root's own are replaced too"
  )
})

test("a password from a file encrypts everything, and a restore elsewhere brings the secrets back", async () => {
  const cli = await withToken()
  const file = fresh()
  // As an editor leaves it, on Windows too.
  const password = passwordFile(PASSWORD + "\r\n")
  const made = await cli.json("backup --output", file, "--password-file", password)
  expect(made).toMatchObject({ encrypted: true, manifest: { secrets: "included" } })
  expect(fs.readFileSync(file).includes(HF)).toBe(false)
  expect(cli.audit().at(-1)?.attributes).toMatchObject({ secretsincluded: true, encrypted: true })

  newKey()
  const there = box.noRoot()
  await there.fails("This backup is encrypted. Run this at a terminal", "restore --yes", file)
  await there.fails("isn't the password", "restore --yes", file, "--password-file", passwordFile("PLANTED other"))
  expect(fs.existsSync(there.dir)).toBe(false)
  const restored = await there.ok("restore --yes --no-port-probe", file, "--password-file", passwordFile(PASSWORD))
  expect(restored).toContain("It is encrypted with a password.")
  expect(await token(there)).toBe(HF)
  expect(await there.json("secrets status")).toMatchObject({ encrypted: 1, asText: [], unreadable: [] })
  for (const root of [cli, there])
    for (const log of ["logs/events.jsonl", "logs/audit.jsonl"]) expect(root.file(log) ?? "").not.toContain(PASSWORD)
})

test("text without a password only when asked for in so many words", async () => {
  const cli = await withToken()
  const file = fresh()
  const { out } = await cli.run("backup --unencrypted-secrets --output", file)
  expect(out).toContain("contains your secrets and is not encrypted: Hugging Face token")
  const there = box.noRoot()
  await there.fails("isn't encrypted, although", "restore --yes", file, "--password-file", passwordFile(PASSWORD))
  await there.ok("restore --yes --no-port-probe", file)
  expect(await token(there)).toBe(HF)
})

test("a password that can't be meant makes no backup", async () => {
  const cli = await withToken()
  const file = fresh()
  const refused = (want: string, ...rest: Array<string>) => cli.refused(want, "backup --output", file, ...rest)
  await refused("no password in", "--password-file", passwordFile("\n"))
  await refused("no password in", "--password-file", passwordFile(""))
  await refused("needs a file", "--password-file", "")
  await refused("at least 8", "--password-file", passwordFile("short"))
  await refused("more than one line", "--password-file", passwordFile("PLANTED one\nPLANTED two\n"))
  await refused("isn't text", "--password-file", passwordFile(new Uint8Array(12).fill(0xff)))
  await refused("Give only one of", "--exclude-secrets", "--unencrypted-secrets")
  await refused("Give only one of", "--exclude-secrets", "--password-file", passwordFile(PASSWORD))
  await cli.fails("there is no file at", "backup --output", file, "--password-file", box.path("not-there"))
  expect(fs.existsSync(file)).toBe(false)
  const shared = passwordFile(PASSWORD)
  fs.chmodSync(shared, 0o644)
  expect(await cli.ok("backup --output", file, "--password-file", shared)).toContain(`Other users can read ${shared}`)
})

test("a secret that can't be decrypted is left out of an encrypted backup too, and named", async () => {
  const cli = await withToken()
  fs.writeFileSync(newKey(), Buffer.alloc(32, 7).toString("base64"))
  const { code, stderr, stdout } = await cli.run("backup --output", fresh(), "--password-file", passwordFile(PASSWORD))
  expect(code).toBe(0)
  expect(stderr).toContain("leaves out secrets that can't be decrypted: Hugging Face token")
  expect(stdout).toContain(`Hugging Face token: local-base --root ${cli.dir} configure --hf-token`)
})

test("a password through stdin, by the real program, is in no argument", async () => {
  const cli = await withToken()
  const file = fresh()
  const child = Bun.spawn(
    [process.execPath, MAIN, "--root", cli.dir, "backup", "--output", file, "--password-file", "-"],
    {
      env: process.env,
      stdin: new TextEncoder().encode(PASSWORD + "\n"),
      stdout: "pipe",
      stderr: "pipe"
    }
  )
  expect([await child.exited, await new Response(child.stderr).text()]).toEqual([
    0,
    expect.stringContaining("encrypted")
  ])
  const there = box.noRoot()
  await there.ok("restore --yes --no-port-probe", file, "--password-file", passwordFile(PASSWORD))
  expect(await token(there)).toBe(HF)
})

test.skipIf(process.platform === "win32")(
  "at a terminal it asks, never shows what is typed, and asks again",
  async () => {
    const cli = await withToken()
    const file = fresh()
    const made = await typing(
      cli,
      ["backup", "--output", file],
      [NEW, "short\r"],
      [NEW, `${PASSWORD}\r`],
      [AGAIN, "PLANTED typo\r"],
      // Backspace, an arrow key, and a line begun again.
      [NEW, `PLANTED wrong\x15${PASSWORD}x\x7f\x1b[D\r`],
      [AGAIN, `${PASSWORD}\r`]
    )
    expect(made).toMatchObject({ code: 0, unasked: [] })
    expect(made.out).toContain("there is no way to recover it")
    expect(made.out).toContain("at least 8 characters")
    expect(made.out).toContain("weren't the same")
    expect(made.out).not.toContain("PLANTED")

    const there = box.noRoot()
    const restored = await typing(
      there,
      ["restore", "--no-port-probe", file],
      [OPEN, "PLANTED wrong\r"],
      [OPEN, `${PASSWORD}\r`],
      ["Continue? [y/N] ", "y\r"]
    )
    expect(restored).toMatchObject({ code: 0, unasked: [] })
    expect(restored.out).toContain("isn't the password of this backup. Try again.")
    expect(restored.out).not.toContain("PLANTED")
    expect(await token(there)).toBe(HF)
  }
)

/** Whether a terminal shows what is typed. */
const shows = (terminal: Bun.Terminal) => (terminal.localFlags & 0x8) !== 0

test.skipIf(process.platform === "win32")(
  "what is typed between two questions stays hidden, and typing shows again however it ends",
  async () => {
    const cli = await withToken()
    const file = fresh()
    await cli.ok("backup --output", file, "--password-file", passwordFile(PASSWORD))
    const ends: ReadonlyArray<readonly [string, (child: Bun.Subprocess) => void, number]> = [
      ["answers", (child) => child.terminal?.write(`PLANTED typo\r${PASSWORD}\r`), 0],
      ["Ctrl-C", (child) => child.terminal?.write("PLANTED\x03"), 130],
      ["Ctrl-D", (child) => child.terminal?.write("PLANTED\x04"), 1],
      // The next question shows that the half-typed word after the first answer has arrived. A signal sent along with
      // the word can overtake it, and the terminal then rightly shows it, as typing is back on.
      ["SIGTERM", (child) => child.terminal?.write("PLANTED typo\rPLANTED"), 130],
      // The answer is taken once the line has ended, and making the key from it takes far longer than this does.
      ["Ctrl-C while the key is made", (child) => child.terminal?.write("PLANTED typo\r"), 130]
    ]
    for (const [how, end, code] of ends) {
      const there = box.noRoot()
      let out = ""
      let hidden: boolean | undefined
      const child = Bun.spawn([process.execPath, MAIN, "--root", there.dir, "restore", "--dry-run", file], {
        env: process.env,
        terminal: {
          cols: 200,
          rows: 50,
          data(terminal, chunk) {
            out += Buffer.from(chunk).toString()
            if (hidden !== undefined && how.includes("while") && /\n$/.test(out)) terminal.write("\x03")
            if (how === "SIGTERM" && !child.killed && out.split(OPEN).length === 3) child.kill("SIGTERM")
            if (hidden !== undefined || !out.includes(OPEN)) return
            hidden = !shows(terminal)
            end(child)
          }
        }
      })
      expect([how, await child.exited, hidden, shows(child.terminal!)]).toEqual([how, code, true, true])
      child.terminal?.close()
      expect(out).not.toContain("PLANTED")
      expect([how, out.includes("Interrupted. Nothing was changed")]).toEqual([how, code === 130])
      expect(fs.readdirSync(dirname(there.dir)).filter((name) => name.includes("temporary"))).toEqual([])
    }
  }
)

test("every command it prints to put a secret back works as printed, on the root it is about", async () => {
  const cli = await withToken()
  box.env({ VALUE: "PLANTED-1" })
  await cli.ok("configure --otel-headers", "X-A=PLANTED")
  await cli.ok(
    "access oidc add --id google --name",
    "Our Google",
    "--issuer=https://accounts.example.com",
    "--client-id=c",
    "--client-secret-env=VALUE",
    "--origin=https://ai.example.com"
  )
  await cli.ok(
    "access email configure --host smtp.example.com --port 587 --security starttls --username u --password-env VALUE --from a@example.com"
  )
  await cli.ok("auth-profiles add --id corp --origin https://models.example --header-env X-Token=VALUE")
  const file = fresh()
  const made = await cli.run("backup --output", file)
  const there = box.noRoot()
  const restored = await there.ok("restore --yes --no-port-probe", file)

  const example: Record<string, string> = {
    "<token>": "hf_X",
    "<key=value,...>": "X-A=1",
    "<ENVIRONMENT_VARIABLE>": "VALUE",
    "<smtp.example.com>": "smtp.example.com",
    "<587>": "587",
    "<tls|starttls>": "tls",
    "<username>": "u",
    "<localbase@example.com>": "a@example.com"
  }
  const commands = (said: string) =>
    [...said.matchAll(/: local-base (--root .*(?:configure|add) .*)$/gm)].map((m) => m[1] ?? "")
  for (const [on, said] of [
    [cli, made.stdout],
    [there, restored]
  ] as const) {
    expect(commands(said).length).toBe(5)
    for (const command of commands(said)) {
      const filled = command.replace(/<[^<>]+>/g, (hole) => example[hole] ?? hole)
      // As a shell reads it.
      const args = Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${filled}`])
        .stdout.toString()
        .trimEnd()
        .split("\n")
      const ran = await runApp(args)
      expect([command, ran.code, ran.code === 0 ? "" : ran.out]).toEqual([command, 0, ""])
      expect(args.slice(0, 2)).toEqual(["--root", on.dir])
    }
  }
  expect(await token(there)).toBe("hf_X")
  // A root that lost its key prints the same ones.
  newKey()
  expect(commands(await cli.ok("secrets status")).sort()).toEqual(commands(made.stdout).sort())
  // Nothing went to the default root instead.
  expect(fs.existsSync(join(process.env["HOME"] ?? "", ".local", "share", "local-base"))).toBe(false)
})

test("with a password, a file that is no backup is called that", async () => {
  const file = fresh()
  for (const body of ["", "something else"]) {
    fs.writeFileSync(file, body, { mode: 0o600 })
    const given = ["--password-file", passwordFile(PASSWORD)]
    await box.noRoot().fails("This is not a LocalBase backup", "restore --dry-run", file, ...given)
  }
})

test.skipIf(process.platform === "win32")("what is typed before the first question is no answer to it", async () => {
  const cli = await withToken()
  const file = fresh()
  let out = ""
  let answered = false
  const child = Bun.spawn([process.execPath, MAIN, "--root", cli.dir, "backup", "--output", file], {
    env: process.env,
    terminal: {
      cols: 200,
      rows: 50,
      data(terminal, chunk) {
        out += Buffer.from(chunk).toString()
        if (answered || !out.includes(NEW)) return
        answered = true
        terminal.write(`${PASSWORD}\r${PASSWORD}\r`)
      }
    }
  })
  // An Enter pressed too early would otherwise be a blank password, and a backup without the secrets.
  child.terminal?.write("early\r")
  expect(await child.exited).toBe(0)
  child.terminal?.close()
  expect(out).toContain("What you typed before the question isn't used")
  expect(out).not.toContain("PLANTED")
  const there = box.noRoot()
  await there.ok("restore --yes --no-port-probe", file, "--password-file", passwordFile(PASSWORD))
  expect(await token(there)).toBe(HF)
})

test.skipIf(process.platform === "win32")("at a terminal, blank leaves secrets out, and Ctrl-C stops", async () => {
  const cli = await withToken()
  const [blank, stopped, script] = [fresh(), fresh(), fresh()]
  const [left, interrupted, quiet] = await Promise.all([
    typing(cli, ["backup", "--output", blank], [NEW, "\r"]),
    typing(cli, ["backup", "--output", stopped], [NEW, "PLANTED\x03"]),
    typing(cli, ["--non-interactive", "backup", "--output", script])
  ])
  expect(left).toMatchObject({ code: 0, out: expect.stringContaining("leaves out your secrets") })
  expect([interrupted.code, fs.existsSync(stopped)]).toEqual([130, false])
  expect([quiet.code, quiet.out.includes(NEW), fs.existsSync(script)]).toEqual([0, false, true])
})
