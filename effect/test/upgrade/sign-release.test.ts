// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reviewedChecksums } from "../../scripts/sign-checksums.ts"

test("only sign a verified manifest of unique local release files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "localbase sign "))
  try {
    const name = "local-base-windows-x64.zip"
    const file = join(dir, name)
    const manifest = join(dir, "checksums.txt")
    const hash = createHash("sha256").update("package").digest("hex")
    const line = hash + "  " + name + "\n"
    writeFileSync(file, "package")
    writeFileSync(manifest, line)
    expect((await reviewedChecksums(dir)).toString()).toBe(line)
    writeFileSync(file, "edited")
    await expect(reviewedChecksums(dir)).rejects.toThrow("mismatch")
    writeFileSync(file, "package")
    for (const invalid of [
      "",
      line + line,
      hash + "  ../other\n",
      hash + "  checksums.txt.sig\n",
      hash + "  missing.zip\n"
    ]) {
      writeFileSync(manifest, invalid)
      await expect(reviewedChecksums(dir)).rejects.toThrow()
    }
    if (process.platform !== "win32") {
      symlinkSync(file, join(dir, "alias.zip"))
      writeFileSync(manifest, hash + "  alias.zip\n")
      await expect(reviewedChecksums(dir)).rejects.toThrow("regular file")
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
