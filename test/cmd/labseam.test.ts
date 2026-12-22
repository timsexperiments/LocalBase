// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { sandbox } from "./harness.ts"

const box = sandbox()

const REPO = resolve(import.meta.dir, "../..")

describe("labseam", () => {
  // A development build honours the fake memory host and the debug listener; a release build, stamped with
  // a version and commit, ignores both.
  test("release build has no lab seam", () => {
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
        { cwd: REPO }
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
