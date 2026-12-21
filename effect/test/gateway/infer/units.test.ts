// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/gateway/infer gateway_test.go, video_status_test.go, validation_limits_test.go,
// imagecheck_test.go, studio_api_test.go and parsers_fuzz_test.go (its seeds).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { crc32 } from "node:zlib"
import { validateJPEG, validatePNG } from "../../../src/mediacheck/imagecheck.ts"
import { anchorPattern } from "../../../src/gateway/infer/chat.ts"
import { annotateImageSeeds, imageSeedFromPNG } from "../../../src/gateway/infer/imageseed.ts"
import { promptWithTuning } from "../../../src/gateway/infer/images.ts"
import { validateSpeech, wavSamples } from "../../../src/gateway/infer/speech.ts"
import { relaySSE, SSE_EVENT_LIMIT } from "../../../src/gateway/infer/sse.ts"
import {
  Checker,
  MAX_LISTED_KEYS,
  MAX_PATH_KEY,
  MAX_VALIDATION_ISSUES,
  validateChat,
  validateDecision,
  validateEmbeddings,
  validateImageGeneration
} from "../../../src/gateway/infer/validate.ts"
import { validateVideoCreate, videoJobStatus } from "../../../src/gateway/infer/videoContract.ts"
import { decodeCanonicalBase64 } from "../../../src/gateway/infer/videoInput.ts"

test("anchorPattern", () => {
  const cases: Record<string, string> = { a: "^a$", "^a$": "^a$", "a|b": "^(?:a|b)$", "a\\$": "^a\\$$", "^a": "^a$" }
  for (const [input, want] of Object.entries(cases)) expect(anchorPattern(input)).toBe(want)
})

// A finished job counts in usage under the status of how it ended.
test("a video job counts by how it ended", () => {
  expect(videoJobStatus("completed")).toBe(200)
  expect(videoJobStatus("failed")).toBe(500)
  expect(videoJobStatus("cancelled")).toBe(499)
})

describe("validation limits", () => {
  // A request with too many problems is as refused as one with a few.
  test("too many problems is still a refusal", () => {
    const c = new Checker()
    for (let i = 0; i < MAX_VALIDATION_ISSUES * 2; i++) c.fail("p", String(i))
    expect(c.ok()).toBe(false)
    expect(c.issues.length).toBe(MAX_VALIDATION_ISSUES)
  })

  // Clients can see these, and the documents state them.
  test("the limits are the stated ones", () => {
    expect([MAX_VALIDATION_ISSUES, MAX_PATH_KEY, MAX_LISTED_KEYS]).toEqual([100, 64, 20])
  })
})

// promptWithTuning matches TS promptWithImageTuning output exactly (strings recorded from the TS function).
test("promptWithTuning", () => {
  const none = { negativePrompt: "" }
  expect(promptWithTuning("a cat", none, undefined)).toBe("a cat")
  expect(
    promptWithTuning(
      "a cat",
      { negativePrompt: 'blur <b> & "q"', seed: 42, steps: 6, cfgScale: 7.5, strength: 0.25 },
      { path: "/m/lora.safetensors", multiplier: 0.8 }
    )
  ).toBe(
    'a cat <sd_cpp_extra_args>{"lora":[{"path":"/m/lora.safetensors","multiplier":0.8,"is_high_noise":false}],"negative_prompt":"blur <b> & \\"q\\"","seed":42,"strength":0.25,"sample_params":{"sample_steps":6,"guidance":{"txt_cfg":7.5}}}</sd_cpp_extra_args>'
  )
  expect(promptWithTuning("x", { ...none, cfgScale: 1e21, seed: 0 }, undefined)).toBe(
    'x <sd_cpp_extra_args>{"seed":0,"sample_params":{"guidance":{"txt_cfg":1e+21}}}</sd_cpp_extra_args>'
  )
  expect(promptWithTuning("x", { ...none, steps: 3 }, undefined)).toBe(
    'x <sd_cpp_extra_args>{"sample_params":{"sample_steps":3}}</sd_cpp_extra_args>'
  )
})

