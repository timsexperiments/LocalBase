// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Usage's bars: what each one counts, whatever steps the API answers in. */
import { expect, test } from "bun:test"
import { usageChart } from "../../src/web/usageChart.ts"
import { expectText, openApp } from "./harness.ts"

const report = (from: string, to: string, step: string, series: ReadonlyArray<readonly [string, number, number]>) => ({
  range: { from, to, step },
  series: series.map(([t, requests, failed]) => ({ t, requests, failed, refused: 1 }))
})

test("a day is drawn by the hour, the empty hours included", () => {
  const day = report("2026-11-01T13:00:00Z", "2026-11-02T13:00:00Z", "hour", [
    ["2026-11-01T13:00:00Z", 5, 0],
    ["2026-11-02T12:00:00Z", 20, 2]
  ])
  const { Bars, Most, Unit } = usageChart(day)!
  expect([Unit, Bars.length, Most]).toEqual(["hour", 24, 20])
  expect(Bars.map((b) => b.Requests)).toEqual([5, ...Array.from({ length: 22 }, () => 0), 20])
  expect([Bars[0]!.H, Bars[1]!.H, Bars[23]!.H, Bars[23]!.Errors]).toEqual([25, 0, 100, 3])
})

test.each([
  ["a week of hours", "2026-10-26T13:00:00Z", "2026-11-02T13:00:00Z", "hour", 8],
  ["a month of days", "2026-10-03T13:00:00Z", "2026-11-02T13:00:00Z", "day", 31]
])("%s is drawn by the day, and nothing is lost", (_, from, to, step, most) => {
  const first = step === "day" ? "2026-10-03T00:00:00Z" : from
  const chart = usageChart(
    report(from, to, step, [
      [first, 3, 0],
      ["2026-10-30T00:00:00Z", 4, 0],
      ["2026-11-02T00:00:00Z", 5, 0]
    ])
  )!
  expect(chart.Unit).toBe("day")
  expect(chart.Bars.length).toBeLessThanOrEqual(most)
  expect(chart.Bars.reduce((n, b) => n + b.Requests, 0)).toBe(12)
})

test("nothing is drawn without a range or a request", () => {
  expect(usageChart({ series: [] })).toBeUndefined()
  expect(usageChart(report("2026-11-01T13:00:00Z", "2026-11-02T13:00:00Z", "hour", []))).toBeUndefined()
})

test("the page has the bars and the same figures as a table", async () => {
  const day = report("2026-11-01T13:00:00Z", "2026-11-02T13:00:00Z", "hour", [["2026-11-01T13:00:00Z", 1234, 0]])
  const app = openApp({ api: { "/_localbase/usage": { ...day, recording: true, totals: { requests: 1234 } } } })
  const { body } = await app.get("/app/usage?range=24h")
  expectText(body, [`<svg`, `1,234 requests, 1 error</title>`, `<td class="py-1 text-right">1,234</td>`])
})
