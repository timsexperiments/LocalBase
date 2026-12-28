// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Pictures of one's own, made ready to send. */
import { expect, test } from "bun:test"
import { script } from "./support.ts"

const { editSize, openPicture } = await script("picture")

test.each([
  ["a phone photo", [4032, 3024], [1152, 832]],
  ["one held upright", [3024, 4032], [832, 1152]],
  ["a picture made here", [768, 512], [768, 512]],
  ["a small one", [100, 100], [512, 512]],
  ["a panorama", [8000, 1000], [1536, 320]]
])("%s is edited at a size the models take", (_, [width, height], want) => {
  expect(editSize(width, height)).toEqual(want)
})

test.each([
  ["another kind of file", { type: "application/pdf", size: 10 }, "PNG, JPEG or WebP"],
  ["a picture that is too large", { type: "image/jpeg", size: 25_000_001 }, "smaller than 25 MB"]
])("%s is refused before it is read", async (_, file, says) => {
  expect(openPicture(file)).rejects.toThrow(says)
})
