// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading request bytes as JSON text. */

import { nestsDeeperThan } from "../../shared/json.ts"

// A byte order mark is kept, so JSON.parse refuses it.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

export const utf8Text = (b: Uint8Array): string => decoder.decode(b)

/** Deeper values are refused, so that walking a parsed body can't overflow the stack. */
export const MAX_NESTING_DEPTH = 10000

/** Whether text nests arrays and objects deeper than {@link MAX_NESTING_DEPTH}. */
export const tooDeep = (text: string): boolean => nestsDeeperThan(text, MAX_NESTING_DEPTH)
