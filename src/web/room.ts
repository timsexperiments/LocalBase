// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Whether a model has room on this computer. Every page says it in the same words and on the same basis:
 * what a request for the model would meet now.
 */
import { Effect } from "effect"
import { GIB } from "../memory/estimate.ts"
import type { GPUMemory } from "../memory/specs.ts"
import { RESERVE_BYTES } from "../placement/placement.ts"
import type { UI } from "./core.ts"

/**
 * now | close-others | unlikely (it needs more free than a computer in use has) | over-gpu (it needs more than the
 * graphics card holds, which nothing checks before a load) | never, or "" when it can't be told.
 */
export type Room = "now" | "close-others" | "unlikely" | "over-gpu" | "never" | ""

const WORDS: Readonly<Record<Room, string>> = {
  now: "Fits now",
  "close-others": "Close other apps first",
  unlikely: "Needs nearly all of this computer’s memory",
  "over-gpu": "Needs more than this graphics card’s memory",
  never: "Too big",
  "": ""
}

export const roomWords = (room: string): string => WORDS[room as Room] ?? ""

/** Why to ask before downloading a model with this room, or "". */
export const roomDoubt = (room: Room): string =>
  room === "unlikely" || room === "over-gpu" ? `It ${WORDS[room].replace("Needs", "needs")}.` : ""

/**
 * The room for a model of this kind with this fit. A chat model can run partly on the CPU, so a GPU with memory of
 * its own needn't hold it.
 */
export const roomFor = Effect.fnUntraced(function* (
  u: UI,
  kind: string,
  need: {
    readonly Verdict: string
    readonly GPUMemoryGB: number
    /** The free memory its smallest load needs. */
    readonly FreeNeededGB: number
    readonly ExceedsGpu: boolean
  },
  gpu?: Pick<GPUMemory, "freeBytes">
) {
  const { memory } = u.d
  if (memory === undefined || need.FreeNeededGB <= 0) return ""
  if (need.Verdict === "wont-fit" && !memory.bypass) return "never"
  const bytes = Math.max(0, need.FreeNeededGB * GIB - memory.leastFreeBytes())
  // The verdict has judged it against the GPU's limit. The smallest load may take from the reserve.
  const demand = { unifiedBytes: bytes, hostBytes: bytes, acceleratorBytes: 0, confidence: "estimated", tight: true }
  const { err } = yield* memory.preview(demand, [kind])
  if (err?.permanent === true) return "never"
  if (need.ExceedsGpu) return "over-gpu"
  if (err === undefined) {
    const onGpu = kind === "llm" ? 0 : need.GPUMemoryGB * GIB
    return gpu !== undefined && onGpu > 0 && onGpu + RESERVE_BYTES > gpu.freeBytes ? "close-others" : "now"
  }
  if (err.reason === "measurement-unavailable") return ""
  return need.Verdict === "unlikely" ? "unlikely" : "close-others"
})
