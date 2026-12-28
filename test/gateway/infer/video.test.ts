// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Video requests: what they may ask for, what each model takes, and how a job is told. */
import { describe, expect, test } from "bun:test"
import { builtInCatalog } from "../../../src/catalog/catalog.ts"
import {
  projectVideoJob,
  qualifiedVideoInput,
  validateVideoCreate,
  videoProfileMismatchMessage
} from "../../../src/gateway/infer/videoContract.ts"
import { validVideoInput } from "../../../src/gateway/infer/videoInput.ts"
import { admissionError } from "../../../src/memory/admission.ts"
import { videoError } from "../../../src/video/errors.ts"
import type { Job } from "../../../src/video/jobs.ts"
import * as files from "./files.ts"

const base64 = (file: Uint8Array) => Buffer.from(file).toString("base64")
const png = (width: number, height: number, o?: files.PNGOptions) => base64(files.png(width, height, o))
const wav = (samples: number, rate = 16_000) => base64(files.wav({ rate, data: new Uint8Array(samples * 2) }))

const request = {
  model: "wan2.1-t2v-1.3b-q8_0",
  prompt: "a red fox",
  width: 320,
  height: 320,
  frames: 33,
  fps: 16,
  input: { kind: "text" }
}

describe("create request", () => {
  test("accepts the optional fields", () => {
    expect(validateVideoCreate({ ...request, negative_prompt: "blurry" }).ok()).toBe(true)
  })

  test.each([
    [{ model: undefined }, "model: Invalid input: expected string, received undefined"],
    [{ model: "" }, "model: Too small: expected string to have >=1 characters"],
    [{ prompt: "" }, "prompt: Too small: expected string to have >=1 characters"],
    [{ prompt: "x".repeat(16_385) }, "prompt: Too big: expected string to have <=16384 characters"],
    [{ width: "320" }, "width: Invalid input: expected number, received string"],
    [{ height: 320.5 }, "height: Invalid input: expected int, received number"],
    [{ frames: 0 }, "frames: Too small: expected number to be >0"],
    [{ fps: -1 }, "fps: Too small: expected number to be >0"],
    [{ seconds: 4 }, ': Unrecognized key: "seconds"'],
    [{ seconds: 4, size: "1x1" }, ': Unrecognized keys: "seconds", "size"'],
    [{ input: undefined }, "input: Invalid input: expected object, received undefined"],
    [{ input: { kind: "audio" } }, "input.kind: Invalid discriminator value. Expected 'text' | 'speech' | 'image'"],
    [{ input: { kind: "text", image: "x" } }, 'input: Unrecognized key: "image"'],
    [{ input: { kind: "image" } }, "input.image: Invalid input: expected object, received undefined"],
    [
      { input: { kind: "image", image: { format: "jpeg", data: "abcd" } } },
      'input.image.format: Invalid input: expected "png"'
    ],
    [
      { input: { kind: "image", image: { format: "png", data: "abcd" } }, input_reference: "abcd" },
      "input_reference: input_reference can only be combined with input.kind=text."
    ],
    [
      { input_reference: "x".repeat(6_000_001) },
      "input_reference: Too big: expected string to have <=6000000 characters"
    ]
  ])("refusal %#: %j", (change, issue) => {
    const body = JSON.parse(JSON.stringify({ ...request, ...change }))
    expect(validateVideoCreate(body).message()).toBe("Validation failed: " + issue)
  })

  test.each([
    ["video", "string"],
    [null, "null"],
    [[], "array"]
  ])("a body of %j is refused", (body, kind) => {
    expect(validateVideoCreate(body).message()).toBe(
      "Validation failed: : Invalid input: expected object, received " + kind
    )
  })
})

describe("native input", () => {
  const generation = { sampler: "euler", scheduler: "discrete", steps: 20, cfgScale: 6, flowShift: 3 }
  const text = { kind: "text", prompt: "p" }
  const canvas = { prompt: "p", width: 32, height: 48, videoFrames: 32, fps: 16 }
  const still = { format: "png", data: png(32, 48) }
  const image = { ...canvas, kind: "image", image: still }
  const withImage = (data: string) => ({ ...image, image: { format: "png", data } })
  const speech = { ...canvas, kind: "speech", portrait: still, audio: { format: "wav", data: wav(32_000) } }
  const audio = (data: string) => ({ ...speech, audio: { format: "wav", data } })

  test.each<[string, Record<string, unknown>, boolean]>([
    ["text", text, true],
    ["text with every option", { ...text, ...canvas, seed: 42, outputFormat: "avi", generation }, true],
    ["an unknown sampler", { ...text, generation: { ...generation, sampler: "dpm" } }, false],
    ["too many frames", { ...text, videoFrames: 4098 }, false],
    ["image", image, true],
    ["an image of another size", { ...image, width: 64 }, false],
    ["non-canonical base64", withImage(still.data + "\n"), false],
    ["an image with more rows than it says", withImage(png(32, 48, { rows: 49 })), false],
    ["an image with fewer", withImage(png(32, 48, { rows: 47 })), false],
    ["an image with something after it", withImage(png(32, 48, { after: new Uint8Array(12) })), false],
    ["an image without a canvas", { kind: "image", prompt: "p", image: still }, false],
    ["speech", speech, true],
    ["audio longer than the video", audio(wav(32_001)), false],
    ["a sample rate that is too low", audio(wav(100, 4000)), false],
    ["audio that is not WAV", audio(still.data), false],
    ["a portrait of another size", { ...speech, height: 32 }, false]
  ])("%s", (_name, input, valid) => {
    expect(validVideoInput(input)).toBe(valid)
  })
})

