// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Upload checks for image edits (internal/mediacheck): structural PNG and JPEG
 * validation before anything reaches the native decoder. Pure functions over
 * bytes; `undefined` means "rejected".
 */
import { inflateSync } from "node:zlib"

export interface ImageDims {
  readonly width: number
  readonly height: number
}

export const PNG_SIGNATURE: Uint8Array = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)

const hasPngSignature = (b: Uint8Array) => b.length >= 8 && PNG_SIGNATURE.every((x, i) => b[i] === x)

/** "image/png", "image/jpeg", or "" for anything else. */
export const imageMimeFromMagic = (b: Uint8Array): string => {
  if (hasPngSignature(b)) return "image/png"
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg"
  return ""
}

const validPngDepth = (color: number, depth: number) => {
  switch (color) {
    case 0:
      return [1, 2, 4, 8, 16].includes(depth)
    case 2:
    case 4:
    case 6:
      return depth === 8 || depth === 16
    case 3:
      return [1, 2, 4, 8].includes(depth)
  }
  return false
}

const pngChannels = (color: number) => {
  switch (color) {
    case 0:
    case 3:
      return 1
    case 2:
      return 3
    case 4:
      return 2
  }
  return 4
}

const ADAM7: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2]
]

const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b)

/** Each pass's [width, height]; one pass when not interlaced. */
const pngPasses = (width: number, height: number, interlace: number): Array<readonly [number, number]> => {
  if (interlace === 0) return [[width, height]]
  const out: Array<readonly [number, number]> = []
  for (const [x0, y0, dx, dy] of ADAM7) {
    const w = width > x0 ? ceilDiv(width - x0, dx) : 0
    const h = height > y0 ? ceilDiv(height - y0, dy) : 0
    if (w > 0 && h > 0) out.push([w, h])
  }
  return out
}

const u32 = (b: Uint8Array, at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!
const u16 = (b: Uint8Array, at: number) => (b[at]! << 8) + b[at + 1]!
const chunkType = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!)

/** Inflates zlib data, refusing anything that does not come out at exactly `expected` bytes. */
const inflateExactly = (compressed: Uint8Array, expected: number): Uint8Array | undefined => {
  try {
    const raw = inflateSync(compressed, { maxOutputLength: expected + 1 })
    return raw.length === expected ? raw : undefined
  } catch {
    return undefined
  }
}

