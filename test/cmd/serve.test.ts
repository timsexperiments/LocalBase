// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { Ctx } from "../../src/cli/cli.ts"
import { serveReporter } from "../../src/cmd/serve.ts"
import { capture, type Cli, sandbox } from "./harness.ts"

const box = sandbox()

test.each([
  ["--log-level warning --port 0", `log-level: Invalid option: expected one of "debug"|"info"|"warn"|"error"`],
  ["--log-level INFO --port 0", "--port must be"],
  ["--log-level warn+2 --port 0", "--port must be"],
  ["--tts-port 70000", "--tts-port must be from 1 to 65535"],
  ["--stt-port 0", "--stt-port must be from 1 to 65535"],
  ["--max-connections=-1", "--max-connections must be from 0 to 10000000"],
  ["--max-connections-per-ip x", "max-connections-per-ip"],
  ["--run-memory-limit-mib 0", "--run-memory-limit-mib must be from 1"],
  ["--runs-memory-limit-mib 0", "--runs-memory-limit-mib must be from 1"]
])("serve %s is refused before the root is made", async (flags, want) => {
  const cli = box.noRoot()
  await cli.refused(want, `serve --no-llm ${flags}`)
  expect(existsSync(cli.dir)).toBe(false)
})

test("a bad port of a runtime that is off doesn't matter", async () => {
  const cli = await box.root()
  const r = await cli.run(`serve --no-llm --no-tts --tts-port 70000 --port ${await box.busyPort()}`)
  expect(r.code).not.toBe(0)
  expect(r.out).not.toContain("--tts-port")
})

test("serve reports its address, its sign-in link and its end", () => {
  const report = (json: boolean) => {
    const out = capture()
    const r = serveReporter(new Ctx({ root: "", json, nonInteractive: false }, out, out))
    r.started("http://127.0.0.1:2273", { llm: true, stt: false }, "http://127.0.0.1:2273/x#t")
    r.stopped()
    return out.text
  }
  expect(report(true)).toBe(
    `{"baseUrl":"http://127.0.0.1:2273","enabled":{"llm":true,"stt":false},"event":"started","loginLink":"http://127.0.0.1:2273/x#t"}\n{"event":"stopped","exitCode":0}\n`
  )
  expect(report(false)).toStartWith("LocalBase gateway listening on http://127.0.0.1:2273\n")
  expect(report(false)).toContain("\n  http://127.0.0.1:2273/x#t\n")
})

/** Whether serve --no-auth is refused here; one that isn't goes on to fail at a port that is taken. */
const noAuthRefused = async (cli: Cli, flags = "") => {
  const r = await cli.run(`serve --no-auth --no-llm --port ${await box.busyPort()} ${flags}`)
  expect(r.code).not.toBe(0)
  const refused = r.out.includes("Refusing --no-auth")
  if (refused) expect(r.code).toBe(2)
  return refused
}

test("serve refuses --no-auth on any address but loopback, wherever the address came from", async () => {
  const cli = await box.root()
  const loopback = ["", "--host=", "--host 127.0.0.1", "--llm-host 0.0.0.0"]
  for (const flags of loopback)
    expect({ flags, refused: await noAuthRefused(cli, flags) }).toEqual({ flags, refused: false })
  for (const host of ["0.0.0.0", "::", "192.168.1.9"]) expect(await noAuthRefused(cli, `--host ${host}`)).toBe(true)

  box.env({ LOCALBASE_LLM_HOST: "0.0.0.0", LOCALBASE_STT_HOST: "0.0.0.0" })
  expect(await noAuthRefused(cli)).toBe(false)
  box.env({ LOCALBASE_HOST: "192.168.1.9" })
  expect(await noAuthRefused(cli)).toBe(true)
  delete process.env["LOCALBASE_HOST"]

  for (const saved of ["0.0.0.0", ""]) {
    const db = new Database(cli.db)
    db.run("UPDATE config SET gateway_host = ?", [saved])
    db.close()
    expect(await noAuthRefused(cli)).toBe(true)
    expect(await noAuthRefused(cli, "--host=")).toBe(true)
    expect(await noAuthRefused(cli, "--host 127.0.0.1")).toBe(false)
  }
})

test.each([
  ["LOCALBASE_PORT", "0", "must be an integer from 1 to 65535"],
  ["LOCALBASE_LLM_PORT", "65536", "must be an integer from 1 to 65535"],
  ["LOCALBASE_STT_PORT", "x", "must be an integer from 1 to 65535"],
  ["LOCALBASE_CTX_SIZE", "100", "must be an integer from 2048 to 2147483647"]
])("%s=%s is bad input", async (name, value, want) => {
  const cli = await box.root()
  box.env({ [name]: value })
  for (const command of ["doctor", `serve --no-llm --port ${await box.busyPort()}`])
    await cli.refused(`${name}: ${want}`, command)
})
