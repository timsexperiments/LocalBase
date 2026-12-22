// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a build's stamps change: its version, and the seams tests use. */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { startLabDebug } from "../../src/cmd/labdebug.ts"
import { REPO } from "../fixture.ts"
import { sandbox } from "./harness.ts"

const box = sandbox()

const RELEASE = {
  LOCALBASE_BUILD_VERSION: "9.8.7",
  LOCALBASE_BUILD_COMMIT: "0123456789abcdef",
  LOCALBASE_BUILD_DATE: "2026-11-02T10:00:00Z"
}

/** Builds local-base as package.json's build does, with these stamps. */
const build = (stamps: Record<string, string>): string => {
  const out = box.path("local-base")
  const defines = Object.entries(stamps).flatMap(([k, v]) => ["--define", `${k}=${JSON.stringify(v)}`])
  const sources = ["src/main.ts", "src/gateway/runs/storeWorker.ts"]
  const flags = ["--compile", "--minify", "--sourcemap", ...defines, "--outfile", out]
  const r = Bun.spawnSync([process.execPath, "build", ...sources, ...flags], { cwd: REPO })
  if (r.exitCode !== 0) throw new Error(`build: ${r.stderr.toString()}`)
  return out
}

const runBin = (bin: string, args: string, env: Record<string, string> = {}) => {
  const p = Bun.spawnSync([bin, ...args.split(" ")], { env: { ...process.env, ...env }, timeout: 60_000 })
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
}

const TEST_KEY = "Built with the test signing key: not for release."
/** Seams that only a development build has, each set to something it would complain of. */
const seams = () => ({
  LOCALBASE_LAB_DEBUG_ADDR: "nowhere",
  LOCALBASE_LAB_HOST_FILE: join(box.dir, "no-such-host.json")
})
const recommend = () => `--root ${box.path()} models recommend`

test("a release build is reproducible, says its version and has no test seams", () => {
  const release = build(RELEASE)
  expect(runBin(release, "--version").out).toBe("9.8.7\n")
  const { data } = JSON.parse(runBin(release, "--json --version").out)
  expect(data).toEqual({
    ...{ version: "9.8.7", commit: "0123456789abcdef", date: "2026-11-02T10:00:00Z" },
    runtime: expect.stringMatching(/^bun1\./)
  })
  const version = runBin(release, "version").out
  expect(version).toContain("9.8.7 (commit 0123456789ab, 2026-11-02T10:00:00Z, bun1.")
  expect(version).not.toContain(TEST_KEY)
  const ran = runBin(release, recommend(), seams())
  expect(ran.code).toBe(0)
  expect(ran.err).not.toContain("lab ")

  // The name is the same in both: on macOS the binary's ad-hoc signature carries it.
  expect(readFileSync(release).equals(readFileSync(build(RELEASE)))).toBe(true)
}, 180_000)

test("a development build honours the test seams, and one with the test signing key says so", () => {
  const bin = build({ LOCALBASE_TEST_KEY: "" })
  expect(runBin(bin, "version").out).toContain(TEST_KEY)
  const ran = runBin(bin, recommend(), seams())
  expect(ran.code).toBe(1)
  expect(ran.err).toContain("lab debug listener: listen tcp: address nowhere: missing port in address")
  expect(ran.err).toContain("lab host:")
  // The debug listener doesn't hold a finished command open.
  expect(runBin(bin, "--version", { LOCALBASE_LAB_DEBUG_ADDR: "127.0.0.1:0" }).code).toBe(0)
}, 180_000)

test("the debug listener serves the process's counts, on loopback only", async () => {
  const said: Array<string> = []
  for (const address of [":0", "0.0.0.0:0"]) expect(startLabDebug(address, (line) => said.push(line))).toBeUndefined()
  expect(said.filter((line) => line.includes("only a loopback address is allowed"))).toHaveLength(2)
  const listener = startLabDebug("127.0.0.1:0")!
  box.cleanup(() => listener.stop())
  const stats = await (await fetch(`http://127.0.0.1:${listener.port}/debug/stats`)).json()
  expect(stats).toMatchObject({ fds: expect.any(Number), threads: expect.any(Number), heapInuse: expect.any(Number) })
})
