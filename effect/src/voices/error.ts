// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The voice store's limits and its one expected failure (internal/voices). */
import { Data } from "effect"

/** The shortest reference clip; the speaker encoder needs a few seconds of speech. */
export const MIN_SECONDS = 3
/** The longest reference clip. */
export const MAX_SECONDS = 30
/** Fits 30 s of 48 kHz stereo 32-bit audio plus headers. */
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024
/** Caps stored profiles; each is resident in the warm runtime. */
export const LIMIT = 32
/** What stored references are normalized to. */
export const SAMPLE_RATE_HZ = 24_000

/** A rejected voice operation (Go's *voices.Error); messages never quote the audio. */
export class VoiceError extends Data.TaggedError("VoiceError")<{
  readonly code: string
  readonly message: string
}> {}

export const voiceError = (code: string, message: string): VoiceError => new VoiceError({ code, message })
