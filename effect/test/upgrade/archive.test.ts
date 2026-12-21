// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The archive readers behind Prepare: the tar and zip corners archive/tar and archive/zip handle. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as zlib from "node:zlib"
import { archiveName, extractTarGz, extractZip } from "../../src/upgrade/archive.ts"
import { tempDir, targz, zipped } from "./helpers.ts"

const enc = new TextEncoder()
const NAME = "local-base-linux-x64"

const extract = async (kind: "tar" | "zip", archive: Uint8Array, limit = 1 << 20) => {
  const dir = tempDir()
  const path = join(dir, kind === "tar" ? "a.tar.gz" : "a.zip")
  fs.writeFileSync(path, archive)
  const out = join(dir, "out")
  try {
    await (kind === "tar" ? extractTarGz : extractZip)(path, NAME, out, limit)
    return { body: fs.readFileSync(out, "utf8"), mode: fs.statSync(out).mode & 0o777 }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

test("archive names", () => {
  expect(archiveName("./x")).toBe("x")
  expect(archiveName("x")).toBe("x")
  for (const bad of ["", "./", "a/x", "../x", "a\\x", "/x"]) expect(archiveName(bad)).toBe("")
})

test("tar: PAX and GNU long names name the next entry", async () => {
  const pax = enc.encode(`${("path=" + NAME).length + 4} path=${NAME}\n`)
  expect(
    await extract(
      "tar",
      targz({ name: "./PaxHeaders/x", type: "x", body: pax }, { name: "./other", body: enc.encode("pax") })
    )
  ).toEqual({
    body: "pax",
    mode: 0o755
  })
  expect(
    await extract(
      "tar",
      targz({ name: "././@LongLink", type: "L", body: enc.encode(NAME + "\0") }, { name: "x", body: enc.encode("gnu") })
    )
  ).toEqual({
    body: "gnu",
    mode: 0o755
  })
  // An old-style regular file ('\0') is a regular file.
  expect(await extract("tar", targz({ name: NAME, type: "\0", body: enc.encode("old") }))).toEqual({
    body: "old",
    mode: 0o755
  })
  expect(await extract("tar", targz({ name: NAME, type: "5" }))).toEqual({
    error: `${NAME} in the archive is not a regular file`
  })
  expect(await extract("tar", targz({ name: NAME, body: enc.encode("12345") }), 4)).toEqual({
    error: "the binary is over the size limit"
  })
  expect((await extract("tar", enc.encode("not gzip"))).error).toStartWith("the archive could not be read: ")
})

test("zip: links, directories, checksums", async () => {
  expect(await extract("zip", zipped(NAME, enc.encode("zip")))).toEqual({ body: "zip", mode: 0o755 })
  const withAttrs = (madeBy: number, external: number) => {
    const z = zipped(NAME, enc.encode("zip"))
    const central = z.length - 22 - 46 - NAME.length
    const v = new DataView(z.buffer, z.byteOffset)
    v.setUint16(central + 4, madeBy, true)
    v.setUint32(central + 38, external, true)
    return z
  }
  expect(await extract("zip", withAttrs(0x0314, (0o120755 << 16) >>> 0))).toEqual({
    error: `${NAME} in the archive is not a regular file`
  })
  expect(await extract("zip", withAttrs(0x0314, (0o100755 << 16) >>> 0))).toEqual({ body: "zip", mode: 0o755 })
  expect(await extract("zip", withAttrs(0x0014, 0x10))).toEqual({
    error: `${NAME} in the archive is not a regular file`
  })
  const bad = zipped(NAME, enc.encode("zip"))
  const central = bad.length - 22 - 46 - NAME.length
  new DataView(bad.buffer, bad.byteOffset).setUint32(central + 16, 1, true)
  expect(await extract("zip", bad)).toEqual({ error: "zip: checksum error" })
  expect(await extract("zip", enc.encode("not a zip"))).toEqual({
    error: "the archive could not be read: zip: not a valid zip file"
  })
  expect(await extract("zip", zipped("other", enc.encode("zip")))).toEqual({
    error: `the archive does not hold ${NAME}`
  })
})

// Go's checksumReader, checked against archive/zip with the same bytes.
test("zip: sizes, CRC 0 and data descriptors as archive/zip reads them", async () => {
  const body = enc.encode("zip body here")
  const setCentral = (z: Uint8Array, off: number, v: number) => {
    const central = z.length - 22 - 46 - NAME.length
    new DataView(z.buffer, z.byteOffset).setUint32(central + off, v, true)
    return z
  }
  const ok = { body: "zip body here", mode: 0o755 }
  // A CRC of 0 in the directory, with no data descriptor, is not checked.
  expect(await extract("zip", setCentral(zipped(NAME, body), 16, 0))).toEqual(ok)
  // More than the directory's size is not a zip; less is cut short.
  expect(await extract("zip", setCentral(zipped(NAME, body), 24, body.length - 1))).toEqual({
    error: "zip: not a valid zip file"
  })
  expect(await extract("zip", setCentral(zipped(NAME, body), 24, body.length + 1))).toEqual({
    error: "unexpected EOF"
  })
  // A data descriptor's CRC must agree with the directory's, and then is checked even when 0.
  expect(await extract("zip", zipped(NAME, body, zlib.crc32(body)))).toEqual(ok)
  expect(await extract("zip", zipped(NAME, body, 7))).toEqual({ error: "zip: checksum error" })
  expect(await extract("zip", setCentral(zipped(NAME, body, 0), 16, 0))).toEqual({ error: "zip: checksum error" })
})

// Go wraps only gzip.NewReader's and tr.Next's errors; writeBinary's come back as they are.
test("tar: errors reading the entry's body are not wrapped", async () => {
  const raw = zlib.gunzipSync(targz({ name: NAME, body: new Uint8Array(5000).fill(65) }))
  // LICENSE is two blocks; the binary's header is the third. Cut in its body, then in its header.
  expect(await extract("tar", new Uint8Array(zlib.gzipSync(raw.subarray(0, 512 * 3 + 1000))))).toEqual({
    error: "unexpected EOF"
  })
  expect(await extract("tar", new Uint8Array(zlib.gzipSync(raw.subarray(0, 512 * 2 + 300))))).toEqual({
    error: "the archive could not be read: unexpected EOF"
  })
  // A gzip stream cut short is Go's unexpected EOF too.
  const gz = targz({ name: NAME, body: enc.encode("x") })
  expect(await extract("tar", gz.subarray(0, gz.length - 30))).toEqual({
    error: "the archive could not be read: unexpected EOF"
  })
  // The output's own open error is Go's *PathError, unwrapped.
  const dir = tempDir()
  const path = join(dir, "a.tar.gz")
  fs.writeFileSync(path, targz({ name: NAME, body: enc.encode("x") }))
  const out = join(dir, "out")
  fs.writeFileSync(out, "")
  const err = await extractTarGz(path, NAME, out, 1024).then(
    () => "",
    (e: unknown) => (e instanceof Error ? e.message : String(e))
  )
  expect(err).toBe(`open ${out}: file exists`)
})
