// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { script } from "./support.ts"

const { appendDictation, encodePcm16Wav, dictationForm } = await script("dictation")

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
