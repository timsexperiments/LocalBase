// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, createPrivateKey, sign } from "node:crypto"
import { createReadStream, lstatSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { RELEASE_KEYS, verifySignature, type Key } from "../src/upgrade/upgrade.ts"

// Release authentication for the built-in updater. This does not sign the Windows PE file.
export function signChecksums(body: Buffer, pem: Buffer, id: string, keys: readonly Key[]) {
  if (!keys.some((k) => k.id === id && !k.revoked)) throw Error("Key is not trusted by this release")
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 release key")
  const signature = Buffer.from(id + " " + sign(null, body, key).toString("base64") + "\n")
  if (verifySignature(body, signature, keys) !== id) throw Error("Key is not trusted by this release")
  return signature
}

// Check exactly the bytes we will sign. Only flat release filenames are valid.
export async function reviewedChecksums(dir: string) {
  const path = join(dir, "checksums.txt")
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > 65536) throw Error("Invalid checksum manifest")
  const body = readFileSync(path)
  const seen = new Set<string>()
  for (const line of body.toString("utf8").replace(/\n$/, "").split("\n")) {
    const match = /^([a-f0-9]{64})  ([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/.exec(line)
    if (!match) throw Error("Malformed release checksum")
    const name = match[2]!
    if (seen.has(name) || name === "checksums.txt" || name === "checksums.txt.sig")
      throw Error("Invalid or duplicate release filename")
    seen.add(name)
    const file = join(dir, name)
    if (!lstatSync(file).isFile()) throw Error("Expected a regular file for " + name)
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    if (hash.digest("hex") !== match[1]) throw Error("Checksum mismatch for " + name)
  }
  return body
}

if (import.meta.main) {
  const [dir, id, option, ...extra] = process.argv.slice(2)
  const file = process.env.LOCALBASE_RELEASE_PRIVATE_KEY_FILE
  if (!dir || !id || extra.length || (option ? option !== "--keychain" : !file))
    throw Error(
      "Pass the package directory and trusted key ID with --keychain or set LOCALBASE_RELEASE_PRIVATE_KEY_FILE"
    )
  if (!RELEASE_KEYS.some((k) => k.id === id && !k.revoked)) throw Error("Unknown or revoked release key")
  const body = await reviewedChecksums(dir)
  const pem =
    option === "--keychain"
      ? Buffer.from((await Bun.secrets.get({ service: "com.timsexperiments.localbase.releases", name: id })) ?? "")
      : readFileSync(file!)
  try {
    if (!pem.length) throw Error("Signing key unavailable")
    const signature = signChecksums(body, pem, id, RELEASE_KEYS)
    writeFileSync(join(dir, "checksums.txt.sig"), signature, { flag: "wx" })
    console.log("Verified the release files and signed checksums.txt with " + id)
  } finally {
    pem.fill(0)
  }
}
