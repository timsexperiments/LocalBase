// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Native video input validation (internal/gateway/infer/video_input.go, TS video-input.ts
 * videoGenerationInputSchema): the input after catalog qualification. Speech conditioning accepts
 * only canonical inline PCM16 or normalized float32 WAV and non-interlaced 8-bit RGB or RGBA PNG;
 * image conditioning the same PNG.
 */
import { constants, crc32, inflateSync } from "node:zlib"
import { PNG_SIGNATURE, validatePNG } from "../../mediacheck/imagecheck.ts"
import { isObj, number, type Obj } from "./validate.ts"

export const MAX_VIDEO_WAV_BYTES = 8 << 20
export const MAX_VIDEO_PNG_BYTES = 4 << 20
export const MAX_BASE64_WAV_LENGTH = Math.trunc((MAX_VIDEO_WAV_BYTES + 2) / 3) * 4
export const MAX_BASE64_PNG_LENGTH = Math.trunc((MAX_VIDEO_PNG_BYTES + 2) / 3) * 4

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const COMMON = [
  "kind",
  "prompt",
  "negativePrompt",
  "width",
  "height",
  "videoFrames",
  "fps",
  "seed",
  "outputFormat",
  "generation"
]

/** jsString: a string whose UTF-16 length is within [lo, hi]. */
export const jsString = (v: unknown, lo: number, hi: number): boolean =>
  typeof v === "string" && v.length >= lo && v.length <= hi

/** jsInt reads a Zod int: a finite whole number within the safe range. */
export const jsInt = (v: unknown): number | undefined => {
  const f = number(v)
  if (f === undefined || !Number.isFinite(f) || f !== Math.trunc(f) || Math.abs(f) > Number.MAX_SAFE_INTEGER)
    return undefined
  return f
}

/** num: a number, else 0. */
export const num = (v: unknown): number => number(v) ?? 0

const optional = (obj: Obj, key: string, valid: (v: unknown) => boolean): boolean =>
  !Object.hasOwn(obj, key) || valid(obj[key])

/** inlineMedia reads a strict {format, data} object. */
const inlineMedia = (v: unknown, format: string, maxLength: number): string | undefined => {
  if (!isObj(v) || Object.keys(v).length !== 2 || v["format"] !== format) return undefined
  const data = v["data"]
  return typeof data === "string" && jsString(data, 1, maxLength) ? data : undefined
}

/** Canonical padded base64 decoded, or undefined. */
export const decodeCanonicalBase64 = (s: string): Uint8Array | undefined => {
  if (s === "" || s.length % 4 !== 0 || !CANONICAL_BASE64.test(s)) return undefined
  const b = Buffer.from(s, "base64")
  return b.toString("base64") === s ? new Uint8Array(b) : undefined
}

const validVideoGeneration = (v: unknown): boolean => {
  if (!isObj(v)) return false
  for (const k of Object.keys(v))
    if (!["sampler", "scheduler", "steps", "cfgScale", "flowShift"].includes(k)) return false
  const scheduler = typeof v["scheduler"] === "string" ? v["scheduler"] : ""
  const steps = jsInt(v["steps"])
  const cfg = number(v["cfgScale"])
  const shift = number(v["flowShift"])
  return (
    v["sampler"] === "euler" &&
    (scheduler === "discrete" || scheduler === "lcm") &&
    steps !== undefined &&
    steps > 0 &&
    steps <= 1_000 &&
    cfg !== undefined &&
    cfg > 0 &&
    cfg <= 100 &&
    shift !== undefined &&
    shift > 0 &&
    shift <= 100
  )
}

