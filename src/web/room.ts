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

/** now | close-others | never, or "" when it can't be told. */
export type Room = "now" | "close-others" | "never" | ""

const WORDS: Readonly<Record<Room, string>> = {
  now: "Fits now",
  "close-others": "Close other apps first",
  never: "Too big",
  "": ""
}

export const roomWords = (room: string): string => WORDS[room as Room] ?? ""

/**
 * The room for a model of this kind with this estimate. A GPU with memory of its own holds what it can of a
 * chat model, and system memory the rest. It must hold all that any other model asks of it.
 */
export const roomFor = Effect.fnUntraced(function* (
  u: UI,
  kind: string,
  need: { readonly MinVramGB: number; readonly GPUMemoryGB: number },
  gpu?: Pick<GPUMemory, "freeBytes" | "totalBytes">
) {
  const { memory } = u.d
  if (memory === undefined || need.MinVramGB <= 0) return ""
  const bytes = need.MinVramGB * GIB
  const onGpu = need.GPUMemoryGB * GIB
  const splits = kind === "llm"
  const ask = (host: number) => {
    const acceleratorBytes = memory.topology().unified ? host : 0
    // A chat model gives up some of its context and the reserve before it is refused.
    const demand = { unifiedBytes: host, hostBytes: host, acceleratorBytes, confidence: "estimated", tight: splits }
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
  return err.reason === "measurement-unavailable" ? "" : "close-others"
})
