// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A picture model's family, told from its file's header. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { inspectFileSync } from "../../src/models/inspect.ts"
import { pictureArchitectureIn, pictureArchitectureOf } from "../../src/models/pictureFamily.ts"
import { tempDir } from "../tempDirs.ts"
import { ggufHeader, PICTURES, safetensorsHeader } from "./pictures.ts"

const UNKNOWN = ["refiner", "chroma"]

test.each(Object.entries(PICTURES))("a %s file is known by its tensors in both formats", (name, tensors) => {
  const want = (UNKNOWN.includes(name) ? undefined : name) as never
  expect(pictureArchitectureIn(safetensorsHeader(tensors))).toBe(want)
  expect(pictureArchitectureIn(ggufHeader(tensors))).toBe(want)
})

test("a header that is cut off, broken or another model's names no family", () => {
  const whole = safetensorsHeader(PICTURES.sdxl)
  const others = [
    whole.subarray(0, whole.length - 1),
    ggufHeader(PICTURES.sdxl).subarray(0, 100),
    whole.subarray(0, 4),
    Buffer.concat([whole.subarray(0, 8), Buffer.alloc(whole.length - 8, "x")]),
    safetensorsHeader({ "model.layers.0.self_attn.q_proj.weight": [2048, 2048] }),
    safetensorsHeader({ "lora_unet_input_blocks_4_1_attn2_to_k.lora_down.weight": [64, 2048] })
  ]
  for (const start of others) expect(pictureArchitectureIn(start)).toBeUndefined()
})

test("an inspected file's own tensors come before what is written beside or inside it", () => {
  const dir = tempDir()
  const inspect = (name: string, body: Uint8Array) => {
    fs.writeFileSync(join(dir, name), body)
    return inspectFileSync(join(dir, name)).architecture.value
  }
  fs.writeFileSync(join(dir, "model_index.json"), `{"_class_name":"StableDiffusionPipeline"}`)
  expect(inspect("xl.safetensors", safetensorsHeader(PICTURES.sdxl))).toBe("sdxl")
  expect(inspect("refiner.safetensors", safetensorsHeader(PICTURES.refiner))).toBe("StableDiffusionPipeline")
  expect(inspect("klein.gguf", ggufHeader(PICTURES.flux2, "flux"))).toBe("flux2")
  expect(inspect("chroma.gguf", ggufHeader(PICTURES.chroma, "flux"))).toBe("flux")
  expect(inspect("chat.gguf", ggufHeader(PICTURES.sd1, "llama"))).toBe("llama")
})

test("a replaced file is read again", () => {
  const path = join(tempDir(), "m.safetensors")
  fs.writeFileSync(path, safetensorsHeader(PICTURES.sd1))
  expect(pictureArchitectureOf(path)).toBe("sd1")
  fs.writeFileSync(path, safetensorsHeader(PICTURES.sdxl))
  expect(pictureArchitectureOf(path)).toBe("sdxl")
  fs.rmSync(path)
  expect(pictureArchitectureOf(path)).toBeUndefined()
})
