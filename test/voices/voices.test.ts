// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reference voices: their audio, their names, and the store that keeps them with consent. */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as Voices from "../../src/voices/voices.ts"
import { failureOf, openStore, run, sha256 } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

/** How a recorded WAV was made. */
interface Recipe {
  readonly case?: string
  readonly tag?: number
  readonly channels?: number
  readonly rate?: number
  readonly bits?: number
  readonly frames?: number
  readonly seed?: number
  readonly amp?: number
  readonly extensible?: boolean
  readonly blockAlign?: number
  readonly silent?: boolean
  readonly nanAt?: number
  readonly noFmt?: boolean
  readonly noData?: boolean
  readonly dupFmt?: boolean
  readonly dupData?: boolean
  readonly preChunks?: ReadonlyArray<{ readonly id: string; readonly size: number }>
  readonly truncate?: number
  readonly raw?: string
}

const FLOAT = 3
const EXTENSIBLE = 0xfffe

/** The recipe's WAV; the same recipe always gives the same bytes. */
const wavOf = (recipe: Recipe): Uint8Array => {
  if (recipe.raw !== undefined) return Buffer.from(recipe.raw, "base64")
  const { tag = 1, channels = 1, rate = 16_000, bits = 16, seed = 1, amp = 0.5, silent = false } = recipe
  const { frames = rate * 4, blockAlign = Math.floor((channels * bits) / 8) } = recipe
  const sampleBytes = Math.floor((bits + 7) / 8)
  let state = seed >>> 0
  const random = () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0)

  const u16 = (...values: ReadonlyArray<number>) => Buffer.from(new Uint16Array(values).buffer)
  const u32 = (...values: ReadonlyArray<number>) => Buffer.from(new Uint32Array(values).buffer)
  const chunk = (id: string, body: Uint8Array, size = body.length) =>
    Buffer.concat([Buffer.from(id), u32(size), body, new Uint8Array(size % 2)])

  const byteRate = recipe.blockAlign === undefined ? Math.floor((rate * channels * bits) / 8) : rate * blockAlign
  const extension = Buffer.concat([u16(22, bits), u32(0), u16(tag), new Uint8Array(14)])
  const format = Buffer.concat([
    ...[u16(recipe.extensible ? EXTENSIBLE : tag, channels), u32(rate, byteRate), u16(blockAlign, bits)],
    ...(recipe.extensible ? [extension] : [])
  ])
  const samples = () => {
    const body = Buffer.alloc(frames * channels * sampleBytes)
    for (let i = 0; i < frames * channels; i++) {
      const at = i * sampleBytes
      if (tag !== FLOAT) {
        for (let k = 0; k < sampleBytes; k++) body[at + k] = silent ? (bits === 8 ? 128 : 0) : random() >>> 24
        continue
      }
      const value = silent ? 0 : (((random() >>> 8) / 2 ** 24) * 2 - 1) * amp
      const written = recipe.nanAt === i ? NaN : value
      const encoded = Buffer.from((bits === 32 ? new Float32Array([written]) : new Float64Array([written])).buffer)
      encoded.copy(body, at, 0, sampleBytes)
    }
    return chunk("data", body, Math.floor((frames * channels * bits) / 8))
  }
  const body = Buffer.concat([
    Buffer.from("WAVE"),
    ...(recipe.noFmt ? [] : [chunk("fmt ", format)]),
    ...(recipe.preChunks ?? []).map((c) => chunk(c.id, new Uint8Array(c.size))),
    ...(recipe.dupFmt ? [chunk("fmt ", format)] : []),
    ...(recipe.noData ? [] : [samples()]),
    ...(recipe.dupData ? [samples()] : [])
  ])
  const file = chunk("RIFF", body)
  return file.subarray(0, 8 + body.length - (recipe.truncate ?? 0))
}

interface Recorded {
  readonly audio: ReadonlyArray<{
    readonly spec: Recipe
    readonly inputSha256: string
    readonly sha256: string
    readonly sizeBytes: number
    readonly sampleCount: number
    readonly durationMs: number
    readonly error?: { readonly code: string; readonly message: string } | null
  }>
  readonly names: ReadonlyArray<{ input: string; name?: string; error?: string; key: string }>
}
const recorded: Recorded = JSON.parse(fs.readFileSync(join(import.meta.dir, "testdata/voices.json"), "utf8"))

test.each(recorded.audio.map((c) => [c.spec.case ?? "", c] as const))("the audio %s comes out as recorded", (_, c) => {
  const input = wavOf(c.spec)
  expect(sha256(input)).toBe(c.inputSha256)
  const read = Voices.normalizeAudio(input)
  if (Result.isFailure(read)) {
    expect({ code: read.failure.code, message: read.failure.message }).toEqual(c.error as never)
    return
  }
  const { wav, sampleCount, durationMs } = read.success
  expect({ sha256: sha256(wav), sizeBytes: wav.length, sampleCount, durationMs, error: null }).toEqual({
    ...{ sha256: c.sha256, sizeBytes: c.sizeBytes, sampleCount: c.sampleCount, durationMs: c.durationMs },
    error: (c.error ?? null) as null
  })
})

