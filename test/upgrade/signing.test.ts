// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How a release is signed, and how one is swapped in on Windows, where a running program can't be replaced. */
import { afterEach, expect, test } from "bun:test"
import { createHash, generateKeyPairSync } from "node:crypto"
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { reviewedChecksums, signChecksums } from "../../scripts/sign-checksums.ts"
import { UpgradeError, verifySignature } from "../../src/upgrade/upgrade.ts"
import { replaceWindows } from "../../src/windows/replace.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
afterEach(undo.run)

test("only the chosen release key signs, and only while it's trusted", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const pem = Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }))
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url")
  const key = { id: "ephemeral", public: raw.toString("base64") }
  const body = Buffer.from("abc  local-base-windows-x64.zip\n")
  const signature = signChecksums(body, pem, key.id, [key])
  expect(verifySignature(body, signature, [key])).toBe(key.id)
  expect(verifySignature(Buffer.from("modified"), signature, [key])).toBeInstanceOf(UpgradeError)
  expect(() => signChecksums(body, pem, key.id, [{ ...key, revoked: true }])).toThrow()
  expect(() => signChecksums(body, pem, key.id, [])).toThrow()
})

const SUM = createHash("sha256").update("package").digest("hex")
const LINE = `${SUM}  a.zip\n`

test.each([
  ["matches every file", LINE, undefined],
  ["is for a file that was edited", LINE.replace(SUM, "0".repeat(64)), "mismatch"],
  ["names a link", `${SUM}  alias.zip\n`, "regular file"],
  ["is empty", "", ""],
  ["names a file twice", LINE + LINE, ""],
  ["names a file elsewhere", `${SUM}  ../other\n`, ""],
  ["names the signature", `${SUM}  checksums.txt.sig\n`, ""],
  ["names a file that isn't there", `${SUM}  missing.zip\n`, ""]
])("a list of checksums is reviewed before it's signed: one that %s", async (_, list, refusal) => {
  const dir = undo.dir("localbase sign ")
  writeFileSync(join(dir, "a.zip"), "package")
  symlinkSync(join(dir, "a.zip"), join(dir, "alias.zip"))
  writeFileSync(join(dir, "checksums.txt"), list)
  const reviewed = reviewedChecksums(dir).then(String)
  if (refusal === undefined) expect(await reviewed).toBe(list)
  else await expect(reviewed).rejects.toThrow(refusal)
})

test("a swap on Windows puts the old program back when the new one isn't there, and can be undone again and again", () => {
  const binary = join(undo.dir("windows upgrade "), "local-base.exe")
  const [previous, candidate] = [binary + ".previous", binary + ".new.exe"]
  writeFileSync(binary, "old")
  expect(() => replaceWindows(binary, candidate, previous)).toThrow()
  expect([readFileSync(binary, "utf8"), existsSync(previous)]).toEqual(["old", false])
  writeFileSync(candidate, "new")
  replaceWindows(binary, candidate, previous)
  for (const text of ["new", "old", "new"]) {
    expect(readFileSync(binary, "utf8")).toBe(text)
    replaceWindows(binary, previous, previous)
  }
})
