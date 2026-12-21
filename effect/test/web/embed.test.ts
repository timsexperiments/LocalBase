// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `bun build --compile` embeds the static files and templates: a binary run elsewhere serves the same bytes. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("a compiled binary embeds every static file and template", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "lb-embed-"))
  try {
    const out = join(dir, "embedcheck")
    const build = Bun.spawnSync(["bun", "build", "--compile", join(import.meta.dir, "embedcheck.ts"), "--outfile", out])
    expect(build.exitCode).toBe(0)
    const compiled = Bun.spawnSync([out], { cwd: dir })
    const here = Bun.spawnSync(["bun", join(import.meta.dir, "embedcheck.ts")])
    const got = JSON.parse(compiled.stdout.toString()) as { files: number; templates: number }
    expect(got.files).toBeGreaterThan(40)
    expect(got.templates).toBe(21)
    expect(compiled.stdout.toString()).toBe(here.stdout.toString())
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
