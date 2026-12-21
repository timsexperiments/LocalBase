// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { signChecksums } from "../../scripts/sign-checksums.ts"
import { verifySignature } from "../../src/upgrade/upgrade.ts"
import { replaceWindows } from "../../src/windows/replace.ts"

test("sign only for the selected trusted Ed25519 release key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const pem = Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }))
  const key = {
    id: "ephemeral",
    public: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64")
  }
  const body = Buffer.from("abc  local-base-windows-x64.zip\n")
  const sig = signChecksums(body, pem, key.id, [key])
  expect(verifySignature(body, sig, [key])).toBe(key.id)
  expect(verifySignature(Buffer.from("modified"), sig, [key])).toBeInstanceOf(Error)
  expect(() => signChecksums(body, pem, key.id, [{ ...key, revoked: true }])).toThrow()
})
test("Windows replacement restores a missing candidate and allows repeated rollback", () => {
  const dir = mkdtempSync(join(tmpdir(), "windows upgrade "))
  try {
    const binary = join(dir, "local-base.exe"),
      previous = binary + ".previous",
      candidate = binary + ".new.exe"
    writeFileSync(binary, "old")
    expect(() => replaceWindows(binary, candidate, previous)).toThrow()
    expect(readFileSync(binary, "utf8")).toBe("old")
    writeFileSync(candidate, "new")
    replaceWindows(binary, candidate, previous)
    for (const text of ["new", "old", "new"]) {
      expect(readFileSync(binary, "utf8")).toBe(text)
      replaceWindows(binary, previous, previous)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
