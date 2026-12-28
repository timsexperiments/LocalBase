// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { cleanJSON, cleanText, misled, wordsOf } from "../../../src/gateway/infer/transcript.ts"

const CUE = "00:00:01,000 --> 00:00:02,000"

describe("a marker for no speech is removed", () => {
  test.each([
    ["text", "[BLANK_AUDIO]\n", "\n"],
    ["text", " Good morning. [BLANK_AUDIO] It is late.", " Good morning.  It is late."],
    ["text", " One.\n [ Silence ]\n Two.\n", " One.\n Two.\n"],
    ["text", " .", ""],
    ["text", " One.\n ...\n ♪♪♪\n", " One.\n"],
    ["srt", `1\n${CUE}\n [BLANK_AUDIO]\n\n`, ""],
    ["srt", `1\n${CUE}\n [BLANK_AUDIO]\n\n2\n${CUE}\n Hi.\n\n`, `1\n${CUE}\n Hi.\n\n`],
    ["vtt", "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n [BLANK_AUDIO]\n\n", "WEBVTT\n\n"],
    ["srt", "\n", ""],
    ["vtt", "WEBVTT\n\n", "WEBVTT\n\n"]
  ] as const)("from %s %j", (format, raw, want) => {
    expect(cleanText(raw, format)).toBe(want)
  })

  test("from JSON, with its segment", () => {
    const segments = [
      { id: 0, text: " [BLANK_AUDIO]" },
      { id: 1, text: " Hi." }
    ]
    expect(cleanJSON({ text: " [BLANK_AUDIO]\n Hi.", segments })).toEqual({
      text: " \n Hi.",
      segments: [{ id: 0, text: " Hi." }]
    })
  })
})

test.each([
  " Set it to [silence] and press start.",
  " (applause)",
  " [see note 4]",
  " The blank audio file.",
  " One...",
  "\n\n One."
])("%j was said, so it stays", (said) => {
  expect(cleanText(said, "text")).toBe(said)
  expect(cleanJSON({ text: said })).toEqual({ text: said })
})

test("the words of subtitles leave out numbers and times", () => {
  expect(wordsOf(`1\n${CUE}\n One.\n\n2\n${CUE}\n Two.\n\n`, "srt").trim()).toBe("One.  Two.")
})

const NAMES = "Siobhan, Qwen, LocalBase, Vulkan, Torri."
test.each([
  ["the context alone", NAMES, "Siobhan, Qwen, LocalBase, Vulkan, Torri.", true],
  ["part of it, over and over", NAMES, "Vulkan, Torri. Siobhan, Qwen, LocalBase, Vulkan, Torri. Siobhan, Qwen", true],
  ["it after what was said", NAMES, "Good morning. Siobhan, Qwen, LocalBase, Vulkan, Torri.", true],
  ["another script", NAMES, "ご視聴ありがとうございました。", true],
  ["names in a sentence", NAMES, "Ask Siobhan whether Qwen runs on Vulkan.", false],
  ["a name said alone", "Siobhan.", "Siobhan.", false],
  ["two names said alone", NAMES, "Siobhan, Qwen.", false],
  ["other words in that script", NAMES, "¿Dónde está la biblioteca?", false],
  ["the same script as the context", "東京, 大阪.", "明日は東京に行きます。", false],
  ["nothing", NAMES, "", false]
])("after context, %s: misled is %4$p", (_, context, transcript, want) => {
  expect(misled(context, transcript)).toBe(want)
})
