// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What an image or speech backend is told, and what is read back out of its files. */
import { describe, expect, test } from "bun:test"
import { annotateImageSeeds, imageSeedFromPNG } from "../../../src/gateway/infer/imageseed.ts"
import { promptWithTuning } from "../../../src/gateway/infer/images.ts"
import { relayUpstreamError } from "../../../src/gateway/infer/relay.ts"
import { wavSamples } from "../../../src/gateway/infer/speech.ts"
import { png, wav } from "./files.ts"

test.each([
  [{}, undefined, "a cat"],
  [
    { negativePrompt: 'blur <b> & "q"', seed: 42, steps: 6, cfgScale: 7.5, strength: 0.25 },
    { path: "/m/lora.safetensors", multiplier: 0.8 },
    'a cat <sd_cpp_extra_args>{"lora":[{"path":"/m/lora.safetensors","multiplier":0.8,"is_high_noise":false}],"negative_prompt":"blur <b> & \\"q\\"","seed":42,"strength":0.25,"sample_params":{"sample_steps":6,"guidance":{"txt_cfg":7.5}}}</sd_cpp_extra_args>'
  ],
  [{ seed: 0 }, undefined, 'a cat <sd_cpp_extra_args>{"seed":0}</sd_cpp_extra_args>']
])("image tuning %j goes into the prompt", (tuning, lora, want) => {
  expect(promptWithTuning("a cat", { negativePrompt: "", ...tuning }, lora)).toBe(want)
})

const samples = new Uint8Array([1, 2, 3, 4])
test.each<[string, Uint8Array, Uint8Array | undefined]>([
  ["of a WAV", wav({ rate: 24_000, data: samples }), samples],
  ["after an odd-sized chunk", wav({ rate: 24_000, data: samples, before: ["C2PA", Buffer.from("abc")] }), samples],
  ["at another rate", wav({ rate: 22_050, data: samples }), undefined],
  ["of half a header", Buffer.from("RIFF"), undefined],
  ["of a WAV with none", wav({ rate: 24_000 }), undefined]
])("speech samples %s", (_, file, want) => {
  expect(wavSamples(file)).toEqual(want)
})

describe("an image's seed", () => {
  /** What sd-server wrote (the 2026-11-01 run on the pinned build), shortened. */
  const PARAMETERS =
    "a red apple on a table \nSteps: 4, CFG scale: 7.000000, Guidance: 3.500000, Eta: inf, Seed: 43, Size: 256x256, " +
    'Model: DreamShaper_8_pruned.safetensors, RNG: cuda, Sampler: NONE, Version: stable-diffusion.cpp, SDCPP: {"seed":43}'
  const holding = (...text: Array<readonly [string, string]>) => png(1, 1, { text })
  const made = holding(["parameters", PARAMETERS])
  const JPEG = Buffer.from("\xff\xd8\xff\xe0 jpeg", "latin1")

  test.each<[string, Uint8Array, number | undefined]>([
    ["what sd-server wrote", made, 43],
    ["not what the prompt says", holding(["parameters", "draw Seed: 99, Size: 1x1 on a sign\n" + PARAMETERS]), 43],
    ["found after other text", holding(["Software", "x"], ["parameters", PARAMETERS]), 43],
    ["unknown without parameters", holding(["Software", "Seed: 7, Size: 1x1"]), undefined],
    ["unknown when they have none", holding(["parameters", "a prompt"]), undefined],
    ["unknown in a JPEG", JPEG, undefined],
    ["unknown in half a file", made.subarray(0, 40), undefined],
    ["unknown in nothing", new Uint8Array(0), undefined]
  ])("is %s", (_, file, seed) => {
    expect(imageSeedFromPNG(file)).toBe(seed)
  })

  test("is the file's, or else the one asked for, counted up", () => {
    const seeds = (images: Array<Uint8Array>, asked: number | undefined) => {
      const answer = { data: images.map((b) => ({ b64_json: Buffer.from(b).toString("base64") })) }
      annotateImageSeeds(answer, asked)
      return answer.data.map((d) => (d as { seed?: number }).seed)
    }
    expect(seeds([made], 7)).toEqual([43])
    expect(seeds([JPEG, JPEG], 7)).toEqual([7, 8])
    expect(seeds([JPEG], undefined)).toEqual([undefined])
    annotateImageSeeds({ data: ["not an object"] }, 7)
  })
})

test.each([`{"error":"x"}`, `[]`, `not json`])("a backend's error of %s becomes a 502", (body) => {
  expect(relayUpstreamError(500, body, "chat").answer.status).toBe(502)
})

test.each([
  [500, "server_error"],
  [400, "invalid_request_error"]
])("a batch overflow sent as %i %s is a context_length_exceeded", (status, type) => {
  const message =
    "input (902 tokens) is too large to process. increase the physical batch size (current batch size: 512)"
  const relayed = relayUpstreamError(status, JSON.stringify({ error: { code: status, message, type } }), "embeddings")
  expect([relayed.answer.status, relayed.source]).toEqual([400, "context_length_exceeded"])
})
