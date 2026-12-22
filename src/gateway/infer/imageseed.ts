// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The seed an image was actually made with: sd-server writes it in the PNG's "parameters" text,
 * after the prompt, so the last match is the real one whatever the prompt says.
 */
import type { Obj } from "./validate.ts"
import { isObject } from "../../shared/guards.ts"

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
const IMAGE_SEED = /\bSeed: (\d+), Size: /g
const latin1 = new TextDecoder("latin1")

/** Reads that seed. It stops at the image data: sd-server writes its text before it. */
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
      const all = [...latin1.decode(data.subarray(nul + 1)).matchAll(IMAGE_SEED)]
      const last = all[all.length - 1]
      if (last === undefined) return undefined
      const seed = Number(last[1])
      return Number.isSafeInteger(seed) ? seed : undefined
    }
    rest = rest.subarray(12 + size)
  }
  return undefined
}

/**
 * Adds data[i].seed to an image response: what the image file says, else the
 * requested seed + i (sd-server's batch rule; JPEG and WebP carry no parameters). With neither, the
 * seed is unknown and the field is left out rather than guessed.
 */
export const annotateImageSeeds = (obj: Obj, requested: number | undefined): void => {
  const data = obj["data"]
  if (!Array.isArray(data)) return
  data.forEach((d, i) => {
    if (!isObject(d)) return
    const enc = typeof d["b64_json"] === "string" ? d["b64_json"] : ""
    const seed = imageSeedFromPNG(Buffer.from(enc, "base64"))
    if (seed !== undefined) d["seed"] = seed
    else if (requested !== undefined) d["seed"] = requested + i
  })
}

/**
 * The requested seed when the backend is sd-server, whose rule annotateImageSeeds relies
 * on; another adapter may not honor it.
 */
export const sdSeed = (adapter: string, seed: number | undefined): number | undefined =>
  adapter === "sd-server/v1" ? seed : undefined
