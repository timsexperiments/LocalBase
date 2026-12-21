// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/labseam_test.go. Go keeps the reliability lab's seam out of a release binary with the
// localbase_lab build tag. The Effect build switches it off at run time in a release build (a stamped
// commit, src/version/version.ts releaseBuild), so these test that instead: every read of a lab setting
// asks releaseBuild, and a release build ignores the settings a development build honours.
import { describe, expect, test } from "bun:test"
import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { sandbox } from "./harness.ts"

const box = sandbox()

const EFFECT = resolve(import.meta.dir, "../..")
const SRC = join(EFFECT, "src")

const sources = (dir: string): Array<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []
  )

const NAME = /"LOCALBASE_LAB_[A-Z_]+"/g
const DEFINITION = /^export const ([A-Z_]+_ENV) = "LOCALBASE_LAB_[A-Z_]+"$/

/**
 * What is wrong with one file's use of the seam: a lab setting's name written anywhere but its one
 * constant, or a read of one (by that constant or by name) on a line that doesn't ask releaseBuild().
 */
const seamProblems = (src: string, constants: ReadonlyArray<string>): Array<string> => {
  const problems: Array<string> = []
  src.split("\n").forEach((raw, i) => {
    const line = raw.trim()
    if (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")) return
    if ((line.match(NAME) ?? []).length > 0 && !DEFINITION.test(line)) {
      problems.push(`line ${i + 1} names a lab setting outside its constant`)
    }
    const reads =
      /process\.env\.LOCALBASE_LAB_/.test(line) ||
      constants.some((c) => new RegExp(`process\\.env\\[${c}\\]`).test(line))
    if (reads && !line.includes("releaseBuild()")) problems.push(`line ${i + 1} reads a lab setting in a release build`)
  })
  return problems
}

describe("labseam_test.go", () => {
  // Go's TestLabSeamFilesAreTagged: every file naming the seam is built only with the tag. Here every
  // read of a lab setting is switched off in a release build on the line that reads it.
  test("TestLabSeamReadsAreSwitchedOffInARelease", () => {
    const files = sources(SRC).map((f) => ({ name: relative(EFFECT, f), src: readFileSync(f, "utf8") }))
    const constants = files.flatMap((f) =>
      f.src.split("\n").flatMap((l) => {
        const m = DEFINITION.exec(l.trim())
        return m?.[1] === undefined ? [] : [m[1]]
      })
    )
    // The seam's three settings, or this test says nothing: update it if they were renamed.
    expect(constants.toSorted()).toEqual(["LAB_DEBUG_ENV", "LAB_HOST_ENV", "LAB_STOP_STUCK_ENV"])
    const readers = files.filter((f) => constants.some((c) => f.src.includes(`process.env[${c}]`))).map((f) => f.name)
    expect(readers.toSorted()).toEqual([
      "src/cmd/env.ts",
      "src/gatewayrun/run.ts",
      "src/main.ts",
      "src/runtime/LlmManager.ts"
    ])
    for (const f of files) {
      for (const p of seamProblems(f.src, constants)) expect(`${f.name}: ${p}`).toBe("")
    }

    // The search finds each way of getting it wrong.
    expect(seamProblems(`const a = process.env[LAB_HOST_ENV]`, constants)).toEqual([
      "line 1 reads a lab setting in a release build"
    ])
    expect(seamProblems(`const a = process.env.LOCALBASE_LAB_DEBUG_ADDR`, constants)).toEqual([
      "line 1 reads a lab setting in a release build"
    ])
    expect(seamProblems(`const a = env("LOCALBASE_LAB_NEW")`, constants)).toEqual([
      "line 1 names a lab setting outside its constant"
    ])
    expect(seamProblems(`const a = releaseBuild() ? undefined : process.env[LAB_HOST_ENV]`, constants)).toEqual([])
  })

  // Go's TestDefaultBuildHasNoLabSeam: the release shape of the binary has no fake memory host and no
  // debug listener. A development build honours both settings; a release build, stamped as
  // scripts/build.sh stamps one, ignores them.
  test("TestReleaseBuildHasNoLabSeam", () => {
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
          ...defines.flatMap((d) => ["--define", d]),
          "--outfile",
          out
        ],
        { cwd: EFFECT }
      )
      if (r.exitCode !== 0) throw new Error(`build: ${r.stderr.toString()}`)
      return out
    }
    const run = (bin: string) => {
      const root = box.path()
      const p = Bun.spawnSync([bin, "--root", root, "models", "recommend"], {
        env: {
          ...process.env,
          LOCALBASE_ROOT: root,
          LOCALBASE_LAB_DEBUG_ADDR: "nowhere",
          LOCALBASE_LAB_HOST_FILE: join(box.dir, "no-such-host.json")
        },
        timeout: 60_000
      })
      return { code: p.exitCode, err: p.stderr.toString() }
    }
    const dir = box.path("builds")
    const dev = run(build(join(dir, "dev"), []))
    expect(dev.err).toContain("lab debug listener: listen tcp: address nowhere: missing port in address")
    expect(dev.err).toContain("lab host:")
    expect(dev.code).toBe(1)

    const release = run(
      build(join(dir, "release"), [
        `LOCALBASE_BUILD_VERSION="9.8.7"`,
        `LOCALBASE_BUILD_COMMIT="0123456789abcdef"`,
        `LOCALBASE_BUILD_DATE="2026-11-02T10:00:00Z"`
      ])
    )
    expect(release.err).not.toContain("lab debug listener")
    expect(release.err).not.toContain("lab host")
    expect(release.code).toBe(0)
  }, 180_000)
})
