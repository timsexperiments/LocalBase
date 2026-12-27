// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Two local releases, the source's version and the next one, signed by a throwaway key both of them trust. */
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import { Version } from "../../../src/version/version.ts"

export const ARCHES = ["arm64", "x64"] as const
export type Arch = (typeof ARCHES)[number]

const BUN_TARGET = { arm64: "bun-linux-arm64", x64: "bun-linux-x64-baseline" } satisfies Record<Arch, string>
const KEY_ID = "localbase-linux-check"
const repo = resolve(import.meta.dir, "../../..")

export const current = Version
export const next = Version.replace(/\d+$/, (patch) => String(Number(patch) + 1))

const run = (cmd: ReadonlyArray<string>) => {
  const { exitCode, stderr } = Bun.spawnSync([...cmd], { cwd: repo })
  if (exitCode !== 0) throw new Error(`${cmd.join(" ")}\n${stderr.toString()}`)
}

/** Lays releases out as a server gives them: `v<version>/<asset>`, and `latest.json` in GitHub's form. */
export const buildReleases = (dir: string, arches: ReadonlyArray<Arch>) => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const testKey = `${KEY_ID}:${publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64")}`
  for (const version of [current, next]) {
    const release = join(dir, `v${version}`)
    const stage = join(dir, "stage")
    fs.mkdirSync(release, { recursive: true })
    fs.mkdirSync(stage, { recursive: true })
    fs.copyFileSync(join(repo, "LICENSE"), join(stage, "LICENSE"))
    fs.copyFileSync(join(repo, "README.md"), join(stage, "README.md"))
    fs.copyFileSync(join(repo, "THIRD_PARTY_NOTICES.md"), join(stage, "THIRD_PARTY_NOTICES.txt"))
    const defines = {
      LOCALBASE_BUILD_VERSION: version,
      LOCALBASE_BUILD_COMMIT: "0".repeat(40),
      LOCALBASE_BUILD_DATE: "2026-01-01T00:00:00Z",
      LOCALBASE_TEST_KEY: testKey
    }
    const sums = arches.map((arch) => {
      const binary = `local-base-linux-${arch}`
      const archive = join(release, `${binary}.tar.gz`)
      run([
        ...[process.execPath, "build", "src/main.ts", "src/gateway/runs/storeWorker.ts", "--compile", "--minify"],
        ...["--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", `--target=${BUN_TARGET[arch]}`],
        ...Object.entries(defines).flatMap(([name, value]) => ["--define", `${name}=${JSON.stringify(value)}`]),
        ...["--outfile", join(stage, binary)]
      ])
      run([
        ...["tar", ...(process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : [])],
        ...["-czf", archive, "-C", stage, binary, "LICENSE", "README.md", "THIRD_PARTY_NOTICES.txt"]
      ])
      return `${createHash("sha256").update(fs.readFileSync(archive)).digest("hex")}  ${binary}.tar.gz\n`
    })
    const checksums = Buffer.from(sums.join(""))
    fs.writeFileSync(join(release, "checksums.txt"), checksums)
    fs.writeFileSync(
      join(release, "checksums.txt.sig"),
      `${KEY_ID} ${sign(null, checksums, privateKey).toString("base64")}\n`
    )
    fs.rmSync(stage, { recursive: true })
  }
  const installer = fs.readFileSync(join(repo, "scripts/install.sh"), "utf8")
  fs.writeFileSync(
    join(dir, "install.sh"),
    installer.replace(/^release_keys='[^']*'$/m, `release_keys='${testKey.replace(":", " ")}'`)
  )
  fs.writeFileSync(join(dir, "latest.json"), JSON.stringify({ tag_name: `v${next}`, html_url: "https://example.com" }))
}