/** validVideoInput reports whether in passes videoGenerationInputSchema. */
export const validVideoInput = (input: Obj): boolean => {
  const kind = typeof input["kind"] === "string" ? input["kind"] : ""
  let keys: Array<string>
  switch (kind) {
    case "text":
      keys = COMMON
      break
    case "speech":
      keys = [...COMMON, "portrait", "audio"]
      break
    case "image":
      keys = [...COMMON, "image"]
      break
    default:
      return false
  }
  for (const k of Object.keys(input)) if (!keys.includes(k)) return false
  if (!jsString(input["prompt"], 1, 16_384) || !optional(input, "negativePrompt", (v) => jsString(v, 0, 16_384))) {
    return false
  }
  const canvasRequired = kind !== "text"
  for (const [key, max] of [
    ["width", 16_384],
    ["height", 16_384],
    ["videoFrames", 4_097],
    ["fps", 240]
  ] as const) {
    if (!Object.hasOwn(input, key)) {
      if (canvasRequired) return false
      continue
    }
    const n = jsInt(input[key])
    if (n === undefined || n <= 0 || n > max) return false
  }
  if (
    !optional(input, "seed", (v) => jsInt(v) !== undefined) ||
    !optional(input, "outputFormat", (v) => v === "webm" || v === "webp" || v === "avi") ||
    !optional(input, "generation", validVideoGeneration)
  ) {
    return false
  }
  switch (kind) {
    case "image": {
      const img = inlineMedia(input["image"], "png", MAX_BASE64_PNG_LENGTH)
      if (img === undefined) return false
      const png = decodeCanonicalBase64(img)
      if (png === undefined || png.length > MAX_VIDEO_PNG_BYTES) return false
      const d = videoPNG(png)
      return d !== undefined && d.width === num(input["width"]) && d.height === num(input["height"])
    }
    case "speech": {
      const portrait = inlineMedia(input["portrait"], "png", MAX_BASE64_PNG_LENGTH)
      const audio = inlineMedia(input["audio"], "wav", MAX_BASE64_WAV_LENGTH)
      if (portrait === undefined || audio === undefined) return false
      let valid = true
      const png = decodeCanonicalBase64(portrait)
      if (png === undefined || png.length > MAX_VIDEO_PNG_BYTES) valid = false
      else {
        const d = videoPNG(png)
        if (d === undefined || d.width !== num(input["width"]) || d.height !== num(input["height"])) valid = false
      }
      const wav = decodeCanonicalBase64(audio)
      if (wav === undefined || wav.length > MAX_VIDEO_WAV_BYTES) return false
      const w = parseVideoWAV(wav)
      if (w === undefined) return false
      if (w.frames * num(input["fps"]) > w.rate * num(input["videoFrames"])) return false
      return valid
    }
  }
  return true
}

const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at)
const tag = (b: Uint8Array, at: number) => String.fromCharCode(...b.subarray(at, at + 4))

/**
 * videoPNG is the stricter PNG policy of video conditioning on top of the image-edit checks: 8-bit
 * RGB or RGBA, no interlace, valid CRCs, no unknown critical chunks, ancillary chunks only before the
 * image data, and exactly the scanlines the header declares with valid filter bytes.
 */
