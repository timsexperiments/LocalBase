// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The install script: whose signature it accepts, what it says when it can't check one, and where it downloads from. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { assetArchive, assetBinary, RELEASE_KEYS } from "../../src/upgrade/upgrade.ts"
import { serveLocal } from "../effects.ts"
import { REPO } from "../fixture.ts"
import { tempDir } from "../tempDirs.ts"
import { newKey, release } from "../upgrade/helpers.ts"

const SCRIPT = fs.readFileSync(join(REPO, "scripts/install.sh"), "utf8")
const KEYS = /^release_keys='([^']*)'$/m
const releaseKey = newKey("test-release")
const strangersKey = newKey("test-release")

const goarch = process.arch === "x64" ? "amd64" : "arm64"
const binaryName = assetBinary(process.platform, goarch)
const archiveName = assetArchive(process.platform, goarch)

const packed = () => {
  const dir = tempDir()
  fs.writeFileSync(join(dir, binaryName), "#!/bin/sh\necho 9.9.9\n")
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.txt"]) fs.writeFileSync(join(dir, name), name)
  const pack = archiveName.endsWith(".zip")
    ? ["zip", "-qr", archiveName, "."]
    : ["tar", "-czf", archiveName, "--", ...fs.readdirSync(dir)]
  expect(Bun.spawnSync(pack, { cwd: dir }).exitCode).toBe(0)
  return new Uint8Array(fs.readFileSync(join(dir, archiveName)))
}

const verifies = (openssl: string) => Bun.spawnSync([openssl, "pkeyutl", "-help"]).stderr.toString().includes("-rawin")
const capable = (process.env["PATH"] ?? "")
  .split(":")
  .map((dir) => join(dir, "openssl"))
  .find((path) => fs.existsSync(path) && verifies(path))

/** Runs the script, trusting the test's key, with an openssl that can verify Ed25519 or one that can't. */
const install = async (
  url: string,
  { canVerify = false, env = {} }: { canVerify?: boolean; env?: Record<string, string> } = {}
) => {
  const [home, tools] = [tempDir(), tempDir()]
  const script = join(tools, "install.sh")
  fs.writeFileSync(script, SCRIPT.replace(KEYS, `release_keys='${releaseKey.id} ${releaseKey.listed.public}'`))
  if (canVerify) fs.symlinkSync(capable!, join(tools, "openssl"))
  else fs.writeFileSync(join(tools, "openssl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  const PATH = `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`
  const child = Bun.spawn(["sh", script], {
    env: { HOME: home, TMPDIR: tempDir(), PATH, LOCALBASE_RELEASE_URL: url, ...env },
    stdout: "pipe",
    stderr: "pipe"
  })
  const [out, err, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ])
  return { installed: fs.existsSync(join(home, ".local/bin/local-base")), exitCode, says: out + err }
}

const serveRelease = (parts: Parameters<typeof release>[2] = {}) => {
  const files = release(releaseKey, "9.9.9", {
    platform: { goos: process.platform, goarch },
    archive: packed(),
    ...parts
  })
  return serveLocal((request) => {
    const body = files.get(new URL(request.url).pathname.slice(1))
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body)
  }).url
}

test("the script trusts exactly the keys upgrades trust", () => {
  const embedded = KEYS.exec(SCRIPT)?.[1]?.split("\n")
  expect(embedded).toEqual(RELEASE_KEYS.filter((key) => key.revoked !== true).map((key) => `${key.id} ${key.public}`))
})

test.skipIf(capable === undefined).each([
  ["signed by the release key", {}, "", true, "Verified the release signature by test-release"],
  [
    "signed by another key of that name",
    { signature: strangersKey.sign },
    "",
    false,
    "not signed by a LocalBase release key"
  ],
  [
    "with another list's signature",
    { signature: () => releaseKey.sign(new Uint8Array(1)) },
    "",
    false,
    "not signed by"
  ],
  ["with no signature", { signature: undefined }, "", false, "could not download checksums.txt.sig"],
  ["with no signature, when told to skip it", { signature: undefined }, "skip", true, "signature was NOT verified"],
  ["with its archive swapped", { swappedFor: new Uint8Array(9) }, "", false, "checksum mismatch"]
])("with a capable openssl, a release %s is judged by it", async (_, parts, policy, installed, says) => {
  const result = await install(serveRelease(parts), { canVerify: true, env: { LOCALBASE_SIGNATURE: policy } })
  expect(result).toMatchObject({ installed, says: expect.stringContaining(says) })
  expect(result.exitCode === 0).toBe(installed)
})

test.each([
  ["9.9.9", true],
  ["v9.9.9", true],
  ["9.9.10", false]
])("a signed 9.9.9 is installed for LOCALBASE_VERSION=%p: %p", async (version, installed) => {
  const result = await install(serveRelease(), { env: { LOCALBASE_VERSION: version } })
  expect(result).toMatchObject({ installed, says: expect.stringContaining(installed ? "Installed" : "was sent 9.9.9") })
})

test.each([
  ["", true, "signature was NOT verified"],
  ["require", false, "cannot verify the release signature"],
  ["sometimes", false, "LOCALBASE_SIGNATURE must be"]
])("without one, LOCALBASE_SIGNATURE=%p installs: %p", async (policy, installed, says) => {
  const result = await install(serveRelease(), { env: { LOCALBASE_SIGNATURE: policy } })
  expect(result.installed).toBe(installed)
  expect(result.says).toContain(says)
  expect(result.says).not.toContain("Verified the release signature")
})

test("the script downloads over HTTPS, and never follows a redirect out of it", async () => {
  const elsewhere = serveRelease()
  const redirecting = serveLocal((request) => Response.redirect(elsewhere + new URL(request.url).pathname, 302)).url
  expect(await install(redirecting)).toMatchObject({
    installed: false,
    says: expect.stringContaining("could not download")
  })
  expect(await install("http://example.com/releases")).toMatchObject({
    installed: false,
    says: expect.stringContaining("must be an https://")
  })
})