test("wavSamples", () => {
  const wav = (rate: number, ...chunks: Array<Uint8Array>) => {
    const parts: Array<Uint8Array> = [new TextEncoder().encode("RIFF\x00\x00\x00\x00WAVE")]
    const fmt = new Uint8Array(16)
    const dv = new DataView(fmt.buffer)
    dv.setUint16(0, 1, true)
    dv.setUint16(2, 1, true)
    dv.setUint32(4, rate, true)
    dv.setUint16(14, 16, true)
    const chunk = (id: string, data: Uint8Array) => {
      const head = new Uint8Array(8)
      head.set(new TextEncoder().encode(id))
      new DataView(head.buffer).setUint32(4, data.length, true)
      parts.push(head, data)
      if (data.length % 2 === 1) parts.push(new Uint8Array([0]))
    }
    chunk("fmt ", fmt)
    for (const c of chunks) chunk(new TextDecoder().decode(c.subarray(0, 4)), c.subarray(4))
    return new Uint8Array(Buffer.concat(parts))
  }
  const samples = new Uint8Array([1, 2, 3, 4])
  const data = new Uint8Array([...new TextEncoder().encode("data"), ...samples])
  // A C2PA manifest chunk (odd-sized, padded) before the samples is skipped.
  expect(wavSamples(wav(24000, new TextEncoder().encode("C2PAabc"), data))).toEqual(samples)
  expect(wavSamples(wav(22050, data))).toBeUndefined()
  expect(wavSamples(new TextEncoder().encode("RIFF"))).toBeUndefined()
  expect(wavSamples(wav(24000))).toBeUndefined()
})

/** A PNG holding the given text chunks before its image data, in the layout sd-server writes. */
const pngWith = (...chunks: Array<readonly [string, string]>): Uint8Array => {
  const parts: Array<Uint8Array> = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]
  const add = (kind: string, data: Uint8Array) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(kind, "latin1"), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    parts.push(len, body, crc)
  }
  add("IHDR", new Uint8Array(13))
  for (const [k, v] of chunks) add("tEXt", Buffer.from(k + "\x00" + v, "latin1"))
  add("IDAT", Buffer.from("x"))
  add("IEND", new Uint8Array(0))
  return new Uint8Array(Buffer.concat(parts))
}

// Real sd-server text (the 2026-11-01 run on the pinned build), shortened.
const SD_PARAMETERS =
  "a red apple on a table \nSteps: 4, CFG scale: 7.000000, Guidance: 3.500000, Eta: inf, Seed: 43, Size: 256x256, " +
  'Model: DreamShaper_8_pruned.safetensors, RNG: cuda, Sampler: NONE, Version: stable-diffusion.cpp, SDCPP: {"seed":43}'

describe("image seeds", () => {
  test("imageSeedFromPNG", () => {
    const cases: Record<string, readonly [Uint8Array, number | undefined]> = {
      "sd-server": [pngWith(["parameters", SD_PARAMETERS]), 43],
      // The prompt comes first, so text in it cannot pose as the seed.
      "prompt says otherwise": [pngWith(["parameters", "draw Seed: 99, Size: 1x1 on a sign\n" + SD_PARAMETERS]), 43],
      "other text first": [pngWith(["Software", "x"], ["parameters", SD_PARAMETERS]), 43],
      "no parameters": [pngWith(["Software", "Seed: 7, Size: 1x1"]), undefined],
      "no seed in them": [pngWith(["parameters", "a prompt"]), undefined],
      "not a PNG": [Buffer.from("\xff\xd8\xff\xe0 jpeg", "latin1"), undefined],
      "cut short": [pngWith(["parameters", SD_PARAMETERS]).subarray(0, 40), undefined],
      empty: [new Uint8Array(0), undefined]
    }
    for (const [name, [png, seed]] of Object.entries(cases)) expect([name, imageSeedFromPNG(png)]).toEqual([name, seed])
  })

  // The file wins; a JPEG falls back to the requested seed + i; with neither, the field stays out.
  test("annotateImageSeeds", () => {
    const enc = (b: Uint8Array) => Buffer.from(b).toString("base64")
    const jpeg = enc(Buffer.from("\xff\xd8\xff\xe0 jpeg", "latin1"))
    const response = (...images: Array<string>) => ({ data: images.map((b64_json) => ({ b64_json })) })
    const seeds = (o: { data: Array<Record<string, unknown>> }) => o.data.map((d) => d["seed"])
    let o = response(enc(pngWith(["parameters", SD_PARAMETERS])))
    annotateImageSeeds(o, 7)
    expect(seeds(o)).toEqual([43])
    o = response(jpeg, jpeg)
    annotateImageSeeds(o, 7)
    expect(seeds(o)).toEqual([7, 8])
    o = response(jpeg)
    annotateImageSeeds(o, undefined)
    expect(seeds(o)).toEqual([undefined])
    annotateImageSeeds({ data: ["not an object"] }, 7) // no throw
  })
})

