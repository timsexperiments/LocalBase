// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { cutOff, fittedEditSize, IMAGE_SIZES, imageSizesFor, largestImagePixels } from "../../src/catalog/imageSizes.ts"
import { byModel } from "../../src/memory/measurements.ts"

const SD1 = ["256x256", "512x512", "512x768", "768x512"]

test.each([
  ["Stable-Diffusion", SD1],
  ["stable-diffusion-v1-4", SD1],
  ["stable-diffusion-v-1-4-original", SD1],
  ["Stable-Diffusion-XL", IMAGE_SIZES],
  ["stable-diffusion-2-1", IMAGE_SIZES],
  ["Z-Image", IMAGE_SIZES]
])("the %s family is offered the sizes it is made for", (family, sizes) => {
  expect(imageSizesFor({ family })).toEqual(sizes)
})

test("every measured picture model was measured at its largest size", () => {
  const measured = builtInCatalog().models.flatMap((spec) => {
    const shape = spec.kind === "image" ? byModel("image", spec.modelId)?.shape : undefined
    return shape === undefined ? [] : [[spec.modelId, shape.width * shape.height, largestImagePixels(spec)] as const]
  })
  expect(measured.length).toBeGreaterThan(3)
  for (const [id, pixels, largest] of measured) expect([id, pixels]).toEqual([id, largest])
})

test.each([
  ["Stable-Diffusion", 512, 768, undefined],
  ["Stable-Diffusion", 1024, 1024, "576x576"],
  ["Stable-Diffusion", 2048, 1365, "768x512"],
  ["Stable-Diffusion", 616, 924, "512x768"],
  ["Stable-Diffusion", 2048, 193, "2048x192"],
  // The engine would round these up to 640x640 and 576x768.
  ["Stable-Diffusion", 600, 600, "576x576"],
  ["Stable-Diffusion", 513, 766, "512x768"],
  ["Stable-Diffusion", 500, 500, undefined],
  ["Stable-Diffusion-XL", 1024, 1024, undefined],
  ["Stable-Diffusion-XL", 1040, 1040, "1024x1024"],
  ["Stable-Diffusion-XL", 2048, 2048, "1024x1024"]
])("a %s edit of a %dx%d picture stays within the model's largest size", (family, width, height, size) => {
  expect(fittedEditSize({ family }, width, height)).toBe(size)
})

test.each([
  ["Stable-Diffusion", 0.09],
  ["Stable-Diffusion-XL", 0.07]
])("a scaled %s edit of any shape up to 2:1 loses at most %d of the picture", (family, most) => {
  const largest = largestImagePixels({ family })
  for (let width = 320; width <= 2048; width += 9) {
    for (let height = Math.ceil(width / 2); height <= Math.min(2048, width * 2); height += 9) {
      const size = fittedEditSize({ family }, width, height)
      if (size === undefined) continue
      const [w = 0, h = 0] = size.split("x").map(Number)
      const cut = cutOff([width, height], [w, h])
      if (cut > most || w * h > largest || w % 64 !== 0 || h % 64 !== 0) {
        throw new Error(`${width}x${height} becomes ${size}, which cuts off ${cut.toFixed(3)}`)
      }
    }
  }
})
