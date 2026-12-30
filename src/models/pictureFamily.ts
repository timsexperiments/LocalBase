// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The family of a picture model, told from the names and shapes in its file's header, as sd-server tells it. */
import { Result, Schema } from "effect"
import { SD1_FAMILY } from "../catalog/imageSizes.ts"
import { bytesSource, GgufError, parseHeader } from "../gguf/gguf.ts"
import { isObject } from "../shared/guards.ts"
import { perFile } from "../shared/fileCache.ts"
import { readAt, withFile } from "../shared/readAt.ts"
import { jsonReader } from "../shared/schema.ts"

/** Holds the header of any picture model; those looked at take up to 400 KB. */
export const PICTURE_HEADER_BYTES = 4 * 2 ** 20

/** Each architecture's family, as catalog entries name it. */
const FAMILIES = {
  sd1: SD1_FAMILY,
  sd2: "Stable-Diffusion-2",
  sdxl: "Stable-Diffusion-XL",
  sd3: "Stable-Diffusion-3",
  flux1: "FLUX.1",
  flux2: "FLUX.2",
  "z-image": "Z-Image"
} as const
export type PictureArchitecture = keyof typeof FAMILIES

/** What a model is given whose own file names none of these. No rule goes by this name. */
export const UNKNOWN_FAMILY = "Unknown"

/** The family of an architecture, "" for an unknown one. */
export const pictureFamily = (a: PictureArchitecture | undefined): string => (a === undefined ? "" : FAMILIES[a])

const LENGTH_BYTES = 8
const readJson = jsonReader(Schema.Record(Schema.String, Schema.Unknown))

/** Each tensor with how many numbers it takes in: safetensors lists that last, GGUF first. */
const inputWidths = (start: Uint8Array): ReadonlyMap<string, unknown> => {
  if (Buffer.from(start.subarray(0, 4)).toString("latin1") === "GGUF") {
    const header = parseHeader(
      bytesSource(start),
      () => false,
      () => 0,
      true
    )
    return new Map(header instanceof GgufError ? [] : header.tensors.map((t) => [t.name, t.dims[0]]))
  }
  if (start.length < LENGTH_BYTES) return new Map()
  const length = Number(Buffer.from(start).readBigUInt64LE(0))
  if (length > start.length - LENGTH_BYTES) return new Map()
  const header = Result.getOrElse(readJson(start.subarray(LENGTH_BYTES, LENGTH_BYTES + length)), () => ({}))
  return new Map(
    Object.entries(header).map(([name, t]) => [name, isObject(t) && Array.isArray(t["shape"]) ? t["shape"].at(-1) : 0])
  )
}

/** The text a U-Net reads, by its width. */
const BY_TEXT_WIDTH: ReadonlyMap<unknown, PictureArchitecture> = new Map([
  [768, "sd1"],
  [1024, "sd2"],
  [2048, "sdxl"]
])
const readsText = (name: string): boolean =>
  name.endsWith(".attn2.to_k.weight") && /(^|\.)(input_blocks|down_blocks)\./.test(name)

/**
 * What the first bytes of a safetensors or GGUF file say it is: "other" for a family that isn't known, and undefined
 * when they don't hold a header.
 */
export const pictureArchitectureIn = (start: Uint8Array): PictureArchitecture | "other" | undefined => {
  const tensors = [...inputWidths(start)]
  if (tensors.length === 0) return undefined
  const has = (part: string) => tensors.some(([name]) => name.includes(part))
  const widths = new Set(tensors.flatMap(([name, width]) => (readsText(name) ? [width] : [])))
  if (widths.size > 1) return "other"
  if (widths.size === 1) return BY_TEXT_WIDTH.get([...widths][0]) ?? "other"
  if (has("joint_blocks.0.")) return "sd3"
  if (has("cap_embedder.0.")) return "z-image"
  if (has("double_stream_modulation_img.")) return "flux2"
  // Chroma and HunyuanVideo are built like FLUX.1, with a part of their own.
  if (has("double_blocks.0.img_attn.") && !has("distilled_guidance_layer.") && !has("individual_token_refiner."))
    return "flux1"
  return "other"
}

/** {@link pictureArchitectureIn} for a file on this computer; undefined without one too. */
export const pictureFileSays = perFile(
  (path) => withFile(path, undefined, (fd) => pictureArchitectureIn(readAt(fd, PICTURE_HEADER_BYTES, 0))),
  () => true
)

/** What a file on this computer says it is; undefined for another or an unknown family. */
export const pictureArchitectureOf = (path: string): PictureArchitecture | undefined => {
  const says = pictureFileSays(path)
  return says === "other" ? undefined : says
}
