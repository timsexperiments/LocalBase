// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** One hash per download: the record of a published file's identity, and when it is not trusted. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { type Hash, sha256File, verifyWith } from "../../src/install/install.ts"
import { failureOf, run } from "../effects.ts"
import { artifactOf, BODY, newInstall } from "./helpers.ts"

/** An installed model, and verifying its file: how it was verified and how many times it was hashed. */
const installed = async (beforeRecord?: (path: string, dir: string) => void, partial?: typeof BODY) => {
  const f = newInstall()
  let hashes = 0
  const hash: Hash = (path) => Effect.suspend(() => (hashes++, sha256File(path)))
  const path = f.path("m.bin")
  if (partial !== undefined) f.write("m.bin.partial", partial)
  expect(
    await f.install({ hash, ...(beforeRecord && { beforeRecord: () => beforeRecord(path, f.dir) }) })
  ).toBeUndefined()
  const verify = verifyWith(path, artifactOf("m.bin", BODY), f.dir, hash)
  const verified = async () => {
    hashes = 0
    return [await run(verify), hashes]
  }
  return { ...f, file: path, verify, verified, installHashes: hashes }
}

const TRUSTED = ["cached-identity", 0]
const HASHED = ["sha256", 1]

test.each([
  ["a download", undefined],
  ["a complete partial", BODY]
])("%s is hashed once, and not again to verify it", async (_, partial) => {
  const f = await installed(undefined, partial)
  expect(f.installHashes).toBe(1)
  expect(await f.verified()).toEqual(TRUSTED)
})

/** Changes one byte in place. */
const alter = (path: string) => {
  const file = fs.openSync(path, "r+")
  fs.writeSync(file, new Uint8Array([BODY[0]! ^ 1]), 0, 1, 0)
  fs.closeSync(file)
}

test("a rewrite that keeps size, inode and modification time is still caught", async () => {
  const f = await installed()
  const wholeSecond = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
  fs.utimesSync(f.file, wholeSecond, wholeSecond)
  expect(await f.verified()).toEqual(HASHED)
  const before = fs.statSync(f.file, { bigint: true })
  await Bun.sleep(20) // past the clock's grain
  alter(f.file)
  fs.utimesSync(f.file, wholeSecond, wholeSecond)
  const after = fs.statSync(f.file, { bigint: true })
  expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs])
  expect(await failureOf(f.verify)).toBeDefined()
})

test.each<[string, (path: string, dir: string) => void]>([
  ["the file is touched", (path) => fs.utimesSync(path, 4e9, 4e9)],
  [
    "the record cannot be written",
    (_, dir) => {
      fs.chmodSync(dir, 0o500)
    }
  ]
])("when %s before it is recorded, the install stands and costs one more hash", async (_, change) => {
  const f = await installed(change)
  fs.chmodSync(f.dir, 0o700)
  expect(await f.verified()).toEqual(HASHED)
})

test("a file replaced before it is recorded is never trusted", async () => {
  const f = await installed((path) => {
    fs.renameSync(path, `${path}.moved`)
    fs.writeFileSync(path, BODY, { mode: 0o600 })
    alter(path)
  })
  expect(await failureOf(f.verify)).toBeDefined()
})

test("the record is private and names the file's identity, and a malformed one is ignored", async () => {
  const f = await installed()
  const record = f.path(".checksums.json")
  const text = fs.readFileSync(record, "utf8")
  const { dev, ino } = fs.statSync(f.file)
  expect(JSON.parse(text)).toMatchObject({
    version: 1,
    entries: {
      "m.bin": {
        authoritativeSha256: artifactOf("m.bin", BODY).sha256,
        expectedSizeBytes: BODY.length,
        file: { size: BODY.length, dev, ino }
      }
    }
  })
  for (const path of [record, `${record}.lock.db`]) expect(fs.statSync(path).mode & 0o777).toBe(0o600)
  fs.writeFileSync(record, text.replace(`"size": ${BODY.length}`, '"size": "x"'))
  expect(await f.verified()).toEqual(HASHED)
})
