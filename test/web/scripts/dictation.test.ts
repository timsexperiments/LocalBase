// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { expectWorkInStep } from "../../growth.ts"
import { script } from "./support.ts"

const { appendDictation, encodePcm16Wav, dictationForm } = await script("dictation")
const { dictationContext } = await script("dictation-context")

test.each([
  ["", "hello", "hello"],
  ["Draft", " more words ", "Draft more words"],
  ["Line\n", "next", "Line\nnext"],
  ["keep", "   ", "keep"]
])("%j with %j dictated reads %j", (draft, spoken, expected) => {
  expect(appendDictation(draft, spoken)).toBe(expected)
})

test("samples become 16 kHz mono PCM16 WAV, clamped to full scale", async () => {
  const blob: Blob = encodePcm16Wav(Float32Array.from([-2, 2, 0, NaN]))
  const view = new DataView(await blob.arrayBuffer())
  expect(blob.type).toBe("audio/wav")
  expect(new TextDecoder().decode(view.buffer.slice(0, 4))).toBe("RIFF")
  expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)]).toEqual([1, 16_000, 16])
  expect([0, 1, 2, 3].map((i) => view.getInt16(44 + i * 2, true))).toEqual([-32768, 32767, 0, 0])
})

test.each([
  ["no audio", 0],
  ["more than a minute", 16_000 * 60 + 1]
])("%s is refused", (_, length) => {
  expect(() => encodePcm16Wav(new Float32Array(length))).toThrow("between 0 and 60 seconds")
})

test("the model is asked to detect the language", () => {
  const form: FormData = dictationForm(new Blob(["x"], { type: "audio/wav" }), "m")
  expect([form.get("model"), form.get("language"), form.get("response_format")]).toEqual(["m", "auto", "json"])
})

test.each([
  ["", null],
  ["Siobhan, Qwen.", "Siobhan, Qwen."]
])("context %j is sent as %p", (context, sent) => {
  expect((dictationForm(new Blob(["x"]), "m", context) as FormData).get("prompt")).toBe(sent)
})

describe("the context of a dictation", () => {
  test.each([
    ["names, the newest last", ["Siobhan met Torri.", "Now ask Siobhan about "], "Torri, Siobhan."],
    ["code terms", ["set API_KEY and llama.cpp for gpt4 in `bun`"], "API_KEY, llama.cpp, gpt4, bun."],
    ["a possessive name", ["that is Siobhan’s laptop"], "Siobhan."],
    ["words that only start a sentence", ["Please do it. Thanks! Build it, then build again."], ""],
    ["code, addresses and keys", ["see\n```ts\nconst Foo = 1\n``` https://Example.com/Bar a1B2c3D4e5 me@Corp.com"], ""],
    [
      "passwords and keys",
      ["it is Hunter2, Summer24, P4ssw0rd1, sk-proj-abcdEFGH, hf_AbCdEfGh, ghp_abc, AKIAIOSFODNN7EXAMPLE"],
      ""
    ],
    ["names with numbers", ["GPT-4 on an H100, an RTX4090 or an M4, then Qwen3"], "GPT-4, H100, RTX4090, M4, Qwen3."],
    [
      "longer names with numbers",
      ["O'Brien ran Mistral7B and FLUX.1 on Windows11, not on an iPhone15"],
      "O'Brien, Mistral7B, FLUX.1, Windows11, iPhone15."
    ],
    ["an unfinished code block", ["see\n```\nFoo"], ""],
    ["a chat without capital letters", ["今日はQwenについて話しましょう。"], ""],
    ["an empty chat", ["", ""], ""]
  ])("of %s", (_, texts, want) => {
    expect(dictationContext(texts)).toBe(want)
  })

  test.each([
    ["encoded data", "aB+/"],
    ["dots", "a."],
    ["quotes", "'-"],
    ["backticks", "`a"],
    ["long words", `${"a_".repeat(95)} `],
    ["at signs", "a@"]
  ])("over 80 KB of %s takes time in step with its length", async (_, unit) => {
    const make = (length: number) => unit.repeat(length / unit.length)
    const context = (text: string) => dictationContext([text, "Siobhan"])
    expect(context(make(80_000))).toContain("Siobhan")
    await expectWorkInStep(80_000, make, context)
  })

  test("keeps the newest names when there are too many", () => {
    const names = Array.from(
      { length: 200 },
      (_, i) => `Name${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))}`
    )
    const texts = Array.from({ length: 10 }, (_, i) => names.slice(i * 20, i * 20 + 20).join(" and "))
    const kept = (dictationContext(texts) as string).replace(".", "").split(", ")
    expect(kept.length).toBeGreaterThan(20)
    expect(kept.length).toBeLessThan(100)
    expect(kept).toEqual(names.slice(-kept.length))
  })
})
