// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Speech cut short (internal/gateway/httpx/audio.go). */

/** Marks speech cut at the runtime's frame cap (DESIGN §24). */
export const AUDIO_TRUNCATED_HEADER = "X-Localbase-Audio-Truncated"

/** The same flag in a detached run's result.notes. */
export const NOTE_AUDIO_TRUNCATED = "audio_truncated"
