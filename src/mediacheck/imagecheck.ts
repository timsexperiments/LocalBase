// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Structural PNG and JPEG validation of uploads before anything reaches the native decoder.
 * `undefined` means rejected.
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

interface PngHeader extends ImageDims {
  readonly bitDepth: number
  readonly colorType: number
  readonly interlace: number
}

const pngHeader = (b: Uint8Array, at: number): PngHeader | undefined => {
  const width = u32(b, at)
  const height = u32(b, at + 4)
  const bitDepth = b[at + 8]!
  const colorType = b[at + 9]!
  const interlace = b[at + 12]!
  const valid =
    width > 0 &&
    height > 0 &&
    width <= 2048 &&
    height <= 2048 &&
    width * height <= 4_194_304 &&
    validPngDepth(colorType, bitDepth) &&
    b[at + 10] === 0 &&
    b[at + 11] === 0 &&
    (interlace === 0 || interlace === 1)
  return valid ? { width, height, bitDepth, colorType, interlace } : undefined
}

const validPalette = ({ colorType, bitDepth }: PngHeader, length: number) =>
  colorType !== 0 &&
  colorType !== 4 &&
  length > 0 &&
  length <= 768 &&
  length % 3 === 0 &&
  (colorType !== 3 || length / 3 <= 1 << bitDepth)

/** The backend's stb_image decoder rejects the other tRNS layouts. */
const validTransparency = ({ colorType }: PngHeader, length: number, paletteEntries: number) => {
  if (colorType === 3) return paletteEntries > 0 && length <= paletteEntries
  return colorType !== 4 && colorType !== 6 && length === pngChannels(colorType) * 2
}

/** The chunk payloads of a structurally sound PNG. */
const pngChunks = (b: Uint8Array) => {
  let offset = 8
  let header: PngHeader | undefined
  let idatEnded = false
  let paletteEntries = 0
  const idat: Array<Uint8Array> = []
  while (offset + 12 <= b.length) {
    const length = u32(b, offset)
    const dataStart = offset + 8
    const next = dataStart + length + 4
    if (next > b.length) return undefined
    const type = chunkType(b, offset + 4)
    if (header === undefined) {
      if (type !== "IHDR" || length !== 13) return undefined
      header = pngHeader(b, dataStart)
      if (header === undefined) return undefined
    } else if (type === "IDAT") {
      if (idatEnded || (header.colorType === 3 && paletteEntries === 0)) return undefined
      idat.push(b.subarray(dataStart, dataStart + length))
    } else {
      if (type === "IEND") {
        return length === 0 && next === b.length && idat.length > 0 ? { header, idat } : undefined
      }
      if (type === "PLTE") {
        if (idat.length > 0 || paletteEntries > 0 || !validPalette(header, length)) return undefined
        paletteEntries = length / 3
      } else if (type === "tRNS") {
        if (idat.length > 0 || !validTransparency(header, length, paletteEntries)) return undefined
      } else if (type === "IHDR" || (b[offset + 4]! & 0x20) === 0) {
        return undefined // a second header, or an unknown critical chunk
      }
      idatEnded = idat.length > 0
    }
    offset = next
  }
  return undefined
}

/** Checks PNG structure and bounds decompression to the exact scanline size. */
export const validatePNG = (b: Uint8Array): ImageDims | undefined => {
  if (!hasPngSignature(b)) return undefined
  const chunks = pngChunks(b)
  if (chunks === undefined) return undefined
  const { width, height, bitDepth, colorType, interlace } = chunks.header
  const bitsPerPixel = pngChannels(colorType) * bitDepth
  const passes = pngPasses(width, height, interlace)
  let expected = 0
  for (const [w, h] of passes) expected += (ceilDiv(w * bitsPerPixel, 8) + 1) * h
  const raw = inflateExactly(Buffer.concat(chunks.idat), expected)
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
  return { width, height }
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
