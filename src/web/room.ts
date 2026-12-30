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

/** now | close-others | unlikely (it needs more free than a computer in use has) | never, or "" when it can't be told. */
export type Room = "now" | "close-others" | "unlikely" | "never" | ""

const WORDS: Readonly<Record<Room, string>> = {
  now: "Fits now",
  "close-others": "Close other apps first",
  unlikely: "Needs nearly all of this computer’s memory",
  never: "Too big",
  "": ""
}

export const roomWords = (room: string): string => WORDS[room as Room] ?? ""

/**
 * The room for a model of this kind with this fit. A GPU with memory of its own holds what it can of a
 * chat model, and system memory the rest. It must hold all that any other model asks of it.
 */
export const roomFor = Effect.fnUntraced(function* (
  u: UI,
  kind: string,
  need: {
    readonly Verdict: string
    readonly MinVramGB: number
    readonly GPUMemoryGB: number
    /** The free memory its smallest load needs. */
    readonly FreeNeededGB: number
  },
  gpu?: Pick<GPUMemory, "freeBytes" | "totalBytes">
) {
  const { memory } = u.d
  if (memory === undefined || need.MinVramGB <= 0) return ""
  if (need.Verdict === "wont-fit") return "never"
  const { unified } = memory.topology()
  const bytes = unified ? need.FreeNeededGB * GIB - memory.leastFreeBytes() : need.MinVramGB * GIB
  const onGpu = need.GPUMemoryGB * GIB
  const splits = kind === "llm"
  const ask = (host: number) => {
    // The verdict has judged it against the GPU's limit. The smallest load may take from the reserve.
    const demand = { unifiedBytes: host, hostBytes: host, acceleratorBytes: 0, confidence: "estimated", tight: true }
    return Effect.map(memory.preview(demand, [kind]), ({ err }) => err)
  }
  const free = Math.max(0, (gpu?.freeBytes ?? 0) - RESERVE_BYTES)
  const most = Math.max(0, (gpu?.totalBytes ?? 0) - RESERVE_BYTES)
  if (gpu !== undefined && !splits && onGpu > most) return "never"
  const err = yield* ask(splits ? Math.max(0, bytes - free) : bytes)
  if (err === undefined) return gpu !== undefined && !splits && onGpu > free ? "close-others" : "now"
  if (err.permanent) {
    const everFits = splits && gpu !== undefined && (yield* ask(Math.max(0, bytes - most)))?.permanent !== true
    return everFits ? "close-others" : "never"
  }
  if (err.reason === "measurement-unavailable") return ""
  return need.Verdict === "unlikely" ? "unlikely" : "close-others"
})
