// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading request bytes as JSON text. */

// A byte order mark is kept, so JSON.parse refuses it.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

export const utf8Text = (b: Uint8Array): string => decoder.decode(b)

/** Deeper values are refused, so that walking a parsed body can't overflow the stack. */
export const MAX_NESTING_DEPTH = 10000
