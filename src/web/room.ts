// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Whether a model has room on this computer. Every page says it in the same words and on the same basis:
 * what a request for the model would meet now.
 */
import { Effect } from "effect"
import { GIB } from "../memory/estimate.ts"
import type { UI } from "./core.ts"

/** now | close-others | never, or "" when it can't be told. */
export type Room = "now" | "close-others" | "never" | ""

const WORDS: Readonly<Record<Room, string>> = {
  now: "Fits now",
  "close-others": "Close other apps first",
  never: "Too big",
  "": ""
}

export const roomWords = (room: string): string => WORDS[room as Room] ?? ""

/** The room for a model of this kind that asks for `gib` of memory, by the same rule as a real start. */
export const roomFor = Effect.fnUntraced(function* (u: UI, kind: string, gib: number) {
  const { memory } = u.d
  if (memory === undefined || gib <= 0) return ""
  const bytes = gib * GIB
  const demand = {
    unifiedBytes: bytes,
    hostBytes: bytes,
    // On a computer whose GPU has its own memory, the figure says nothing of that.
    acceleratorBytes: memory.topology().unified ? bytes : 0,
    confidence: "estimated",
    // A chat model gives up some of its context and the reserve before it is refused.
    tight: kind === "llm"
  }
  const { err } = yield* memory.preview(demand, [kind])
  if (err === undefined) return "now"
  if (err.permanent) return "never"
  return err.reason === "measurement-unavailable" ? "" : "close-others"
})
