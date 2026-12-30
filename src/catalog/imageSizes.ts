// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The picture sizes a model is offered at. Its memory is planned for the largest. */
import type { Spec } from "./spec.ts"

export const IMAGE_SIZES: ReadonlyArray<string> = [
  "256x256",
  "512x512",
  "1024x1024",
  "512x768",
  "768x512",
  "768x1024",
  "1024x768"
]

/** The family that catalog entries and recognized imports of Stable Diffusion 1.x carry. */
export const SD1_FAMILY = "Stable-Diffusion"

type Family = Pick<Spec, "family">

export const isStableDiffusion1 = (s: Family): boolean => /^stable-diffusion(-v?-?1[-._].*)?$/i.test(s.family)

const pixelsOf = (size: string): number => size.split("x").reduce((n, side) => n * Number(side), 1)

/** Stable Diffusion 1.x is made for 512-pixel pictures. Larger ones need far more memory and often repeat their subject. */
const SD1_MAX_PIXELS = 512 * 768

export const imageSizesFor = (s: Family | undefined): ReadonlyArray<string> =>
  s !== undefined && isStableDiffusion1(s)
    ? IMAGE_SIZES.filter((size) => pixelsOf(size) <= SD1_MAX_PIXELS)
    : IMAGE_SIZES

export const largestImagePixels = (s: Family | undefined): number => Math.max(...imageSizesFor(s).map(pixelsOf))

/** The engine rounds each side up to a whole number of these blocks. */
const BLOCK = 64

/** What is cut off when a picture is fitted into another shape, as a part of the whole. */
export const cutOff = (from: readonly [number, number], to: readonly [number, number]): number => {
  const ratio = (from[0] * to[1]) / (from[1] * to[0])
  return 1 - Math.min(ratio, 1 / ratio)
}

/**
 * The size for an edit of a picture above the model's largest: scaled down, in the shape that cuts off least.
 * undefined when the picture can keep its own size.
 */
export const fittedEditSize = (s: Family | undefined, width: number, height: number): string | undefined => {
  const most = largestImagePixels(s)
  const up = (n: number) => Math.ceil(n / BLOCK) * BLOCK
  if (up(width) * up(height) <= most) return undefined
  const scale = Math.min(1, Math.sqrt(most / (width * height)))
  const sides = (n: number) => [up(n * scale), up(n * scale) - BLOCK]
  const fits = sides(width)
    .flatMap((w) => sides(height).map((h) => [w, h] as const))
    .filter(([w, h]) => w > 0 && h > 0 && w * h <= most)
  const cut = (size: readonly [number, number]) => cutOff([width, height], size)
  // Of two that cut off the same, the larger comes first.
  return fits.reduce((best, size) => (cut(size) < cut(best) ? size : best)).join("x")
}
