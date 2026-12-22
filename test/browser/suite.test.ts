// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the browser suite relies on to be safe and honest, checked without a browser. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verifiedArchive } from "./chrome.ts"
import { logProblem } from "./gatewayLog.ts"
import { expectedChecks, Ledger } from "./pages/ledger.ts"
import { watchedProcesses } from "./processes.ts"

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "browser-suite-test-"))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("a pinned archive", () => {
  const CONTENT = "the archive"
  const sha256 = createHash("sha256").update(CONTENT).digest("hex")
  const serve = (content: string) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(content) })

  test("is downloaded once, and refused when its cached copy changes", async () => {
    const cache = join(dir, "good")
    await using server = serve(CONTENT)
    const pin = { url: `${server.url}chrome.zip`, sha256 }
    const path = await verifiedArchive(pin, cache)
    expect(readFileSync(path, "utf8")).toBe(CONTENT)
    await server.stop(true)
    expect(await verifiedArchive(pin, cache)).toBe(path)
    writeFileSync(path, "changed")
    await expect(verifiedArchive(pin, cache)).rejects.toThrow("not the pinned")
  })

  test("that does not match is never kept", async () => {
    const cache = join(dir, "bad")
    await using server = serve("something else")
    await expect(verifiedArchive({ url: `${server.url}chrome.zip`, sha256 }, cache)).rejects.toThrow("does not match")
    expect(readdirSync(cache)).toEqual([])
  })
})

describe("the gateway log", () => {
  const key = `lb_${"a".repeat(32)}`

  test.each([
    ["a key by its shape", `ok\ngot ${key}\n`, "an API key is in the gateway log, line 2"],
    ["a key it was told of", "ok\nok\nmy-secret", "an API key is in the gateway log, line 3"],
    ["a crash", "ok\npanic: index out of range", "the gateway crashed: log line 2"],
    ["a crash while answering", `{"eventName":"http.panic"}`, "the gateway crashed: log line 1"],
    ["a key after a crash", `panic\n${key}`, "an API key is in the gateway log, line 2"]
  ])("reports %s, by its line alone", (_, log, problem) => {
    expect(logProblem(log, ["my-secret"])).toBe(problem)
  })

  test("is fine with failures it handled", () => {
    expect(logProblem(`{"eventName":"backend.exit","error":"panic in a backend"}\nlb_short`)).toBeUndefined()
  })
})

test("a check that did not run is missing", () => {
  const ledger = new Ledger()
  const expected = expectedChecks({ pages: [{ name: "chat", path: "/app/chat" }], widths: [390], themes: ["light"] })
  ledger.did("overflow", "chat", 390, "light")
  expect(expected).toContain("overflow: chat at 390 light")
  expect(ledger.missing(expected)).toEqual(expected.filter((check) => check !== "overflow: chat at 390 light"))
})

describe("the run's processes", () => {
  const isRunning = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const until = async (done: () => boolean) => {
    for (const deadline = Date.now() + 10_000; !done(); await Bun.sleep(20)) {
      if (Date.now() > deadline) throw new Error("waited 10 s")
    }
  }

  test("are gone once it stops them, with a backend that has a group of its own", async () => {
    const bin = join(dir, "bin")
    mkdirSync(bin)
    symlinkSync("/bin/sleep", join(bin, "backend"))
    const processes = watchedProcesses(bin)
    const logPath = join(dir, "processes.log")
    const gateway = await processes.start("/bin/sleep", ["300"], { logPath })
    const backend = Bun.spawn([join(bin, "backend"), "300"], { detached: true })
    await processes.stop()
    await until(() => !isRunning(gateway.pid!) && !isRunning(backend.pid))
  }, 20_000)

  test("are gone when the run itself is killed", async () => {
    const pidFile = join(dir, "pid")
    const run = `
      import { watchedProcesses } from ${JSON.stringify(join(import.meta.dir, "processes.ts"))}
      const child = await watchedProcesses("/nonexistent").start("/bin/sleep", ["300"], { logPath: "/dev/null" })
      await Bun.write(${JSON.stringify(pidFile)}, String(child.pid))
      setInterval(() => {}, 1000)`
    const owner = Bun.spawn([process.execPath, "-e", run])
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "")
    const pid = Number(readFileSync(pidFile, "utf8"))
    expect(isRunning(pid)).toBe(true)
    owner.kill("SIGKILL")
    await until(() => !isRunning(pid))
  }, 20_000)
})
