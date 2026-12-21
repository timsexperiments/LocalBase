// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/install: identity_test.go (one hash per download, and the record after publishing). */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { type Hash, sha256File, verify, verifyWith } from "../../src/install/install.ts"
import { artifactOf, artifactServer, failure, installTo, modelBytes, result, specWith, tempDir } from "./helpers.ts"

/** A hash for verifyWith and Options that counts the full hashes it makes. */
const countHashes = () => {
  const counter = { n: 0 }
  const hash: Hash = (path) => Effect.suspend(() => (counter.n++, sha256File(path)))
  return { counter, hash }
}

const verified = async (path: string, dir: string, hash?: Hash) => {
  const r = await result(verifyWith(path, artifactOf("m.bin", modelBytes), dir, hash))
  return r._tag === "Success" ? r.success : `error: ${String(r.failure)}`
}

// One hash for a download, and none for the verify that starts a video runtime.
test("TestNoSecondHashAfterPublish", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const dir = tempDir()
  const { counter, hash } = countHashes()
  expect(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes)), undefined, { hash })).toBeUndefined()
  expect(counter.n).toBe(1)
  counter.n = 0
  expect(await verified(join(dir, "m.bin"), dir, hash)).toBe("cached-identity")
  expect(counter.n).toBe(0)
})

// A complete partial left by an earlier run publishes the same way.
test("TestNoSecondHashForACompletePartial", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const dir = tempDir()
  fs.writeFileSync(join(dir, "m.bin.partial"), modelBytes, { mode: 0o600 })
  expect(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes)))).toBeUndefined()
  const { counter, hash } = countHashes()
  expect(await verified(join(dir, "m.bin"), dir, hash)).toBe("cached-identity")
  expect(counter.n).toBe(0)
})

// The check stays as strict: a rewrite in place that keeps the size, inode and mtime is still
// caught, because ctime is still in the identity.
test("TestRewriteInPlaceIsStillCaught", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const dir = tempDir()
  expect(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes)))).toBeUndefined()
  const path = join(dir, "m.bin")
  // A whole second, which utimes can set exactly (Go's Chtimes keeps nanoseconds; JS's can't), and a
  // verify that records the file with it.
  const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
  fs.utimesSync(path, second, second)
  expect(await verified(path, dir)).toBe("sha256")
  const before = fs.statSync(path, { bigint: true })
  await Bun.sleep(20) // past the clock's grain
  const fd = fs.openSync(path, "r+")
  fs.writeSync(fd, new Uint8Array([modelBytes[0]! ^ 1]), 0, 1, 0)
  fs.closeSync(fd)
  fs.utimesSync(path, second, second)
  const after = fs.statSync(path, { bigint: true })
  expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs])
  expect(after.ctimeNs).not.toBe(before.ctimeNs)
  const { counter, hash } = countHashes()
  expect(await verified(path, dir, hash)).toStartWith("error:")
  expect(counter.n).toBe(1)
})

// Whatever goes wrong between the rename and the record costs one extra hash, not a failed install,
// and never records a file that was not the one hashed.
describe("TestPublishWindowDegradesToOneHash", () => {
  const a = artifactOf("m.bin", modelBytes)
  test("the file changed in the window", async () => {
    const srv = artifactServer({ "m.bin": modelBytes })
    const dir = tempDir()
    const path = join(dir, "m.bin")
    const changed = () => {
      const later = new Date(Date.now() + 3_600_000)
      fs.utimesSync(path, later, later)
    }
    expect(await installTo(dir, specWith(srv.url, a), undefined, { beforeRecord: changed })).toBeUndefined()
    const { counter, hash } = countHashes()
    expect(await verified(path, dir, hash)).toBe("sha256")
    expect(counter.n).toBe(1)
    counter.n = 0
    expect(await verified(path, dir, hash)).toBe("cached-identity")
    expect(counter.n).toBe(0)
  })
  test.skipIf(process.getuid?.() === 0)("the record cannot be written", async () => {
    const srv = artifactServer({ "m.bin": modelBytes })
    const dir = tempDir()
    try {
      const readOnly = () => fs.chmodSync(dir, 0o500)
      expect(await installTo(dir, specWith(srv.url, a), undefined, { beforeRecord: readOnly })).toBeUndefined()
    } finally {
      fs.chmodSync(dir, 0o700)
    }
    const { counter, hash } = countHashes()
    expect(await verified(join(dir, "m.bin"), dir, hash)).toBe("sha256")
    expect(counter.n).toBe(1)
  })
  test("the file was replaced in the window", async () => {
    const srv = artifactServer({ "m.bin": modelBytes })
    const dir = tempDir()
    const path = join(dir, "m.bin")
    const replaced = () => {
      const bad = new Uint8Array(modelBytes)
      bad[0] = bad[0]! ^ 1
      fs.rmSync(path)
      fs.writeFileSync(path, bad, { mode: 0o600 })
    }
    expect(await installTo(dir, specWith(srv.url, a), undefined, { beforeRecord: replaced })).toBeUndefined()
    expect(await failure(verify(path, a, dir))).toBeDefined()
  })
})

// The cache is the file the Go and TS builds read: Go's MarshalIndent, version 1, the identity's
// fields in Go's order.
test("the checksum cache is written as Go writes it", async () => {
  const srv = artifactServer({ "m.bin": modelBytes })
  const dir = tempDir()
  expect(await installTo(dir, specWith(srv.url, artifactOf("m.bin", modelBytes)))).toBeUndefined()
  const text = fs.readFileSync(join(dir, ".checksums.json"), "utf8")
  const st = fs.statSync(join(dir, "m.bin"), { bigint: true })
  const ms = (ns: bigint) => Number(ns / 1_000_000_000n) * 1e3 + Number(ns % 1_000_000_000n) / 1e6
  expect(text).toBe(
    [
      "{",
      '  "version": 1,',
      '  "entries": {',
      '    "m.bin": {',
      `      "authoritativeSha256": "${artifactOf("m.bin", modelBytes).sha256}",`,
      `      "expectedSizeBytes": ${modelBytes.length},`,
      '      "file": {',
      `        "size": ${modelBytes.length},`,
      `        "mtimeMs": ${ms(st.mtimeNs)},`,
      `        "ctimeMs": ${ms(st.ctimeNs)},`,
      `        "dev": ${st.dev},`,
      `        "ino": ${st.ino}`,
      "      }",
      "    }",
      "  }",
      "}"
    ].join("\n")
  )
  expect(fs.statSync(join(dir, ".checksums.json")).mode & 0o777).toBe(0o600)
  expect(fs.statSync(join(dir, ".checksums.json.lock.db")).mode & 0o777).toBe(0o600)
  // A cache Go would refuse (a field of the wrong type) is read as empty: the file is hashed again.
  fs.writeFileSync(join(dir, ".checksums.json"), text.replace(`"size": ${modelBytes.length}`, '"size": "x"'))
  expect(await verified(join(dir, "m.bin"), dir)).toBe("sha256")
})
