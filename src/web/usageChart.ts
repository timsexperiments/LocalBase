// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Requests over time, as the bars and the table of the Usage page. */
import { parseRFC3339 } from "../usage/usage.ts"
import { num, records, str } from "./json.ts"

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
/** The drawing's size. It stretches to the page, so its text is HTML beside it. */
const WIDTH = 1000
const HEIGHT = 100
const GAP = 0.2

export interface Bar {
  readonly Label: string
  readonly Requests: number
  readonly Errors: number
  readonly X: number
  readonly Y: number
  readonly W: number
  readonly H: number
  readonly SlotX: number
  readonly SlotW: number
}

export interface UsageChart {
  readonly Unit: string
  readonly Bars: ReadonlyArray<Bar>
  readonly Most: number
  readonly MostLabel: string
  readonly First: string
  readonly Last: string
}

/** The start of each bar, from the first to the last. */
const starts = (from: number, to: number, unit: "hour" | "local day" | "UTC day"): Array<number> => {
  const out: Array<number> = []
  if (unit === "local day") {
    const day = new Date(from)
    day.setHours(0, 0, 0, 0)
    for (; day.getTime() < to; day.setDate(day.getDate() + 1)) out.push(day.getTime())
    return out
  }
  const step = unit === "hour" ? HOUR_MS : DAY_MS
  for (let t = Math.floor(from / step) * step; t < to; t += step) out.push(t)
  return out
}

/** The report's series as bars: by the hour for a day, else by the day. Undefined when there is nothing to draw. */
export const usageChart = (report: Record<string, unknown>): UsageChart | undefined => {
  const range = records([report.range])[0] ?? {}
  const from = parseRFC3339(str(range.from))?.getTime()
  const to = parseRFC3339(str(range.to))?.getTime()
  if (from === undefined || to === undefined || !(from < to) || to - from > 400 * DAY_MS) return undefined
  // Past a week the totals come by the day, and those days are UTC's.
  const unit = to - from <= DAY_MS ? "hour" : str(range.step) === "day" ? "UTC day" : "local day"
  const at = starts(from, to, unit)
  const sums = at.map(() => ({ requests: 0, errors: 0 }))
  for (const p of records(report.series)) {
    const t = parseRFC3339(str(p.t))?.getTime()
    const sum = t === undefined ? undefined : sums[at.findLastIndex((start) => start <= t)]
    if (sum === undefined) continue
    sum.requests += num(p.requests)
    sum.errors += num(p.failed) + num(p.refused)
  }
  const most = Math.max(0, ...sums.map((s) => s.requests))
  if (most === 0) return undefined
  const format = new Intl.DateTimeFormat("en-US", {
    ...(unit === "hour" ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : {}),
    ...(unit === "UTC day" ? { timeZone: "UTC" } : {}),
    month: "short",
    day: "numeric"
  })
  const slot = WIDTH / at.length
  const round = (n: number) => Math.round(n * 100) / 100
  const bars = sums.map((s, i): Bar => {
    const height = s.requests === 0 ? 0 : Math.max(2, (s.requests / most) * HEIGHT)
    return {
      Label: format.format(at[i]),
      Requests: s.requests,
      Errors: s.errors,
      X: round((i + GAP / 2) * slot),
      Y: round(HEIGHT - height),
      W: round(slot * (1 - GAP)),
      H: round(height),
      SlotX: round(i * slot),
      SlotW: round(slot)
    }
  })
  return {
    Unit: unit === "hour" ? "hour" : "day",
    Bars: bars,
    Most: most,
    MostLabel: bars.find((b) => b.Requests === most)?.Label ?? "",
    First: bars[0]?.Label ?? "",
    Last: bars.at(-1)?.Label ?? ""
  }
}
