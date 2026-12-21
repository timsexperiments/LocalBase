// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: serve_flags_test.go, serve_report_test.go, run_limits_flags_test.go, noauth_test.go,
// env_overrides_test.go, serve_reach_test.go
import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Ctx } from "../../src/cli/cli.ts"
import { serveReporter } from "../../src/cmd/serve.ts"
import { busyPort, configuredRoot, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const held: Array<() => void> = []
afterEach(() => {
  for (const close of held.splice(0)) close()
})
const port = async () => {
  const p = await busyPort()
  held.push(p.close)
  return p.port
}

class Buffer {
  text = ""
  write(chunk: string): void {
    this.text += chunk
  }
}

describe("serve_flags_test.go", () => {
  test("TestServeRefusesAnUnknownLogLevel", async () => {
    const root = box.path()
    for (const level of ["warning", "err", "INFO "]) {
      const r = await runApp(["--root", root, "serve", "--log-level", level, "--port", "0"])
      expect(r.code).toBe(2)
      expect(r.out).toContain(`log-level: Invalid option: expected one of "debug"|"info"|"warn"|"error"`)
    }
    // What worked before still does: these get past the level to the port.
    for (const level of ["INFO", "warn", "debug", "error"]) {
      const r = await runApp(["--root", root, "serve", "--log-level", level, "--port", "0"])
      expect(r.code).toBe(2)
      expect(r.out).toContain("--port must be")
    }
  })

  test("TestServeChecksEveryFlagBeforeOpeningTheRoot", async () => {
    for (const [args, want] of [
      [["--tts-port", "70000"], "--tts-port must be from 1 to 65535"],
      [["--stt-port", "0"], "--stt-port must be from 1 to 65535"],
      [["--max-connections=-1"], "--max-connections must be from 0 to 10000000"],
      [["--max-connections-per-ip", "x"], "max-connections-per-ip"]
    ] as const) {
      const root = box.path()
      const r = await runApp(["--root", root, "serve", "--no-llm", ...args])
      expect({ args, code: r.code }).toEqual({ args, code: 2 })
      expect(r.out).toContain(want)
      expect(existsSync(root)).toBe(false)
    }
    const root = await configuredRoot(box.path())
    const r = await runApp([
      "--root",
      root,
      "serve",
      "--no-llm",
      "--no-tts",
      "--tts-port",
      "70000",
      "--port",
      await port()
    ])
    expect(r.code).not.toBe(0)
    expect(r.out).not.toContain("--tts-port")
  })
})

describe("run_limits_flags_test.go", () => {
  test("TestRunMemoryFlagsAreInHelpAndChecked", async () => {
    const help = await runApp(["serve", "--help"])
    expect(help.code).toBe(0)
    for (const want of ["--run-memory-limit-mib", "--runs-memory-limit-mib"]) {
      expect(help.out).toContain(want)
      const r = await runApp(["--root", box.path(), "serve", want, "0"])
      expect(r.code).not.toBe(0)
      expect(r.out).toContain(`${want} must be from 1`)
    }
  })
})

describe("serve_report_test.go", () => {
  test("TestServeReportsWhatItDid", () => {
    const out = new Buffer()
    const err = new Buffer()
    let rep = serveReporter(new Ctx({ root: "", json: true, nonInteractive: false }, out, err))
    rep.started("http://127.0.0.1:2273", { llm: true, stt: false }, "http://127.0.0.1:2273/x#t")
    rep.started("http://127.0.0.1:2273", { llm: true }, "")
    rep.stopped()
    expect(out.text).toBe(
      `{"baseUrl":"http://127.0.0.1:2273","enabled":{"llm":true,"stt":false},"event":"started","loginLink":"http://127.0.0.1:2273/x#t"}
{"baseUrl":"http://127.0.0.1:2273","enabled":{"llm":true},"event":"started"}
{"event":"stopped","exitCode":0}
`
    )
    expect(err.text).toBe("")

    const text = new Buffer()
    rep = serveReporter(new Ctx({ root: "", json: false, nonInteractive: false }, text, err))
    rep.started("http://127.0.0.1:2273", { llm: true }, "http://127.0.0.1:2273/x#t")
    rep.stopped()
    expect(
      text.text.startsWith(
        "LocalBase gateway listening on http://127.0.0.1:2273\n\nSign in from a browser on this computer."
      )
    ).toBe(true)
    expect(text.text).toContain("\n  http://127.0.0.1:2273/x#t\n")
    expect(text.text).not.toContain("stopped")
    expect(err.text).toBe("")
  })
})

describe("noauth_test.go", () => {
  const refused = (r: { code: number; out: string }, host: string) => {
    expect({ host, code: r.code }).toEqual({ host, code: 2 })
    expect(r.out).toContain("Refusing --no-auth")
    expect(r.out).toContain(host)
    expect(r.out).toContain("--host 127.0.0.1")
  }

  test("TestServeRefusesNoAuthBeyondLoopback", async () => {
    const root = await configuredRoot(box.path())
    const p = await port()
    for (const host of ["0.0.0.0", "::", "192.168.1.9"]) {
      refused(await runApp(["--root", root, "serve", "--no-auth", "--no-llm", "--host", host, "--port", p]), host)
    }
    // The saved gateway host, which only a TOML `config apply` can set.
    const doc = (await runApp(["--root", root, "config", "show"])).out
    const loopback = '[gateway]\nhost = "127.0.0.1"\n'
    expect(doc).toContain(loopback)
    const start = Math.max(doc.indexOf("# Secrets"), 0)
    let body = doc.slice(start).replace(loopback, '[gateway]\nhost = "0.0.0.0"\n')
    const license = body.indexOf("License:")
    if (license > 0) body = body.slice(0, license)
    const file = join(box.path("conf"), "config.toml")
    await Bun.write(file, body)
    const applied = await runApp(["--root", root, "config", "apply", "--file", file, "--restart", "never"])
    expect(applied.out).toBeDefined()
    expect(applied.code).toBe(0)
    refused(await runApp(["--root", root, "serve", "--no-auth", "--no-llm", "--port", p]), "0.0.0.0")
    // An empty --host means the saved host, so it is refused here too.
    refused(await runApp(["--root", root, "serve", "--no-auth", "--no-llm", "--host", "", "--port", p]), "0.0.0.0")
    // The flag can still bring it back to loopback: past the check, to the bind.
    const r = await runApp(["--root", root, "serve", "--no-auth", "--no-llm", "--host", "127.0.0.1", "--port", p])
    expect(r.code).not.toBe(0)
    expect(r.out).not.toContain("Refusing --no-auth")
  })

  test("TestServeAllowsNoAuthOnLoopback", async () => {
    const root = await configuredRoot(box.path())
    const p = await port()
    for (const args of [[], ["--host", ""], ["--host", "127.0.0.1"], ["--llm-host", "0.0.0.0"]]) {
      const r = await runApp(["--root", root, "serve", "--no-auth", "--no-llm", "--port", p, ...args])
      expect(r.out).not.toContain("Refusing --no-auth")
      expect(r.code).not.toBe(0)
    }
    process.env["LOCALBASE_HOST"] = "0.0.0.0"
    process.env["LOCALBASE_STT_HOST"] = "0.0.0.0"
    try {
      const r = await runApp(["--root", root, "serve", "--no-auth", "--no-llm", "--port", p])
      expect(r.out).not.toContain("Refusing --no-auth")
      expect(r.code).not.toBe(0)
    } finally {
      delete process.env["LOCALBASE_HOST"]
      delete process.env["LOCALBASE_STT_HOST"]
    }
  })

  test("TestServeRefusesNoAuthOnEmptySavedHost", async () => {
    const root = await configuredRoot(box.path())
    const db = new Database(join(root, "local-base.db"))
    db.run("UPDATE config SET gateway_host = ''")
    db.close()
    const r = await runApp(["--root", root, "serve", "--no-auth", "--no-llm", "--port", await port()])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain("Refusing --no-auth")
  })

  test("TestServeWithAuthIgnoresTheLoopbackRule", async () => {
    const root = await configuredRoot(box.path())
    const r = await runApp([
      "--root",
      root,
      "serve",
      "--host",
      "not-a-real-host.invalid",
      "--no-llm",
      "--port",
      await port()
    ])
    expect(r.code).not.toBe(0)
    expect(r.out).not.toContain("Refusing --no-auth")
  })
})

describe("env_overrides_test.go", () => {
  test("TestABadEnvironmentOverrideIsBadInput", async () => {
    const root = await configuredRoot(box.path())
    const want: Record<string, [string, string]> = {
      LOCALBASE_PORT: ["0", "LOCALBASE_PORT: must be an integer from 1 to 65535"],
      LOCALBASE_STT_PORT: ["x", "LOCALBASE_STT_PORT: must be an integer from 1 to 65535"],
      LOCALBASE_CTX_SIZE: ["100", "LOCALBASE_CTX_SIZE: must be an integer from 2048 to 2147483647"]
    }
    for (const [name, [value, message]] of Object.entries(want)) {
      process.env[name] = value
      try {
        // serve refuses it the same way, after opening the root and before it binds.
        for (const args of [["doctor"], ["serve", "--no-llm", "--port", await port()]]) {
          const r = await runApp(["--root", root, ...args])
          expect({ name, args: args[0], code: r.code }).toEqual({ name, args: args[0], code: 2 })
          expect(r.out).toContain(message)
        }
      } finally {
        delete process.env[name]
      }
    }
  })
})

describe("serve_reach_test.go", () => {
  // Go walks the functions of cmd/localbase that serve reaches and fails on any use of the backup
  // package there. Here: the command modules serve.ts reaches, and their imports of src/backup/.
  test("TestServeNeverReachesInternalBackup", () => {
    const cmd = resolve(import.meta.dir, "../../src/cmd")
    const backup = resolve(cmd, "../backup") + "/"
    const seen = new Set<string>()
    const uses: Array<string> = []
    const walk = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const text = readFileSync(file, "utf8")
      for (const m of text.matchAll(/^(?:import|export)[^"']*?from\s+["'](\.[^"']+)["']/gm)) {
        const target = resolve(dirname(file), m[1] ?? "")
        if (target.startsWith(backup)) uses.push(`${file} imports ${target}`)
        else if (target.startsWith(cmd + "/")) walk(target)
      }
    }
    walk(join(cmd, "serve.ts"))
    expect(uses).toEqual([])
    // the walk follows something
    expect(seen.size).toBeGreaterThan(3)
  })
})
