// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reference clips are decoded here, in bounded code, instead of handing an untrusted file to a native
 * decoder (internal/voices/audio.go). Only RIFF/WAVE PCM and IEEE float are accepted; the UI converts
 * recordings to WAV before upload.
 *
 * The arithmetic is the TS normalizer's, byte for byte (a stored voice's sha256 is part of the API):
 * samples and kernels are float32 (`Math.fround`), sums are float64, rounding is `Math.round`.
 */
import { Result } from "effect"
import { MAX_SECONDS, MAX_UPLOAD_BYTES, MIN_SECONDS, SAMPLE_RATE_HZ, VoiceError, voiceError } from "./error.ts"

const MIN_INPUT_RATE_HZ = 8_000
const MAX_INPUT_RATE_HZ = 192_000
const MAX_CHANNELS = 8
/** Below roughly -60 dBFS peak the clip carries no usable speech. */
const SILENCE_PEAK = 0.001
/** Windowed-sinc half width, in zero crossings of the low-pass kernel. */
const RESAMPLE_ZERO_CROSSINGS = 8

const FORMAT_PCM = 0x0001
const FORMAT_FLOAT = 0x0003
const FORMAT_EXTENSIBLE = 0xfffe

/** A clip rewritten as 24 kHz mono PCM16 RIFF/WAVE with only `fmt ` and `data` chunks. */
export interface Normalized {
  readonly wav: Uint8Array
  readonly sampleCount: number
  readonly durationMs: number
}

const unsupported = (message: string): VoiceError => voiceError("unsupported_audio_format", message)

interface DecodedWAV {
  readonly sampleRate: number
  readonly channels: number
  readonly frames: number
  /** A sample in [-1, 1], or undefined for a float sample that is NaN or infinite. */
  readonly read: (frame: number, channel: number) => number | undefined
}

const ascii = (b: Uint8Array, at: number): string =>
  String.fromCharCode(b[at] ?? 0, b[at + 1] ?? 0, b[at + 2] ?? 0, b[at + 3] ?? 0)

const decodeWAV = (b: Uint8Array): Result.Result<DecodedWAV, VoiceError> => {
  if (b.length > MAX_UPLOAD_BYTES) {
    return Result.fail(
      voiceError("audio_too_large", `Audio exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB limit.`)
    )
  }
  if (b.length < 12 || ascii(b, 0) !== "RIFF" || ascii(b, 8) !== "WAVE") {
    return Result.fail(unsupported("Upload a WAV file (RIFF/WAVE)."))
  }
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let format: { tag: number; channels: number; sampleRate: number; bits: number } | undefined
  let dataOffset = -1
  let dataLength = 0
  for (let offset = 12; offset + 8 <= b.length;) {
    const id = ascii(b, offset)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (size > b.length - body)
      return Result.fail(unsupported("The WAV file is truncated or has an invalid chunk size."))
    if (id === "fmt ") {
      if (format !== undefined) return Result.fail(unsupported("The WAV file has more than one format chunk."))
      if (size < 16) return Result.fail(unsupported("The WAV format chunk is too short."))
      let tag = view.getUint16(body, true)
      if (tag === FORMAT_EXTENSIBLE) {
        if (size < 40) return Result.fail(unsupported("The WAV format chunk is too short."))
        // The sub-format GUID starts with the plain format tag.
        tag = view.getUint16(body + 24, true)
      }
      const channels = view.getUint16(body + 2, true)
      const sampleRate = view.getUint32(body + 4, true)
      const blockAlign = view.getUint16(body + 12, true)
      const bits = view.getUint16(body + 14, true)
      if (tag !== FORMAT_PCM && tag !== FORMAT_FLOAT) {
        return Result.fail(unsupported("Only uncompressed PCM or float WAV audio is supported."))
      }
      const valid = tag === FORMAT_PCM ? [8, 16, 24, 32].includes(bits) : bits === 32 || bits === 64
      if (!valid) return Result.fail(unsupported(`${bits}-bit WAV audio is not supported.`))
      if (channels < 1 || channels > MAX_CHANNELS) {
        return Result.fail(unsupported(`WAV audio must have 1 to ${MAX_CHANNELS} channels.`))
      }
      if (sampleRate < MIN_INPUT_RATE_HZ || sampleRate > MAX_INPUT_RATE_HZ) {
        return Result.fail(
          unsupported(`WAV sample rate must be between ${MIN_INPUT_RATE_HZ} and ${MAX_INPUT_RATE_HZ} Hz.`)
        )
      }
      if (blockAlign !== channels * (bits / 8)) {
        return Result.fail(unsupported("The WAV block alignment does not match its format."))
      }
      format = { tag, channels, sampleRate, bits }
    } else if (id === "data") {
      if (dataOffset >= 0) return Result.fail(unsupported("The WAV file has more than one data chunk."))
      dataOffset = body
      dataLength = size
    }
    // Chunks are word aligned; a final odd chunk may omit its pad byte.
    offset = body + size + (size % 2)
  }
  if (format === undefined) return Result.fail(unsupported("The WAV file has no format chunk."))
  if (dataOffset < 0) return Result.fail(unsupported("The WAV file has no audio data."))
  const f = format
  const bytesPerSample = f.bits / 8
  const blockBytes = f.channels * bytesPerSample
  const read = (frame: number, channel: number): number | undefined => {
    const at = dataOffset + frame * blockBytes + channel * bytesPerSample
    if (f.tag === FORMAT_FLOAT) {
      const v = f.bits === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true)
      if (!Number.isFinite(v)) return undefined
      return Math.max(-1, Math.min(1, v))
    }
    switch (f.bits) {
      case 8:
        return (view.getUint8(at) - 128) / 128
      case 16:
        return view.getInt16(at, true) / 32_768
      case 24:
        return (view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16)) / 8_388_608
    }
    return view.getInt32(at, true) / 2_147_483_648
  }
  return Result.succeed({
    sampleRate: f.sampleRate,
    channels: f.channels,
    frames: Math.floor(dataLength / blockBytes),
    read
  })
}