// parsers_fuzz_test.go's seeds: what a caller or a backend can send never throws in what reads it first.
describe("parser seeds", () => {
  test("validators", () => {
    for (const seed of [
      `{}`,
      `null`,
      `[]`,
      `1`,
      `{"model":""}`,
      `{"model":"m","messages":[{"role":"user","content":"x"}]}`,
      `{"model":"m","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}}]}]}`,
      `{"model":"m","messages":[{"role":"assistant","tool_calls":[{"id":"a","type":"function","function":{"name":"n","arguments":"{}"}}]}]}`,
      `{"model":"m","messages":[1,null,[],{}],"stop":[1],"logit_bias":{"a":"b"},"tools":[1,{"type":"function"}],"tool_choice":{"type":"function","function":{"name":"n"}}}`,
      `{"model":"m","messages":[],"response_format":{"type":"json_schema","json_schema":{"name":"a","schema":{"type":"object"}}}}`,
      `{"model":"m","questions":{"q":{"type":"score","criteria":[1,2]},"r":{"type":"choice","criteria":{"":1}},"s":{"type":"noul","criteria":{"x":1}}},"files":[1]}`,
      `{"model":"m","input":[[1],["a"],1]}`,
      `{"model":"m","prompt":"x","n":1,"size":"1x1"}`
    ]) {
      const v: unknown = JSON.parse(seed)
      validateVideoCreate(v)
      if (typeof v !== "object" || v === null || Array.isArray(v)) continue
      const req = v as Record<string, unknown> // an object, checked above
      for (const c of [
        validateChat(req),
        validateEmbeddings(req),
        validateDecision(req),
        validateImageGeneration(req)
      ]) {
        if (!c.ok()) expect(c.error().status).toBe(400)
      }
    }
  })

  test("validateSpeech", () => {
    for (const seed of [
      `{}`,
      `null`,
      `[]`,
      `{"model":"m","input":"x","voice":"v","speed":1,"instructions":"y","z":1}`,
      `{"input":1}`
    ]) {
      validateSpeech(seed)
    }
  })

  test("image checks", () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
      "base64"
    )
    for (const data of [
      new Uint8Array(png),
      new Uint8Array(0),
      new Uint8Array(Buffer.from("\x89PNG\r\n\x1a\n", "latin1")),
      new Uint8Array([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00,
        0x03, 0x11, 0x00, 0xff, 0xd9
      ]),
      new Uint8Array([0xff, 0xd8])
    ]) {
      validatePNG(data)
      validateJPEG(data)
      decodeCanonicalBase64(Buffer.from(data).toString("latin1"))
    }
  })

  // A backend is trusted to start and not trusted to be well-formed: its stream goes through this.
  test("relay stream", async () => {
    for (const seed of [
      "",
      "data: [DONE]\n\n",
      "data: {}\n\n",
      "data: not json\n\n",
      ": comment\n\n",
      'event: x\ndata: {"a":1}\n\n',
      'data: {"choices":[{"delta":{"content":"a","reasoning_content":"b"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1}}\n\ndata: [DONE]\n\n',
      'data: {"choices":[1,null,{"delta":1}]}\n\n',
      'data: {"error":{"message":"x"}}\n\n',
      'data: {"model":1,"choices":{}}\n\n'
    ]) {
      let sent = false
      const read = Effect.sync(() => {
        if (sent) return undefined
        sent = true
        return new TextEncoder().encode(seed)
      })
      const r = await Effect.runPromise(
        relaySSE(read, () => Effect.succeed(true), {
          modelId: "m",
          observe: () => {},
          interrupted: () => false,
          eventLimit: SSE_EVENT_LIMIT,
          idleLimitMs: 300_000
        })
      )
      expect(["completed", "error", "cancelled"]).toContain(r.outcome)
    }
  })
})
