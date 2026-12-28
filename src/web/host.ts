// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What this computer is doing (GET /_localbase/host), and the memory strip drawn from it. */
import { createHash } from "node:crypto"
import { isObject } from "../shared/guards.ts"
import * as F from "./funcs.ts"
import { field, num, optionalNumber, optionalString, record, records, str } from "./json.ts"

export interface HostActivity {
  readonly inFlight: number
  readonly queued: number
}

export interface HostReading {
  readonly name: string | undefined
  readonly memory: {
    readonly total: number | undefined
    readonly available: number | undefined
    readonly pressure: string | undefined
    readonly settling: boolean
    readonly reducedLoad: boolean
    readonly other: number | undefined
    readonly localBase: {
      readonly bytes: number
      readonly source: string
      readonly runtimes: ReadonlyArray<{
        readonly runtime: string
        readonly modelId: string | undefined
        readonly bytes: number
        readonly source: string
      }>
    }
  }
  readonly activity: {
    readonly busy: boolean
    readonly runsActive: number
    readonly byRuntime: Readonly<Record<string, HostActivity>>
  }
}

export const EMPTY_HOST: HostReading = {
  name: undefined,
  memory: {
    total: undefined,
    available: undefined,
    pressure: undefined,
    settling: false,
    reducedLoad: false,
    other: undefined,
    localBase: { bytes: 0, source: "", runtimes: [] }
  },
  activity: { busy: false, runsActive: 0, byRuntime: {} }
}

const RUNTIMES = ["llm", "image", "video", "tts", "stt"]

export const decodeHost = (v: unknown): HostReading | undefined => {
  if (!isObject(v)) return undefined
  const host = record(v.host)
  const memory = record(host.memory)
  const localBase = record(memory.localBase)
  const activity = record(host.activity)
  const figure = (x: unknown) => optionalNumber(field(x, "bytes"))
  return {
    name: optionalString(host.name),
    memory: {
      total: figure(memory.total),
      available: figure(memory.available),
      pressure: optionalString(memory.pressure),
      settling: memory.settling === true,
      reducedLoad: memory.reducedLoad === true,
      other: figure(memory.other),
      localBase: {
        bytes: num(localBase.bytes),
        source: str(localBase.source),
        runtimes: records(localBase.runtimes).map((o) => ({
          runtime: str(o.runtime),
          modelId: optionalString(o.modelId),
          bytes: num(o.bytes),
          source: str(o.source)
        }))
      }
    },
    activity: {
      busy: activity.busy === true,
      runsActive: num(field(activity.runs, "active")),
      byRuntime: Object.fromEntries(
        RUNTIMES.map((name) => {
          const a = record(activity[name])
          return [name, { inFlight: num(a.inFlight), queued: num(a.queued) }]
        })
      )
    }
  }
}

/** What "Busy" means right now. */
export const busyWith = (h: HostReading): string => {
  const doing = RUNTIMES.filter((rt) => {
    const a = h.activity.byRuntime[rt]
    return a !== undefined && a.inFlight + a.queued > 0
  }).map((rt) => F.RUNTIME_TASKS[rt] ?? "")
  if (doing.length > 0) return "Working on: " + doing.join(", ") + "."
  return h.activity.runsActive > 0 ? "Finishing work you started earlier." : ""
}

/** The name shown for this computer: LOCALBASE_COMPUTER_NAME, else the saved one, else the machine's own. */
export const hostName = (configured: string, h: HostReading | undefined): string =>
  configured || h?.name || F.computerName()

/** What the memory strip and the Running page share. */
export const memoryView = (h: HostReading, llmState: string, configuredName: string) => {
  const m = h.memory
  let capacity = 0
  let available = -1
  let other = -1
  let models = m.localBase.bytes
  let free = "Memory reading unavailable"
  if (m.total !== undefined && m.available !== undefined) {
    capacity = m.total
    ;[models, other, available] = F.memoryRows(capacity, m.available, m.localBase.bytes)
    free = `${(available / F.GIB).toFixed(0)} GiB free`
  }
  const pressure = m.pressure ?? ""
  const [word, state] = F.stripWord(llmState, pressure, m.settling, h.activity.busy)
  const name = hostName(configuredName, h)
  const places = [other, models].map((n) => (capacity > 0 ? Math.trunc((n * F.GAUGE_SEGMENT_COUNT) / capacity) : 0))
  const [advice, shortAdvice] = F.stripAdvice(pressure, m.settling, m.reducedLoad)
  // Changes only when something a person can see does.
  const key = createHash("sha256")
    .update(JSON.stringify([word, free, name, places, advice]))
    .digest("hex")
    .slice(0, 16)
  return {
    Host: name,
    Word: word,
    State: state,
    Free: free,
    Known: m.total !== undefined && m.available !== undefined,
    Key: key,
    Capacity: capacity,
    Available: available,
    Other: other,
    Models: models,
    Source: F.SOURCE_WORDS[m.localBase.source] ?? "",
    Advice: advice,
    ShortAdvice: shortAdvice
  }
}