export const videoPNG = (b: Uint8Array): { readonly width: number; readonly height: number } | undefined => {
  if (validatePNG(b) === undefined || b.length < 33 || PNG_SIGNATURE.some((x, i) => b[i] !== x)) return undefined
  if (u32(b, 8) !== 13 || tag(b, 12) !== "IHDR") return undefined
  const width = u32(b, 16)
  const height = u32(b, 20)
  const bitDepth = b[24]
  const colorType = b[25]
  if (
    width === 0 ||
    height === 0 ||
    bitDepth !== 8 ||
    (colorType !== 2 && colorType !== 6) ||
    b[26] !== 0 ||
    b[27] !== 0 ||
    b[28] !== 0
  ) {
    return undefined
  }
  const channels = colorType === 6 ? 4 : 3
  const rowBytes = width * channels
  if (rowBytes * height > MAX_VIDEO_PNG_BYTES) return undefined
  const inflated = (rowBytes + 1) * height
  let offset = 8
  let sawEnd = false
  let sawHeader = false
  let dataEnded = false
  const data: Array<Uint8Array> = []
  let dataLength = 0
  while (offset + 12 <= b.length) {
    const length = u32(b, offset)
    const next = offset + 12 + length
    if (next > b.length) return undefined
    const typ = tag(b, offset + 4)
    if (crc32(b.subarray(offset + 4, offset + 8 + length)) !== u32(b, offset + 8 + length)) return undefined
    switch (typ) {
      case "IHDR":
        if (sawHeader || offset !== 8 || length !== 13) return undefined
        sawHeader = true
        break
      case "IDAT":
        if (!sawHeader || sawEnd || dataEnded) return undefined
        if (dataLength + length > MAX_VIDEO_PNG_BYTES) return undefined
        data.push(b.subarray(offset + 8, offset + 8 + length))
        dataLength += length
        break
      case "IEND":
        if (length !== 0 || next !== b.length) return undefined
        sawEnd = true
        break
      default:
        if (dataLength > 0) dataEnded = true
        if ((b[offset + 4] ?? 0) >= 0x41 && (b[offset + 4] ?? 0) <= 0x5a) return undefined
    }
    if (sawEnd) break
    offset = next
  }
  if (!sawEnd || !sawHeader || dataLength === 0) return undefined
  let out: Uint8Array
  try {
    // A stream cut short after its data is read as Go reads it (io.ErrUnexpectedEOF is accepted).
    out = inflateSync(Buffer.concat(data), { maxOutputLength: inflated + 1, finishFlush: constants.Z_SYNC_FLUSH })
  } catch {
    return undefined
  }
  if (out.length !== inflated) return undefined
  for (let i = 0; i < out.length; i += rowBytes + 1) if ((out[i] ?? 0) > 4) return undefined
  return { width, height }
}

/** parseVideoWAV reads a canonical PCM16 or normalized float32 WAV. */
export const parseVideoWAV = (b: Uint8Array): { readonly rate: number; readonly frames: number } | undefined => {
  if (b.length < 44 || tag(b, 0) !== "RIFF" || tag(b, 8) !== "WAVE") return undefined
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (dv.getUint32(4, true) + 8 !== b.length) return undefined
  let encoding = 0
  let channels = 0
  let blockAlign = 0
  let bits = 0
  let sampleRate = 0
  let byteRate = 0
  let haveFormat = false
  let samples: Uint8Array | undefined
  let offset = 12
  while (offset + 8 <= b.length) {
    const id = tag(b, offset)
    const size = dv.getUint32(offset + 4, true)
    const start = offset + 8
    const end = start + size
    if (end > b.length) return undefined
    if (id === "fmt " && !haveFormat) {
      if (size < 16) return undefined
      haveFormat = true
      encoding = dv.getUint16(start, true)
      channels = dv.getUint16(start + 2, true)
      sampleRate = dv.getUint32(start + 4, true)
      byteRate = dv.getUint32(start + 8, true)
      blockAlign = dv.getUint16(start + 12, true)
      bits = dv.getUint16(start + 14, true)
    } else if (id === "data" && samples === undefined) {
      samples = b.subarray(start, end)
    }
    offset = end + (size % 2)
  }
  if (offset !== b.length || !haveFormat || samples === undefined) return undefined
  if (
    (encoding !== 1 && encoding !== 3) ||
    (encoding === 1 && bits !== 16) ||
    (encoding === 3 && bits !== 32) ||
    (channels !== 1 && channels !== 2) ||
    sampleRate < 8_000 ||
    sampleRate > 192_000 ||
    blockAlign * 8 !== channels * bits ||
    byteRate !== sampleRate * blockAlign ||
    samples.length === 0 ||
    samples.length % blockAlign !== 0
  ) {
    return undefined
  }
  if (encoding === 3) {
    const sv = new DataView(samples.buffer, samples.byteOffset, samples.byteLength)
    for (let i = 0; i + 4 <= samples.length; i += 4) {
      const f = sv.getFloat32(i, true)
      if (!Number.isFinite(f) || f < -1 || f > 1) return undefined
    }
  }
  return { rate: sampleRate, frames: samples.length / blockAlign }
}