/** Checks PNG structure and bounds decompression to the exact scanline size. */
export const validatePNG = (b: Uint8Array): ImageDims | undefined => {
  if (!hasPngSignature(b)) return undefined
  let offset = 8
  let dims: ImageDims | undefined
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let sawIDAT = false
  let sawPalette = false
  let idatEnded = false
  let sawIEND = false
  let paletteEntries = 0
  const compressed: Array<Uint8Array> = []
  while (offset + 12 <= b.length) {
    const length = u32(b, offset)
    const dataStart = offset + 8
    const next = dataStart + length + 4
    if (next > b.length) return undefined
    const typ = chunkType(b, offset + 4)
    if (typ !== "IHDR" && typ !== "PLTE" && typ !== "IDAT" && typ !== "IEND" && (b[offset + 4]! & 0x20) === 0) {
      return undefined
    }
    if (dims === undefined) {
      if (typ !== "IHDR" || offset !== 8 || length !== 13) return undefined
      const width = u32(b, dataStart)
      const height = u32(b, dataStart + 4)
      bitDepth = b[dataStart + 8]!
      colorType = b[dataStart + 9]!
      const il = b[dataStart + 12]!
      if (
        width === 0 ||
        height === 0 ||
        width > 2048 ||
        height > 2048 ||
        width * height > 4_194_304 ||
        !validPngDepth(colorType, bitDepth) ||
        b[dataStart + 10] !== 0 ||
        b[dataStart + 11] !== 0 ||
        (il !== 0 && il !== 1)
      ) {
        return undefined
      }
      interlace = il
      dims = { width, height }
    } else if (typ === "IHDR") {
      return undefined
    }
    if (typ === "PLTE") {
      if (
        sawIDAT ||
        sawPalette ||
        length === 0 ||
        length > 768 ||
        length % 3 !== 0 ||
        colorType === 0 ||
        colorType === 4
      ) {
        return undefined
      }
      if (colorType === 3 && length / 3 > 1 << bitDepth) return undefined
      sawPalette = true
      paletteEntries = length / 3
    } else if (typ === "tRNS") {
      // The backend's stb_image decoder rejects these tRNS layouts.
      if (sawIDAT) return undefined
      if (colorType === 3) {
        if (!sawPalette || length > paletteEntries) return undefined
      } else if (colorType === 4 || colorType === 6 || length !== pngChannels(colorType) * 2) {
        return undefined
      }
    }
    if (typ === "IDAT") {
      if (idatEnded || sawIEND || (colorType === 3 && !sawPalette)) return undefined
      sawIDAT = true
      compressed.push(b.subarray(dataStart, dataStart + length))
    } else {
      if (sawIDAT && typ !== "IEND") idatEnded = true
      if (typ === "IEND") {
        if (length !== 0 || next !== b.length || sawIEND) return undefined
        sawIEND = true
        offset = next
        break
      }
    }
    offset = next
  }
  if (dims === undefined || !sawIDAT || !sawIEND || offset !== b.length) return undefined
  const bitsPerPixel = pngChannels(colorType) * bitDepth
  const passes = pngPasses(dims.width, dims.height, interlace)
  let expected = 0
  for (const [w, h] of passes) expected += (ceilDiv(w * bitsPerPixel, 8) + 1) * h
  if (expected === 0 || expected >= 0x7fffffff) return undefined
  const raw = inflateExactly(Buffer.concat(compressed), expected)
  if (raw === undefined) return undefined
  // Each scanline starts with a filter type of 0-4.
  let at = 0
  for (const [w, h] of passes) {
    const row = ceilDiv(w * bitsPerPixel, 8)
    for (let y = 0; y < h; y++) {
      if (raw[at]! > 4) return undefined
      at += row + 1
    }
  }
  return at === raw.length ? dims : undefined
}

/** Checks JPEG segment bounds, SOF/SOS presence, entropy markers and EOI. */
export const validateJPEG = (b: Uint8Array): ImageDims | undefined => {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined
  let offset = 2
  let dims: ImageDims | undefined
  let sawSOS = false
  while (offset < b.length) {
    if (sawSOS) {
      while (offset < b.length && b[offset] !== 0xff) offset++
      if (offset >= b.length) return undefined
    }
    if (b[offset] !== 0xff) return undefined
    while (offset < b.length && b[offset] === 0xff) offset++
    if (offset >= b.length) return undefined
    const marker = b[offset]!
    offset++
    if (marker === 0x00) {
      if (!sawSOS) return undefined
      continue
    }
    if (marker === 0xd9) return sawSOS && dims !== undefined && offset === b.length ? dims : undefined
    if (marker >= 0xd0 && marker <= 0xd7) {
      if (!sawSOS) return undefined
      continue
    }
    if (marker === 0xd8) return undefined
    if (marker === 0x01) continue
    if (offset + 2 > b.length) return undefined
    const length = u16(b, offset)
    if (length < 2 || offset + length > b.length) return undefined
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (
        (marker !== 0xc0 && marker !== 0xc1 && marker !== 0xc2) ||
        length < 8 ||
        b[offset + 2] !== 8 ||
        dims !== undefined ||
        length !== 8 + 3 * b[offset + 7]!
      ) {
        return undefined
      }
      dims = { height: u16(b, offset + 3), width: u16(b, offset + 5) }
      if (dims.width === 0 || dims.height === 0) return undefined
    }
    if (marker === 0xcc) return undefined
    if (marker === 0xda) {
      if (dims === undefined) return undefined
      const n = offset + 2 < b.length ? b[offset + 2]! : 0
      if (n < 1 || length !== 6 + 2 * n) return undefined
      sawSOS = true
    }
    offset += length
  }
  return undefined
}