const gcd = (a: number, b: number): number => {
  while (b !== 0) [a, b] = [b, a % b]
  return a
}

/**
 * Polyphase windowed-sinc resampling. Rates are integers, so the output grid repeats every `up`
 * samples and each phase has one kernel.
 */
const resampleMono = (input: Float32Array, inputRate: number, outputRate: number): Float32Array => {
  if (inputRate === outputRate) return input.slice()
  const d = gcd(inputRate, outputRate)
  const up = outputRate / d
  const down = inputRate / d
  const cutoff = Math.min(1, outputRate / inputRate)
  const halfWidth = Math.ceil(RESAMPLE_ZERO_CROSSINGS / cutoff)
  const taps = 2 * halfWidth
  const kernels = new Float32Array(up * taps)
  for (let phase = 0; phase < up; phase++) {
    const fraction = phase / up
    let sum = 0
    for (let tap = 0; tap < taps; tap++) {
      const distance = tap - halfWidth + 1 - fraction
      const x = cutoff * distance
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
      // Blackman window over the kernel span.
      const position = (distance + halfWidth) / (2 * halfWidth)
      const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * position) + 0.08 * Math.cos(4 * Math.PI * position)
      const value = sinc * Math.max(0, window)
      kernels[phase * taps + tap] = value
      sum += value
    }
    // Unity DC gain for every phase.
    for (let tap = 0; tap < taps; tap++) {
      kernels[phase * taps + tap] = (kernels[phase * taps + tap] ?? 0) / sum
    }
  }
  const length = Math.floor((input.length * up) / down)
  const output = new Float32Array(length)
  for (let index = 0; index < length; index++) {
    const position = index * down
    const base = Math.floor(position / up)
    const k = (position % up) * taps
    let value = 0
    for (let tap = 0; tap < taps; tap++) {
      const sample = base + tap - halfWidth + 1
      if (sample >= 0 && sample < input.length) value += (input[sample] ?? 0) * (kernels[k + tap] ?? 0)
    }
    output[index] = value
  }
  return output
}

/**
 * JavaScript's `toFixed(1)` (Go's ToFixed1, which reproduces it for non-negative finite values):
 * the exact decimal value, ties toward the larger number.
 */
export const toFixed1 = (x: number): string => x.toFixed(1)

const encodePCM16WAV = (samples: Float32Array, sampleRate: number): Uint8Array => {
  const b = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(b.buffer)
  const text = (at: number, t: string) => {
    for (let i = 0; i < t.length; i++) b[at + i] = t.charCodeAt(i)
  }
  text(0, "RIFF")
  view.setUint32(4, b.length - 8, true)
  text(8, "WAVE")
  text(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, FORMAT_PCM, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, "data")
  view.setUint32(40, samples.length * 2, true)
  samples.forEach((s, i) => {
    const v = Math.max(-1, Math.min(1, s))
    view.setInt16(44 + i * 2, Math.round(v < 0 ? v * 32_768 : v * 32_767), true)
  })
  return b
}

/**
 * Validates an uploaded reference clip and rewrites it as 24 kHz mono PCM16, which also drops every
 * metadata chunk it carried.
 */
export const normalizeAudio = (b: Uint8Array): Result.Result<Normalized, VoiceError> => {
  const decoded = decodeWAV(b)
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure)
  const d = decoded.success
  const seconds = d.frames / d.sampleRate
  if (seconds < MIN_SECONDS) {
    return Result.fail(
      voiceError("audio_too_short", `The recording is ${toFixed1(seconds)} s; use at least ${MIN_SECONDS} s of speech.`)
    )
  }
  if (seconds > MAX_SECONDS) {
    return Result.fail(
      voiceError("audio_too_long", `The recording is ${toFixed1(seconds)} s; keep it to ${MAX_SECONDS} s or less.`)
    )
  }
  const mono = new Float32Array(d.frames)
  for (let frame = 0; frame < d.frames; frame++) {
    let sum = 0
    for (let ch = 0; ch < d.channels; ch++) {
      const v = d.read(frame, ch)
      if (v === undefined) return Result.fail(unsupported("The WAV file contains invalid float samples."))
      sum += v
    }
    mono[frame] = sum / d.channels
  }
  const resampled = resampleMono(mono, d.sampleRate, SAMPLE_RATE_HZ)
  let peak = 0
  for (const s of resampled) peak = Math.max(peak, Math.abs(s))
  if (peak < SILENCE_PEAK) {
    return Result.fail(voiceError("audio_silent", "The recording is silent. Check the microphone and record again."))
  }
  return Result.succeed({
    wav: encodePCM16WAV(resampled, SAMPLE_RATE_HZ),
    sampleCount: resampled.length,
    durationMs: Math.round((resampled.length / SAMPLE_RATE_HZ) * 1000)
  })
}
