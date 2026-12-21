// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/voices/voices_test.go and stamp_test.go: the normalizer and name rules against the TS goldens, and the store. */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import type * as Store from "../../src/store/store.ts"
import * as Voices from "../../src/voices/voices.ts"
import { REPO } from "../fixture.ts"
import { cleanUpAfterAll, close, open, run, runFailure, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

interface Spec {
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

/** tools/golden/voices.ts build(), as voices_test.go mirrors it. */
const build = (s: Spec): Uint8Array => {
  if (s.raw !== undefined) return new Uint8Array(Buffer.from(s.raw, "base64"))
  let x = (s.seed ?? 1) >>> 0
  const next = () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0)
  const tag = s.tag ?? 1
  const channels = s.channels ?? 1
  const rate = s.rate ?? 16000
  const bits = s.bits ?? 16
  const frames = s.frames ?? rate * 4
  const written = Math.floor((bits + 7) / 8)
  const blockAlign = s.blockAlign ?? Math.floor((channels * bits) / 8)
  const b: Array<number> = []
  const u8 = (v: number) => b.push(v & 0xff)
  const u16 = (v: number) => (u8(v), u8(v >>> 8))
  const u32 = (v: number) => (u16(v & 0xffff), u16((v >>> 16) & 0xffff))
  const ascii = (t: string) => {
    for (const c of t) u8(c.charCodeAt(0))
  }
  const fmtChunk = () => {
    ascii("fmt ")
    if (s.extensible === true) {
      u32(40)
      u16(0xfffe)
    } else {
      u32(16)
      u16(tag)
    }
    u16(channels)
    u32(rate)
    u32(s.blockAlign === undefined ? Math.floor((rate * channels * bits) / 8) : rate * blockAlign)
    u16(blockAlign)
    u16(bits)
    if (s.extensible === true) {
      u16(22)
      u16(bits)
      u32(0)
      u16(tag)
      for (let i = 0; i < 14; i++) u8(0)
    }
  }
  const data = () => {
    ascii("data")
    const size = Math.floor((frames * channels * bits) / 8)
    u32(size)
    const tmp = new DataView(new ArrayBuffer(8))
    for (let i = 0; i < frames * channels; i++) {
      if (tag === 3) {
        let v = s.silent === true ? 0 : (((next() >>> 8) / 16777216) * 2 - 1) * (s.amp ?? 0.5)
        if (s.nanAt === i) v = NaN
        if (bits === 32) tmp.setFloat32(0, v, true)
        else tmp.setFloat64(0, v, true)
        for (let k = 0; k < written; k++) u8(tmp.getUint8(k))
        continue
      }
      for (let k = 0; k < written; k++) {
        if (s.silent === true && bits === 8) u8(128)
        else if (s.silent === true) u8(0)
        else u8(next() >>> 24)
      }
    }
    if (size % 2 === 1) u8(0)
  }
  ascii("RIFF")
  u32(0)
  ascii("WAVE")
  if (s.noFmt !== true) fmtChunk()
  for (const c of s.preChunks ?? []) {
    ascii(c.id)
    u32(c.size)
    for (let i = 0; i < c.size + (c.size % 2); i++) u8(0)
  }
  if (s.dupFmt === true) fmtChunk()
  if (s.noData !== true) data()
  if (s.dupData === true) data()
  const out = new Uint8Array(b)
  new DataView(out.buffer).setUint32(4, out.length - 8, true)
  return out.subarray(0, out.length - (s.truncate ?? 0))
}

interface Golden {
  readonly audio: ReadonlyArray<{
    readonly spec: Spec
    readonly inputSha256: string
    readonly sha256: string
    readonly sizeBytes: number
    readonly sampleCount: number
    readonly durationMs: number
    readonly error?: { readonly code: string; readonly message: string } | null
  }>
  readonly names: ReadonlyArray<{
    readonly input: string
    readonly name?: string
    readonly error?: string
    readonly key: string
  }>
}

const golden: Golden = JSON.parse(fs.readFileSync(join(REPO, "internal/voices/testdata/voices.json"), "utf8"))
const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

describe("golden", () => {
  // TestNormalizeAudioGolden: the TS normalizer's output bytes and errors for every golden input.
  test.each(golden.audio.map((c) => [c.spec.case ?? "", c] as const))("normalize %s", (_, c) => {
    const input = build(c.spec)
    expect(hex(input)).toBe(c.inputSha256)
    const out = Voices.normalizeAudio(input)
    if (c.error) {
      expect(Result.isFailure(out) ? { code: out.failure.code, message: out.failure.message } : "ok").toEqual(c.error)
      return
    }
    if (Result.isFailure(out)) throw out.failure
    expect([hex(out.success.wav), out.success.wav.length, out.success.sampleCount, out.success.durationMs]).toEqual([
      c.sha256,
      c.sizeBytes,
      c.sampleCount,
      c.durationMs
    ])
  })

  // TestNameRulesGolden: the TS name schema and uniqueness key.
  test("name rules", () => {
    for (const c of golden.names) {
      const r = Voices.parseName(c.input)
      if (c.error) {
        expect([c.input, Result.isFailure(r) ? r.failure.message : r.success]).toEqual([c.input, c.error])
      } else {
        expect([c.input, Result.isSuccess(r) ? r.success : r.failure.message]).toEqual([c.input, c.name ?? ""])
      }
      const key = c.error ? c.input : (c.name ?? "")
      expect([key, Voices.nameKey(key)]).toEqual([key, c.key])
    }
  })
})

test("toFixed1", () => {
  const cases: Array<[number, string]> = [
    [0, "0.0"],
    [0.05, "0.1"],
    [2.25, "2.3"],
    [2.35, "2.4"],
    [30.05, "30.1"],
    [1 / 192000, "0.0"],
    [29.95, "29.9"],
    [0.25, "0.3"]
  ]
  for (const [x, want] of cases) expect([x, Voices.toFixed1(x)]).toEqual([x, want])
})

/** A valid 4 s 16 kHz PCM16 reference. */
const clip = (seed: number) => build({ seed })

const testStore = async (): Promise<{ s: Voices.VoiceStore; dir: string; st: Store.Store }> => {
  const dir = tempDir()
  const st = await open(join(dir, "localbase.db"))
  return { s: Voices.make(st, dir), dir, st }
}

const code = async <A, E>(e: Effect.Effect<A, E>): Promise<string> => {
  const err = await runFailure(e)
  return err instanceof Voices.VoiceError ? err.code : String(err)
}

describe("store", () => {
  test("lifecycle", async () => {
    const { s, dir, st } = await testStore()
    expect(await code(s.create("Narrator", false, clip(1), "cli"))).toBe("consent_required")
    const v = await run(s.create("  Narrator ", true, clip(1), "api-key:k1"))
    expect(Voices.ID_PATTERN.test(v.id)).toBe(true)
    expect([v.name, v.durationMs, v.createdBy, v.consent.statement, v.consent.attestedAt]).toEqual([
      "Narrator",
      4000,
      "api-key:k1",
      Voices.CONSENT_STATEMENT_ID,
      v.createdAt
    ])
    expect(fs.statSync(Voices.dir(dir)).mode & 0o777).toBe(0o700)
    const p = Voices.path(dir, v.id) ?? ""
    const info = fs.statSync(p)
    expect([info.mode & 0o777, info.size]).toEqual([0o600, v.sizeBytes])
    expect(await code(s.create("NARRATOR", true, clip(2), "cli"))).toBe("voice_name_taken")
    expect(await code(s.create("Default", true, clip(2), "cli"))).toBe("invalid_voice_name")
    expect(await code(s.create("Quiet", true, new TextEncoder().encode("nope"), "cli"))).toBe(
      "unsupported_audio_format"
    )
    expect(await run(s.resolve(v.id))).toBe(p)
    // A tampered file no longer resolves.
    fs.writeFileSync(p, "RIFF", { mode: 0o600 })
    expect(await run(s.resolve(v.id))).toBe("")
    expect(await run(s.referenceFiles())).toEqual({})
    const w = await run(s.create("Second", true, clip(3), "cli"))
    expect(await code(s.rename(w.id, "narrator"))).toBe("voice_name_taken")
    expect((await run(s.rename(w.id, "second"))).name).toBe("second")
    expect(await code(s.rename("voice-000000000000", "x"))).toBe("voice_not_found")
    const list = await run(s.list())
    expect([list.length, list[0]?.id, list[1]?.name]).toEqual([2, v.id, "second"])
    await run(s.remove(v.id))
    expect(fs.existsSync(p)).toBe(false)
    expect(await code(s.remove(v.id))).toBe("voice_not_found")
    expect(await run(s.get("../etc/passwd"))).toBeUndefined()
    await close(st)
  })

  test("the creator is left out of the public profile", async () => {
    const { s, st } = await testStore()
    const v = await run(s.create("Narrator", true, clip(1), "api-key:k1"))
    expect(JSON.stringify(Voices.publicVoice(v))).not.toContain("createdBy")
    expect(Object.keys(v)).toEqual([
      "id",
      "name",
      "durationMs",
      "sizeBytes",
      "sha256",
      "createdAt",
      "consent",
      "createdBy"
    ])
    const empty = await run(s.create("Other", true, clip(2), ""))
    expect(Object.keys((await run(s.get(empty.id))) ?? {})).not.toContain("createdBy")
    await close(st)
  })

  test("limit", async () => {
    const { s, st } = await testStore()
    for (let i = 0; i < Voices.LIMIT; i++) await run(s.create(`Voice ${i}`, true, clip(i + 1), "cli"))
    expect(await code(s.create("One more", true, clip(99), "cli"))).toBe("voice_limit_reached")
    await close(st)
  })

  // TestStamp: each stored voice by id and content, oldest first, so it changes when the set does.
  test("stamp", async () => {
    const { s, st } = await testStore()
    expect(await run(Voices.stamp(st))).toBe("")
    const v = await run(s.create("First", true, clip(1), "test"))
    const stored = await run(st.voices())
    const one = `${v.id}:${stored[0]?.sha256};`
    expect(await run(Voices.stamp(st))).toBe(one)
    await run(s.create("Second", true, clip(2), "test"))
    const two = await run(Voices.stamp(st))
    expect(two !== one && two.length > one.length && two.startsWith(one)).toBe(true)
    await close(st)
    expect(await run(Voices.stamp(st))).toBe("error")
  })
})
