// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The seed an image was actually made with (internal/gateway/infer/imageseed.go, DESIGN §24):
 * sd-server writes it in the PNG's "parameters" text, after the prompt, so the last match is the
 * real one whatever the prompt says.
 */
import { isObj, type Obj } from "./validate.ts"

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
const IMAGE_SEED = /\bSeed: (\d+), Size: /g
const latin1 = new TextDecoder("latin1")

/** imageSeedFromPNG reads that seed. It stops at the image data: sd-server writes its text before it. */
export const imageSeedFromPNG = (b: Uint8Array): number | undefined => {
  if (b.length < SIGNATURE.length || SIGNATURE.some((x, i) => b[i] !== x)) return undefined
  let rest = b.subarray(SIGNATURE.length)
  while (rest.length >= 12) {
    const size = new DataView(rest.buffer, rest.byteOffset, rest.byteLength).getUint32(0)
    const kind = String.fromCharCode(...rest.subarray(4, 8))
    if (kind === "IDAT" || kind === "IEND" || size + 12 > rest.length) return undefined
    const data = rest.subarray(8, 8 + size)
    const nul = data.indexOf(0)
    if (nul >= 0 && kind === "tEXt" && latin1.decode(data.subarray(0, nul)) === "parameters") {
      // Byte for byte, as Go's regexp reads the text: digits and the markers are ASCII.
      const all = [...latin1.decode(data.subarray(nul + 1)).matchAll(IMAGE_SEED)]
      const last = all[all.length - 1]
      if (last === undefined) return undefined
      const seed = BigInt(last[1] ?? "")
      // strconv.ParseInt: a seed beyond int64 is not one.
      return seed > 9223372036854775807n ? undefined : Number(seed)
    }
    rest = rest.subarray(12 + size)
  }
  return undefined
}

/** Go's StdEncoding.DecodeString: canonical padded base64, else undefined. */
const decodeStd = (s: string): Uint8Array | undefined => {
  // Go skips \r and \n in the input.
  const t = s.replace(/[\r\n]/g, "")
  if (t.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(t)) return undefined
  return Buffer.from(t, "base64")
}

/**
 * annotateImageSeeds adds data[i].seed to an image response: what the image file says, else the
 * requested seed + i (sd-server's batch rule; JPEG and WebP carry no parameters). With neither, the
 * seed is unknown and the field is left out rather than guessed.
 */
export const annotateImageSeeds = (obj: Obj, requested: number | undefined): void => {
  const data = obj["data"]
  if (!Array.isArray(data)) return
  data.forEach((d, i) => {
    if (!isObj(d)) return
    const enc = typeof d["b64_json"] === "string" ? d["b64_json"] : ""
    const raw = decodeStd(enc)
    const seed = raw === undefined ? undefined : imageSeedFromPNG(raw)
    if (seed !== undefined) d["seed"] = seed
    else if (requested !== undefined) d["seed"] = requested + i
  })
}

/**
 * sdSeed is the requested seed when the backend is sd-server, whose rule annotateImageSeeds relies
 * on; another adapter may not honor it.
 */
export const sdSeed = (adapter: string, seed: number | undefined): number | undefined =>
  adapter === "sd-server/v1" ? seed : undefined
