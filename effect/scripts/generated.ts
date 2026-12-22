// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the generator scripts share: writing their files, or with --check comparing them. */
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const REPO = resolve(import.meta.dir, "../..")

/** Writes files (path from the repository's top to contents), or with --check exits 1 if one differs. */
export const publish = (script: string, files: Readonly<Record<string, string>>): void => {
  const args = process.argv.slice(2)
  const check = args[0] === "--check"
  if (args.length > (check ? 1 : 0)) {
    console.error(`Usage: bun ${script} [--check]`)
    process.exit(2)
  }
  const stale = Object.entries(files).filter(([path, text]) => readFileSync(join(REPO, path), "utf8") !== text)
  if (check) {
    for (const [path] of stale) console.error(`${path} is out of date. Run: bun ${script}`)
    if (stale.length > 0) process.exit(1)
    return
  }
  for (const [path, text] of stale) {
    writeFileSync(join(REPO, path), text)
    console.log(`Wrote ${path}.`)
  }
}
