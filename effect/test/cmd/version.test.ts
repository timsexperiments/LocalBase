// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/version_test.go. Go builds the command with -ldflags -X; this builds it as
// `bun run build` does, stamped with --define (src/version/version.ts, src/upgrade/testkey.ts).
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { sandbox } from "./harness.ts"

const box = sandbox()

const EFFECT = resolve(import.meta.dir, "../..")

/** The release stamps (scripts/build.sh's -X flags), as defines. */
const STAMPED = [
  `LOCALBASE_BUILD_VERSION="9.8.7"`,
  `LOCALBASE_BUILD_COMMIT="0123456789abcdef"`,
  `LOCALBASE_BUILD_DATE="2026-11-02T10:00:00Z"`
]

/** Builds local-base into dir, as package.json's build does, with these defines. */
const build = (dir: string, defines: ReadonlyArray<string>): string => {
  mkdirSync(dir, { recursive: true })
  const out = join(dir, "local-base")
  const r = Bun.spawnSync(
    [
      "bun",
      "build",
      "src/main.ts",
      "src/gateway/runs/storeWorker.ts",
      "--compile",
      "--minify",
      "--sourcemap",
      ...defines.flatMap((d) => ["--define", d]),
      "--outfile",
      out
    ],
    { cwd: EFFECT }
  )
  if (r.exitCode !== 0) throw new Error(`build: ${r.stderr.toString()}`)
  return out
}

const runBin = (bin: string, ...args: Array<string>): string => {
  const p = Bun.spawnSync([bin, ...args], { env: { ...process.env } })
  if (p.exitCode !== 0) throw new Error(`${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

describe("version_test.go", () => {
  // The stamps a release uses reach every place a build says what it is, and bare --version stays the
  // number alone for scripts.
  test("TestVersionStamping", () => {
    const bin = build(box.path(), STAMPED)
    expect(runBin(bin, "--version")).toBe("9.8.7")
    expect(runBin(bin, "version")).toContain("9.8.7 (commit 0123456789ab, 2026-11-02T10:00:00Z, bun1.")
    const env = JSON.parse(runBin(bin, "--json", "--version").split("\n")[0] ?? "")
    expect(env.data.version).toBe("9.8.7")
    expect(env.data.commit).toBe("0123456789abcdef")
    expect(env.data.date).toBe("2026-11-02T10:00:00Z")
    expect(env.data.goVersion).toStartWith("bun1.")
    expect(Object.keys(env.data)).toEqual(["version", "commit", "date", "goVersion"])
  }, 120_000)

  // The same source and flags give the same bytes. The output's name is the same in both: on macOS the
  // binary's ad-hoc signature carries its file name.
  test("TestBuildIsReproducible", () => {
    const dir = box.path()
    const a = readFileSync(build(join(dir, "a"), STAMPED))
    const b = readFileSync(build(join(dir, "b"), STAMPED))
    expect(a.length).toBeGreaterThan(0)
    expect(a.equals(b)).toBe(true)
  }, 120_000)

  // A build with the test signing key says so in `local-base version`; a build without it, as every
  // release is, never does (DESIGN §33.5). A Bun build stands in for the tag with LOCALBASE_TEST_KEY.
  test("TestOnlyATestKeyBuildSaysSoInVersion", () => {
    const line = "Built with the test signing key: not for release."
    const dir = box.path()
    for (const [name, defines, want] of [
      ["release", [], false],
      ["tagged", [`LOCALBASE_TEST_KEY=""`], true]
    ] as const) {
      const out = runBin(build(join(dir, name), defines), "version")
      expect({ name, says: out.includes(line) }).toEqual({ name, says: want })
    }
  }, 120_000)
})
