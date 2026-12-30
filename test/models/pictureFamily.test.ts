// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A picture model's family, told from its file's header. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { inspectFileSync } from "../../src/models/inspect.ts"
import { PICTURE_HEADER_BYTES, pictureArchitectureIn, pictureArchitectureOf } from "../../src/models/pictureFamily.ts"
import { REPO } from "../fixture.ts"
import { tempDir } from "../tempDirs.ts"
import { ggufHeader, PICTURES, safetensorsHeader } from "./pictures.ts"

const UNKNOWN = ["refiner", "chroma"]

test.each(Object.entries(PICTURES))("a %s file is known by its tensors in both formats", (name, tensors) => {
  const want = (UNKNOWN.includes(name) ? "other" : name) as never
  expect(pictureArchitectureIn(safetensorsHeader(tensors))).toBe(want)
  expect(pictureArchitectureIn(ggufHeader(tensors))).toBe(want)
})

test("a header that is cut off or broken says nothing", () => {
  const whole = safetensorsHeader(PICTURES.sdxl)
  const unread = [
    whole.subarray(0, whole.length - 1),
    ggufHeader(PICTURES.sdxl).subarray(0, 100),
    whole.subarray(0, 4),
    Buffer.concat([whole.subarray(0, 8), Buffer.alloc(whole.length - 8, "x")])
  ]
  for (const start of unread) expect(pictureArchitectureIn(start)).toBeUndefined()
})

const textInput = (block: number) =>
  `model.diffusion_model.input_blocks.${block}.1.transformer_blocks.0.attn2.to_k.weight`

test("another model's header, or one whose parts read text of different widths, names no family", () => {
  const others = [
    safetensorsHeader({ [textInput(1)]: [320, 768], [textInput(2)]: [320, 2048] }),
    safetensorsHeader({ "model.layers.0.self_attn.q_proj.weight": [2048, 2048] }),
    safetensorsHeader({ "lora_unet_input_blocks_4_1_attn2_to_k.lora_down.weight": [64, 2048] })
  ]
  for (const start of others) expect(pictureArchitectureIn(start)).toBe("other")
})

test("long names in a header are read quickly", () => {
  const long = "input_blocks.".repeat(300_000) + "attn2.to_k.weight"
  const start = safetensorsHeader({ [`${long}s`]: [320, 768], [textInput(1)]: [320, 768] })
  expect(start.length).toBeWithin(3_900_000, PICTURE_HEADER_BYTES)
  const before = performance.now()
  expect(pictureArchitectureIn(start)).toBe("sd1")
  expect(performance.now() - before).toBeLessThan(2000)
})

test.skipIf(process.platform === "win32")("a named pipe is not waited for", async () => {
  const path = join(tempDir(), "m.safetensors")
  expect(await Bun.spawn(["mkfifo", path]).exited).toBe(0)
  const read = `import { pictureArchitectureOf } from "${join(REPO, "src/models/pictureFamily.ts")}"
    process.exit(pictureArchitectureOf(process.argv[1]) === undefined ? 0 : 1)`
  // In a process of its own, since a read that waits can't be given up here.
  const reader = Bun.spawn([process.execPath, "-e", read, path], { timeout: 10_000, stderr: "inherit" })
  expect(await reader.exited).toBe(0)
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
