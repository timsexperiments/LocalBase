// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Taking the one binary out of a release's archive: what's read as it, and what's refused. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as zlib from "node:zlib"
import { archiveName, extractTarGz, extractZip } from "../../src/upgrade/archive.ts"
import { targz, tempDir, zipped } from "./helpers.ts"

const bytes = (text: string) => new TextEncoder().encode(text)
const NAME = "local-base-linux-x64"
const LIMIT = 1024

/** What comes out of an archive, or why nothing does. */
const extracted = async (extract: typeof extractTarGz, archive: Uint8Array, out = join(tempDir(), "out")) => {
  const path = join(tempDir(), "archive")
  fs.writeFileSync(path, archive)
  try {
    await extract(path, NAME, out, LIMIT)
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  expect(fs.statSync(out).mode & 0o777).toBe(0o755)
  return { body: fs.readFileSync(out, "utf8") }
}

test.each([["./x", "x"], ["x", "x"], ...["", "./", "a/x", "../x", "a\\x", "/x"].map((name) => [name, ""] as const)])(
  "%p in an archive names %p",
  (name, want) => {
    expect(archiveName(name)).toBe(want)
  }
)

const body = bytes("binary")
const FOUND = { body: "binary" }
const NOT_REGULAR = `${NAME} in the archive is not a regular file`
const TOO_BIG = "the binary is over the size limit"
const unreadable = (why: string) => `the archive could not be read: ${why}`

const longTar = zlib.gunzipSync(targz({ name: NAME, body: new Uint8Array(900).fill(65) }))
const cutTar = (at: number) => new Uint8Array(zlib.gzipSync(longTar.subarray(0, at)))
const BINARY_HEADER = 2 * 512 // after the licence's header and body

test.each<[string, Uint8Array, object | string]>([
  ["a file", targz({ name: NAME, body }), FOUND],
  ["a file of the old kind", targz({ name: NAME, type: "\0", body }), FOUND],
  [
    "a file named by a PAX header",
    targz({ name: "./PaxHeaders/x", type: "x", body: bytes(`${NAME.length + 9} path=${NAME}\n`) }, { name: "o", body }),
    FOUND
  ],
  [
    "a file named by a GNU long name",
    targz({ name: "././@LongLink", type: "L", body: bytes(NAME + "\0") }, { name: "o", body }),
    FOUND
  ],
  ["a directory", targz({ name: NAME, type: "5" }), NOT_REGULAR],
  ["a link", targz({ name: NAME, type: "2", linkname: "/bin/sh" }), NOT_REGULAR],
  ["a file past the limit", targz({ name: NAME, body: new Uint8Array(LIMIT + 1) }), TOO_BIG],
  ["no archive", bytes("not gzip"), expect.stringContaining(unreadable(""))],
  ["an archive cut in its header", cutTar(BINARY_HEADER + 300), unreadable("unexpected EOF")],
  ["an archive cut in the file", cutTar(BINARY_HEADER + 512 + 100), "unexpected EOF"],
  ["half a gzip stream", targz({ name: NAME, body }).slice(0, -30), unreadable("unexpected EOF")]
])("a .tar.gz with %s", async (_, archive, want) => {
  expect<unknown>(await extracted(extractTarGz, archive)).toEqual(want)
})

/** A zip with fields of its directory's entry changed, by their offsets in it. */
const zipWith = (fields: ReadonlyArray<readonly [offset: number, size: 2 | 4, value: number]>, descriptor?: number) => {
  const zip = zipped(NAME, body, descriptor)
  const view = new DataView(zip.buffer, zip.byteOffset)
  const entry = zip.length - 22 - 46 - NAME.length
  for (const [offset, size, value] of fields) {
    if (size === 2) view.setUint16(entry + offset, value, true)
    else view.setUint32(entry + offset, value, true)
  }
  return zip
}
const [MADE_BY, CHECKSUM, LENGTH, MODE] = [4, 16, 24, 38]
const unixMode = (mode: number) =>
  zipWith([
    [MADE_BY, 2, 0x0314],
    [MODE, 4, (mode << 16) >>> 0]
  ])

test.each<[string, Uint8Array, object | string]>([
  ["a file", zipped(NAME, body), FOUND],
  ["a file made on Unix", unixMode(0o100755), FOUND],
  ["a link", unixMode(0o120755), NOT_REGULAR],
  ["a folder made on Windows", zipWith([[MODE, 4, 0x10]]), NOT_REGULAR],
  ["another file", zipped("other", body), `the archive does not hold ${NAME}`],
  ["a file past the limit", zipped(NAME, new Uint8Array(LIMIT + 1)), TOO_BIG],
  ["no archive", bytes("not a zip"), unreadable("zip: not a valid zip file")],
  ["a wrong checksum", zipWith([[CHECKSUM, 4, 1]]), "zip: checksum error"],
  ["no checksum", zipWith([[CHECKSUM, 4, 0]]), FOUND],
  ["a checksum after the file", zipped(NAME, body, zlib.crc32(body)), FOUND],
  ["two checksums that differ", zipped(NAME, body, 7), "zip: checksum error"],
  ["a checksum of 0 after the file", zipWith([[CHECKSUM, 4, 0]], 0), "zip: checksum error"],
  ["more than it says", zipWith([[LENGTH, 4, body.length - 1]]), "zip: not a valid zip file"],
  ["less than it says", zipWith([[LENGTH, 4, body.length + 1]]), "unexpected EOF"]
])("a .zip with %s", async (_, archive, want) => {
  expect<unknown>(await extracted(extractZip, archive)).toEqual(want)
})

test("nothing is written over a file that's there", async () => {
  const out = join(tempDir(), "out")
  fs.writeFileSync(out, "")
  expect(await extracted(extractTarGz, targz({ name: NAME, body }), out)).toBe(`open ${out}: file exists`)
})