describe("qualification", () => {
  const fast = { model: "fastwan2.2-ti2v-5b-q6_k", width: 480, height: 832, frames: 81 }
  const fastSpec = builtInCatalog().byId(fast.model)!
  const talkingSpec = {
    ...fastSpec,
    modelId: "speech-to-video",
    videoRuntime: { ...fastSpec.videoRuntime!, mode: "s2v" }
  }
  const talking = { ...fast, model: talkingSpec.modelId }
  const common = { prompt: "a lighthouse", fps: 16, input: { kind: "text" } }
  const qualify = (change: object) => {
    const body = { ...common, ...change } as Record<string, unknown>
    expect(validateVideoCreate(body).ok()).toBe(true)
    const spec = [fastSpec, talkingSpec].find((s) => s.modelId === body["model"])
    const input = qualifiedVideoInput(body, spec)
    return input === undefined ? videoProfileMismatchMessage(body, spec) : JSON.parse(JSON.stringify(input))
  }
  const still = png(480, 832)
  const native = {
    prompt: "a lighthouse",
    width: 480,
    height: 832,
    videoFrames: 81,
    fps: 16,
    seed: 42,
    outputFormat: "avi",
    generation: { sampler: "euler", scheduler: "lcm", steps: 3, cfgScale: 1, flowShift: 3 }
  }
  const imageInput = { ...native, kind: "image", image: { format: "png", data: still } }

  test.each([
    ["text", {}, { ...native, kind: "text" }],
    ["a negative prompt", { negative_prompt: "noise" }, { ...native, kind: "text", negativePrompt: "noise" }],
    ["an image input", { input: { kind: "image", image: { format: "png", data: still } } }, imageInput],
    ["a PNG reference", { input_reference: still }, imageInput],
    ["a seed instead of the model's own", { seed: 0 }, { ...native, kind: "text", seed: 0 }],
    ["a data URL reference", { input_reference: "data:image/png;base64," + still }, imageInput]
  ])("accepts %s", (_name, change, want) => {
    expect(qualify({ ...fast, ...change })).toEqual(want)
  })

  test.each([-1, 1.5, 2 ** 31, "7", NaN])("refuses %p as a seed", (seed) => {
    const issues = validateVideoCreate({ ...common, ...fast, seed })
    expect(issues.ok()).toBe(false)
  })

  const only = "This local video model accepts exactly 480x832 (width x height), 81 frames at 16 fps; got "
  test.each([
    [{ width: 496 }, "496x832, 81 frames at 16 fps."],
    [{ frames: 80 }, "480x832, 80 frames at 16 fps."],
    [{ fps: 24 }, "480x832, 81 frames at 24 fps."],
    [{ input_reference: png(16, 24) }, "image 16x24, 81 frames at 16 fps."],
    [
      { input: { kind: "speech", portrait: { format: "png", data: still }, audio: { format: "wav", data: wav(1) } } },
      "480x832, 81 frames at 16 fps. It accepts text input or a PNG input_reference."
    ]
  ])("mismatch %#", (change, got) => {
    expect(qualify({ ...fast, ...change })).toBe(only + got)
  })

  test("a speech model requires speech input", () => {
    expect(qualify(talking)).toBe(only + '480x832, 81 frames at 16 fps. It also requires input.kind "speech".')
    const portrait = { format: "png", data: still }
    const audio = { format: "wav", data: wav(16_000) }
    expect(qualify({ ...talking, input: { kind: "speech", portrait, audio } })).toMatchObject({
      kind: "speech",
      videoFrames: 81,
      portrait,
      audio,
      generation: native.generation
    })
  })
})

describe("job projection", () => {
  const id = "6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab"
  const base: Job = {
    id,
    state: "queued",
    createdAt: 1_760_000_000_123,
    terminalAt: undefined,
    artifact: undefined,
    failure: undefined,
    reason: ""
  }
  const head = { object: "localbase.video.job", id, created_at: 1_760_000_000 }
  const done = { terminalAt: 1_760_000_042_999 }
  const project = (job: Partial<Job>) => JSON.parse(JSON.stringify(projectVideoJob({ ...base, ...job })))

  test.each(["queued", "in_progress"] as const)("%s", (state) => {
    expect(project({ state })).toEqual({ ...head, status: state })
  })

  test("completed", () => {
    const artifact = { bytes: 123_456, mimeType: "video/mp4", format: "mp4", fps: 16, frames: 33 } as const
    expect(project({ state: "completed", ...done, artifact })).toEqual({
      ...head,
      status: "completed",
      completed_at: 1_760_000_042,
      content_type: "video/mp4",
      bytes: 123_456,
      fps: 16,
      frames: 33
    })
  })

  test.each(["backend", "cancelled", "deadline", "shutdown"])("cancelled: %s", (reason) => {
    expect(project({ state: "cancelled", ...done, reason })).toEqual({
      ...head,
      status: "cancelled",
      completed_at: 1_760_000_042,
      cancellation_reason: reason
    })
  })

  test.each<[string, Error, string, string | undefined]>([
    ["any other failure", videoError("boom"), "video_generation_failed", undefined],
    [
      "too little memory",
      admissionError({ poolId: "system", reason: "memory-pressure" }),
      "insufficient_memory",
      "This computer is under memory pressure, so video generation wasn't started. LocalBase has nothing loaded, " +
        "so other apps are using this memory. Close other apps, then try again."
    ]
  ])("failed: %s", (_, failure, code, message) => {
    expect(project({ state: "failed", ...done, failure })).toEqual({
      ...head,
      status: "failed",
      completed_at: 1_760_000_042,
      error: { code, ...(message === undefined ? {} : { message }) }
    })
  })
})
