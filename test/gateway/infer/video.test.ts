// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { crc32, deflateSync } from "node:zlib"
import { builtInCatalog } from "../../../src/catalog/catalog.ts"
import {
  projectVideoJob,
  qualifiedVideoInput,
  validateVideoCreate,
  videoProfileMismatchMessage
} from "../../../src/gateway/infer/videoContract.ts"
import { validVideoInput } from "../../../src/gateway/infer/videoInput.ts"
import { type AdmissionDiagnostics, admissionError } from "../../../src/memory/admission.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import { NotInstalledError } from "../../../src/runtime/errors.ts"
import { videoError } from "../../../src/video/errors.ts"
import type { Job } from "../../../src/video/jobs.ts"

/** A blank 8-bit RGB PNG. */
const png = (width: number, height: number): string => {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data])
    const frame = Buffer.alloc(body.length + 8)
    frame.writeUInt32BE(data.length)
    body.copy(frame, 4)
    frame.writeUInt32BE(crc32(body), body.length + 4)
    return frame
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(new Uint8Array((width * 3 + 1) * height))),
    chunk("IEND", new Uint8Array(0))
  ]).toString("base64")
}

/** Silent mono PCM16. */
const wav = (samples: number, rate = 16_000): string => {
  const b = Buffer.alloc(44 + samples * 2)
  b.write("RIFF", 0)
  b.writeUInt32LE(b.length - 8, 4)
  b.write("WAVEfmt ", 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write("data", 36)
  b.writeUInt32LE(samples * 2, 40)
  return b.toString("base64")
}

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
  test.each([
    ["plain", {}],
    ["a negative prompt", { negative_prompt: "blurry" }]
  ])("accepts %s", (_name, change) => {
    expect(validateVideoCreate({ ...request, ...change }).ok()).toBe(true)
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
  const speech = { ...canvas, kind: "speech", portrait: still, audio: { format: "wav", data: wav(32_000) } }
  const audio = (data: string) => ({ ...speech, audio: { format: "wav", data } })

  test.each<[string, Record<string, unknown>, boolean]>([
    ["text", text, true],
    ["text with every option", { ...text, ...canvas, seed: 42, outputFormat: "avi", generation }, true],
    ["an unknown sampler", { ...text, generation: { ...generation, sampler: "dpm" } }, false],
    ["too many frames", { ...text, videoFrames: 4098 }, false],
    ["image", image, true],
    ["an image of another size", { ...image, width: 64 }, false],
    ["non-canonical base64", { ...image, image: { format: "png", data: still.data + "\n" } }, false],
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
  const talking = { model: "wan2.2-s2v-14b-fp8", width: 480, height: 640, frames: 33 }
  const common = { prompt: "a lighthouse", fps: 16, input: { kind: "text" } }
  const qualify = (change: object) => {
    const body = { ...common, ...change } as Record<string, unknown>
    expect(validateVideoCreate(body).ok()).toBe(true)
    const spec = builtInCatalog().byId(String(body["model"]))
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
    ["a data URL reference", { input_reference: "data:image/png;base64," + still }, imageInput]
  ])("accepts %s", (_name, change, want) => {
    expect(qualify({ ...fast, ...change })).toEqual(want)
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
    expect(qualify(talking)).toBe(
      "This local video model accepts exactly 480x640 (width x height), 33 frames at 16 fps; " +
        'got 480x640, 33 frames at 16 fps. It also requires input.kind "speech".'
    )
    const portrait = { format: "png", data: png(480, 640) }
    const audio = { format: "wav", data: wav(16_000) }
    expect(qualify({ ...talking, input: { kind: "speech", portrait, audio } })).toMatchObject({
      kind: "speech",
      videoFrames: 33,
      portrait,
      audio,
      generation: { sampler: "euler", scheduler: "discrete", steps: 20, cfgScale: 6, flowShift: 3 }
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

  const gib = (f: number) => Math.trunc(f * GIB)
  const diagnostics = (requested: number, effectiveAvailable: number, reserve: number): AdmissionDiagnostics => ({
    requested,
    effectiveAvailable,
    reserve,
    measuredAvailable: -1,
    pending: -1,
    capturedAt: 0,
    measuredPressure: "",
    safetyState: "",
    recoverySamples: 0,
    confidence: ""
  })
  const system = { poolId: "system" }
  const otherApps =
    "LocalBase has nothing loaded, so other apps are using this memory. Close other apps, then try again."

  test.each<[string, Error, string, string | null]>([
    ["any other failure", videoError("boom"), "video_generation_failed", null],
    [
      "memory pressure",
      admissionError({ ...system, reason: "memory-pressure" }),
      "insufficient_memory",
      "This computer is under memory pressure, so video generation wasn't started. " + otherApps
    ],
    [
      "no measurement",
      admissionError({ ...system, reason: "measurement-unavailable" }),
      "insufficient_memory",
      "Available memory could not be measured reliably, so the video runtime was not started. Retry shortly."
    ],
    [
      "system memory",
      admissionError({ ...system, reason: "system-memory", diagnostics: diagnostics(gib(12), gib(15), gib(9.6)) }),
      "insufficient_memory",
      "Not enough free memory to start video generation: it needs 12.0 GiB, and 5.4 GiB is free after keeping " +
        "9.6 GiB for your computer. " +
        otherApps
    ],
    [
      "system memory without figures",
      admissionError({ ...system, reason: "system-memory", diagnostics: diagnostics(-1, -1, gib(9.6)) }),
      "insufficient_memory",
      "Not enough free memory to start video generation. " + otherApps
    ],
    [
      "accelerator memory",
      admissionError({ ...system, reason: "accelerator-memory", diagnostics: diagnostics(gib(30), gib(20), gib(2)) }),
      "insufficient_memory",
      "Not enough free accelerator (GPU) memory to start the video runtime: it needs 30.0 GiB but only 18.0 GiB " +
        "is usable after the safety reserve. Free memory from a loaded model or close other apps, then try again."
    ],
    [
      "the GPU working set",
      admissionError({
        reason: "accelerator-memory",
        poolId: "gpu-working-set",
        requestedBytes: gib(50),
        availableBytes: gib(48),
        diagnostics: diagnostics(gib(20), -1, -1)
      }),
      "insufficient_memory",
      "Not enough GPU working set to start the video runtime alongside the models already loaded: it needs " +
        "20.0 GiB, other loaded models use 30.0 GiB, and the GPU working-set limit is 48.0 GiB. Free memory from " +
        "a loaded model, then try again."
    ],
    [
      "a model that is not installed",
      new NotInstalledError({ modelId: "wan2.1-t2v-1.3b-q8_0" }),
      "model_install_consent_required",
      'Model "wan2.1-t2v-1.3b-q8_0" is not installed. Install it with ' +
        '"local-base models install wan2.1-t2v-1.3b-q8_0" or restart serve with --install-missing.'
    ]
  ])("failed: %s", (_name, failure, code, message) => {
    expect(project({ state: "failed", ...done, failure })).toEqual({
      ...head,
      status: "failed",
      completed_at: 1_760_000_042,
      error: message === null ? { code } : { code, message }
    })
  })
})
