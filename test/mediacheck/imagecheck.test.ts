// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { deflateSync } from "node:zlib"
import { imageMimeFromMagic, PNG_SIGNATURE, validateJPEG, validatePNG } from "../../src/mediacheck/imagecheck.ts"
import { GRAY16_3x9, GRAY_JPEG_9x4, PALETTED_5x5, RGBA_7x3 } from "./images.ts"

const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"))
const concat = (...parts: ReadonlyArray<Uint8Array>) => new Uint8Array(Buffer.concat(parts))

const be32 = (n: number) => {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

const chunk = (typ: string, data: Uint8Array) => {
  const t = new TextEncoder().encode(typ)
  return concat(be32(data.length), t, data, be32(Bun.hash.crc32(concat(t, data))))
}

/** Assembles a PNG from an IHDR and raw (filtered) scanlines. */
const rawPNG = (
  w: number,
  h: number,
  depth: number,
  color: number,
  interlace: number,
  raw: ReadonlyArray<number> | Uint8Array,
  ...extra: ReadonlyArray<Uint8Array>
) => {
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, w)
  view.setUint32(4, h)
  ihdr[8] = depth
  ihdr[9] = color
  ihdr[12] = interlace
  return concat(
    PNG_SIGNATURE,
    chunk("IHDR", ihdr),
    ...extra,
    chunk("IDAT", deflateSync(Uint8Array.from(raw))),
    chunk("IEND", new Uint8Array(0))
  )
}

const bytes = (...xs: ReadonlyArray<number | string>) =>
  Uint8Array.from(xs.flatMap((x) => (typeof x === "string" ? [...x].map((c) => c.charCodeAt(0)) : [x])))

describe("validatePNG", () => {
  test.each([
    ["rgba", b64(RGBA_7x3)],
    ["paletted", b64(PALETTED_5x5)],
    ["gray16", b64(GRAY16_3x9)],
    // 3x2 gray 8-bit, interlaced: Adam7 passes 1, 4 and 6 hold one pixel, pass 7 three.
    ["interlaced", rawPNG(3, 2, 8, 0, 1, [0, 1, 0, 2, 0, 3, 0, 4, 5, 6])]
  ])("accepts %s", (_, b) => {
    expect(validatePNG(b)).toBeDefined()
  })

  test("reports dimensions", () => {
    expect(validatePNG(b64(RGBA_7x3))).toEqual({ width: 7, height: 3 })
  })

  test("accepts transparency before the data only", () => {
    const trns = bytes(0, 0, 0, 2, "tRNS", 0, 0, 0, 0, 0, 0)
    expect(validatePNG(rawPNG(2, 1, 8, 0, 0, [0, 1, 2], trns))).toBeDefined()
    expect(validatePNG(rawPNG(2, 1, 8, 6, 0, new Uint8Array(9), trns))).toBeUndefined()
  })

  const good = rawPNG(2, 1, 8, 0, 0, [0, 1, 2])
  test.each([
    ["trailing data", concat(good, Uint8Array.of(0))],
    ["short raw", rawPNG(2, 2, 8, 0, 0, [0, 1, 2])],
    ["long raw", rawPNG(2, 1, 8, 0, 0, [0, 1, 2, 3])],
    ["bad filter", rawPNG(2, 1, 8, 0, 0, [5, 1, 2])],
    ["bad depth", rawPNG(2, 1, 3, 0, 0, [0, 1])],
    ["bad interlace", rawPNG(2, 1, 8, 0, 2, [0, 1, 2])],
    ["too wide", rawPNG(2049, 1, 8, 0, 0, new Uint8Array(2050))],
    ["no IEND", good.subarray(0, good.length - 12)],
    ["palette missing", rawPNG(2, 1, 8, 3, 0, [0, 1, 2])],
    ["critical unknown", rawPNG(2, 1, 8, 0, 0, [0, 1, 2], bytes(0, 0, 0, 0, "ABCD", 0, 0, 0, 0))],
    ["signature only", PNG_SIGNATURE]
  ])("rejects %s", (_, b) => {
    expect(validatePNG(b)).toBeUndefined()
  })

  test("allows an ancillary chunk (lowercase first letter)", () => {
    expect(validatePNG(rawPNG(2, 1, 8, 0, 0, [0, 1, 2], bytes(0, 0, 0, 0, "tEXt", 0, 0, 0, 0)))).toBeDefined()
  })

  test("rejects corrupt zlib data", () => {
    const broken = Uint8Array.from(good)
    broken[8 + 25 + 8 + 3]! ^= 0xff
    expect(validatePNG(broken)).toBeUndefined()
  })
})

describe("validateJPEG", () => {
  const good = b64(GRAY_JPEG_9x4)

  test("accepts a valid JPEG", () => {
    expect(validateJPEG(good)).toEqual({ width: 9, height: 4 })
  })

  test.each([
    ["truncated", good.subarray(0, good.length - 2)],
    ["trailing", concat(good, Uint8Array.of(0))],
    ["no SOI", good.subarray(2)],
    ["just SOI+EOI", Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)],
    ["short segment", Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00)]
  ])("rejects %s", (_, b) => {
    expect(validateJPEG(b)).toBeUndefined()
  })

  test("magic", () => {
    expect(imageMimeFromMagic(good)).toBe("image/jpeg")
    expect(imageMimeFromMagic(b64(RGBA_7x3))).toBe("image/png")
    expect(imageMimeFromMagic(new TextEncoder().encode("GIF89a"))).toBe("")
  })
})
