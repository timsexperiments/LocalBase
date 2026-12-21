// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Version } from "../src/version/version.ts"

const run = (cmd: string[]) => {
  const result = Bun.spawnSync(cmd, { stderr: "inherit" })
  if (result.exitCode !== 0) throw new Error(`${cmd[0]} exited with ${result.exitCode}`)
  return result.stdout.toString().trim()
}

const matrix = process.argv.includes("--matrix")
const candidate = matrix || process.argv.includes("--candidate")
const dir = candidate ? "dist/candidate" : "dist"
const name = process.platform === "win32" ? "local-base.exe" : "local-base"
const binary = join(dir, name)
const flags = [
  process.execPath,
  "build",
  "src/main.ts",
  "src/gateway/runs/storeWorker.ts",
  "--compile",
  "--minify",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig"
]
let commit = ""
if (candidate) {
  if (run(["git", "status", "--porcelain"])) throw new Error("Candidate builds require a clean checkout")
  commit = run(["git", "rev-parse", "HEAD"])
  const date = run(["git", "show", "-s", "--format=%cI", "HEAD"])
  const sourceVersion = run(["bash", "../scripts/build.sh", "--version"])
  if (sourceVersion !== Version) throw new Error("Go and Effect versions differ")
  for (const [key, value] of Object.entries({ VERSION: Version, COMMIT: commit, DATE: date })) {
    flags.push("--define", `LOCALBASE_BUILD_${key}=${JSON.stringify(value)}`)
  }
} else {
  flags.push("--sourcemap")
}
if (matrix) {
  const { packageBuilds } = await import("./package.ts")
  await packageBuilds(flags, commit, run)
} else {
  mkdirSync(dir, { recursive: true })
  run([...flags, "--outfile", binary])
  const identity = run([binary, "--json", "--version"])
  console.log(identity)
  if (candidate) {
    const { data } = JSON.parse(identity)
    if (data.commit !== commit || data.version !== Version || data.modified || data.date === "unknown") {
      throw new Error("Compiled binary failed its version check")
    }
    const hash = createHash("sha256")
    for await (const chunk of Bun.file(binary).stream()) hash.update(chunk)
    writeFileSync(join(dir, "SHA256SUMS"), `${hash.digest("hex")}  ${name}\n`)
  }
}
