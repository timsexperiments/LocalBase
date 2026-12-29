// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { win32 } from "node:path"
import { badName, isPlainName, namesHere } from "../../src/shared/fileName.ts"

const DIR = "C:\\Users\\me\\LocalBase\\models\\.staging\\m-1"

test.each([
  ...["", ".", "..", "a/b", "/a", "a\\b", "..\\..\\x.gguf", "C:\\x.gguf", "C:x.gguf", "a.gguf:x", "\\\\host\\share"],
  ...["a\0b", "a\nb.gguf", "a\x7f", "a\x85", "a.gguf.", "a.gguf ", "...", " "],
  ...["con", "NUL.gguf", "Aux.tar.gz", "prn .txt", "com1", "COM0.bin", "lpt9.json", "COM¹", "CONIN$", "conout$.txt"]
])("%j is no plain file name", (name) => {
  expect(isPlainName(name)).toBe(false)
})

test.each([
  ...["model-Q4_K_M.gguf", "big-00001-of-00003.gguf", "mmproj-model-f16.gguf", "model.safetensors.index.json"],
  ...["ggml-large-v3-turbo-q5_0.bin", "tokenizer.model", "decoder_model_merged.onnx_data", "onnx__MatMul_3321"],
  ...[
    "Llama 3 (8B) [Q4].gguf",
    "模型-7b.gguf",
    "modèle.gguf",
    "a+b,c=d@2x~1.gguf",
    "it's.gguf",
    "LICENSE",
    ".gitattributes"
  ],
  ...["console.json", "com10.bin", "auxiliary.safetensors", "null.txt", "nul-model.gguf", "a..b.gguf"]
])("%j is one, and stays in its directory on Windows", (name) => {
  expect(isPlainName(name)).toBe(true)
  const path = win32.join(DIR, name)
  expect([win32.dirname(path), win32.basename(path)]).toEqual([DIR, name])
})

test.each<[ReadonlyArray<string>, string | undefined]>([
  [["a.gguf", "b.gguf"], undefined],
  [["a.gguf", "a.gguf"], "a.gguf"],
  [["config.json", "Config.json"], "Config.json"],
  [["mod\u00e8le.gguf", "mode\u0300le.gguf"], "mode\u0300le.gguf"],
  [["a.gguf", "x\\y"], "x\\y"]
])("of %j, the bad one is %j", (names, bad) => {
  expect(badName(names)).toBe(bad)
})

test("what is already here keeps its name, unless the name leaves its folder on this computer", () => {
  const old = ["nul", "com1.5-chat", "ends.", "model:v1.onnx", "a\nb"]
  const out = ["", ".", "..", "a/b", "a\\b", "../x"]
  const allowed = (platform: string) => [...old, ...out].filter(namesHere(platform).allows)
  expect([allowed("linux"), allowed("darwin"), allowed("win32")]).toEqual([old, old, []])
  expect(badName(["config.json", "Config.json"], namesHere())).toBeUndefined()
  expect(badName(["a", "a"], namesHere())).toBe("a")
})