test("names are cleaned or refused, and compared, as recorded", () => {
  for (const { input, name = "", error, key } of recorded.names) {
    const read = Voices.parseName(input)
    expect(Result.isFailure(read) ? read.failure.message : read.success, input).toBe(error || name)
    expect(Voices.nameKey(error ? input : name), input).toBe(key)
  }
})

test("seconds are shown to one decimal", () => {
  expect([0, 0.05, 2.25, 2.35, 29.95, 30.05].map(Voices.toFixed1)).toEqual(["0.0", "0.1", "2.3", "2.4", "29.9", "30.1"])
})

describe("the voice store", () => {
  const clip = (seed: number) => wavOf({ seed })

  const newVoices = async () => {
    const dir = tempDir()
    const store = await openStore(dir)
    const voices = Voices.make(store, dir)
    const add = (name: string, seed = 1, by = "cli") => run(voices.create(name, true, clip(seed), by))
    const refusal = async (attempt: Parameters<typeof failureOf>[0]) =>
      ((await failureOf(attempt)) as Voices.VoiceError | undefined)?.code
    return { dir, store, voices, add, refusal }
  }

  test("keeps a voice privately, with the consent given for it", async () => {
    const { dir, voices, add } = await newVoices()
    const voice = await add("  Narrator ", 1, "api-key:k1")
    expect(voice.id).toMatch(Voices.ID_PATTERN)
    expect(voice).toMatchObject({
      ...{ name: "Narrator", durationMs: 4000, createdBy: "api-key:k1" },
      consent: { statement: Voices.CONSENT_STATEMENT_ID, attestedAt: voice.createdAt }
    })
    const path = Voices.path(dir, voice.id)!
    expect(await run(voices.resolve(voice.id))).toBe(path)
    expect(fs.statSync(Voices.dir(dir)).mode & 0o777).toBe(0o700)
    expect([fs.statSync(path).mode & 0o777, fs.statSync(path).size]).toEqual([0o600, voice.sizeBytes])
    expect(Voices.publicVoice(voice)).not.toContainKey("createdBy")
    expect(await run(voices.get((await add("Other", 2, "")).id))).not.toContainKey("createdBy")
  })

  test("refuses a voice without consent, with a taken name, or that is no audio", async () => {
    const { voices, add, refusal } = await newVoices()
    await add("Narrator")
    const second = await add("Second", 2)
    const create = (name: string, consent = true, audio = clip(3)) => voices.create(name, consent, audio, "cli")
    expect(await refusal(create("New", false))).toBe("consent_required")
    expect(await refusal(create("NARRATOR"))).toBe("voice_name_taken")
    expect(await refusal(create("Default"))).toBe("invalid_voice_name")
    expect(await refusal(create("New", true, new TextEncoder().encode("nope")))).toBe("unsupported_audio_format")
    expect(await refusal(voices.rename(second.id, "narrator"))).toBe("voice_name_taken")
    expect((await run(voices.rename(second.id, "second"))).name).toBe("second")
    expect(await refusal(voices.rename("voice-000000000000", "x"))).toBe("voice_not_found")
    expect((await run(voices.list())).map((v) => v.name)).toEqual(["Narrator", "second"])
  })

  test("no longer uses a file that was changed, and removes it with its voice", async () => {
    const { dir, voices, add, refusal } = await newVoices()
    const { id } = await add("Narrator")
    const path = Voices.path(dir, id)!
    fs.writeFileSync(path, "RIFF")
    expect([await run(voices.resolve(id)), await run(voices.referenceFiles())]).toEqual(["", {}])
    await run(voices.remove(id))
    expect(fs.existsSync(path)).toBe(false)
    expect(await refusal(voices.remove(id))).toBe("voice_not_found")
    expect(await run(voices.get("../etc/passwd"))).toBeUndefined()
  })

  test("keeps so many voices and no more", async () => {
    const { voices, add, refusal } = await newVoices()
    for (let i = 0; i < Voices.LIMIT; i++) await add(`Voice ${i}`, i + 1)
    expect(await refusal(voices.create("One more", true, clip(99), "cli"))).toBe("voice_limit_reached")
  })

  test("has a stamp that changes with its voices", async () => {
    const { store, add } = await newVoices()
    const stamp = () => run(Voices.stamp(store))
    expect(await stamp()).toBe("")
    const { id, sha256: sum } = await add("First")
    expect(await stamp()).toBe(`${id}:${sum};`)
    await add("Second", 2)
    expect(await stamp()).toStartWith(`${id}:${sum};voice-`)
    await run(store.close)
    expect(await stamp()).toBe("error")
  })
})
