// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Usage and activity (usagepage.go): hourly totals, read and changed through /_localbase/usage as
 * the signed-in person, so the API's scopes apply.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import * as Usage from "../usage/usage.ts"
import { type Data, type UI, apiError, parseJSON } from "./core.ts"
import { type Req, type Res, httpError, queryEscape } from "./http.ts"
import { sprintf } from "./template/values.ts"

/** What this is, on every state of the page. */
export const USAGE_NOTE_LINE =
  "Counts only, stored on this computer, never prompts or replies; turn off or clear any time"

export interface UsageChoice {
  Value: string
  Label: string
  URL: string
  Current: boolean
}

/** One level's numbers, ready to show. */
export interface UsageFigures {
  Requests: string
  Errors: string
  ErrorRate: string
  Cancelled: string
  InputTokens: string
  OutputTokens: string
  P50: string
  P95: string
  P99: string
  PartialTokens: boolean
  WithTokens: string
}

export interface UsageRow {
  Who: string
  Model: string
  Route: string
  Stats: UsageFigures
}

export const figures = (s: Usage.Stats): UsageFigures => {
  const f: UsageFigures = {
    Requests: groupDigits(s.requests),
    Errors: groupDigits(s.failed + s.refused),
    Cancelled: groupDigits(s.cancelled),
    ErrorRate: sprintf("%.1f%%", [s.errorRate * 100]),
    InputTokens: groupDigits(s.inputTokens),
    OutputTokens: groupDigits(s.outputTokens),
    PartialTokens: s.requestsWithTokens < s.requests,
    WithTokens: groupDigits(s.requestsWithTokens),
    P50: "n/a",
    P95: "n/a",
    P99: "n/a"
  }
  const l = s.latencyMs
  if (l.p50 !== null) {
    f.P50 = approxMs(l.p50)
    f.P95 = approxMs(l.p95 ?? 0)
    f.P99 = approxMs(l.p99 ?? 0)
  }
  return f
}

export const groupDigits = (n: number): string => {
  let s = Math.trunc(n).toString()
  for (let i = s.length - 3; i > 0; i -= 3) s = s.slice(0, i) + "," + s.slice(i)
  return s
}

/** A percentile marked as what it is: within about 12%. */
export const approxMs = (v: number): string => (v >= 1000 ? sprintf("~%.1f s", [v / 1000]) : sprintf("~%.0f ms", [v]))

export const usagePage = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    yield* u.render(r, w, "usage", yield* usageData(u, r, "", ""))
  })

/** Go's url.Values.Encode: keys sorted. */
const encode = (q: Record<string, string>): string =>
  Object.keys(q)
    .sort()
    .map((k) => queryEscape(k) + "=" + queryEscape(q[k] ?? ""))
    .join("&")

const num = (v: unknown): number => (typeof v === "number" ? v : 0)
const nullable = (v: unknown): number | null => (typeof v === "number" ? v : null)

/** The figures of one level of a report, as encoding/json reads them (missing fields are zero). */
const statsOf = (o: Record<string, unknown>): Usage.Stats => {
  const l = typeof o.latencyMs === "object" && o.latencyMs !== null ? (o.latencyMs as Record<string, unknown>) : {}
  return {
    requests: num(o.requests),
    failed: num(o.failed),
    refused: num(o.refused),
    cancelled: num(o.cancelled),
    errorRate: num(o.errorRate),
    inputTokens: num(o.inputTokens),
    outputTokens: num(o.outputTokens),
    requestsWithTokens: num(o.requestsWithTokens),
    latencyMs: {
      p50: nullable(l.p50),
      p95: nullable(l.p95),
      p99: nullable(l.p99),
      approximate: l.approximate === true
    },
    queueWaitMsAvg: num(o.queueWaitMsAvg)
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export const usageData = (u: UI, r: Req, notice: string, failure: string) =>
  Effect.gen(function* () {
    const p = u.caller(r)
    const can = (perm: string) => Auth.can(p, perm)
    const canSeeAll = u.d.noAuth === true || Usage.canSeeAll(can)
    const canManage = u.d.noAuth === true || Usage.canChange(can)
    let rng = r.formValue("range")
    if (!["24h", "7d", "30d"].includes(rng)) rng = "7d"
    let scope = r.formValue("scope")
    if (scope !== "all" || !canSeeAll) scope = "self"
    let group = r.formValue("group")
    const allowed = ["model", "route"]
    if (scope === "all") allowed.push("principal")
    if (!allowed.includes(group)) group = ""
    const link = (rngV: string, scopeV: string, groupV: string) => {
      const q: Record<string, string> = { range: rngV, scope: scopeV }
      if (groupV !== "") q.group = groupV
      return "/app/usage?" + encode(q)
    }
    const choices = (
      values: ReadonlyArray<string>,
      labels: ReadonlyArray<string>,
      current: string,
      url: (v: string) => string
    ): Array<UsageChoice> =>
      values.map((v, i) => ({ Value: v, Label: labels[i] ?? "", URL: url(v), Current: v === current }))
    const data: Data = {
      Note: USAGE_NOTE_LINE,
      Scope: scope,
      CanSeeAll: canSeeAll,
      CanManage: canManage,
      Range: rng,
      Group: group,
      Ranges: choices(["24h", "7d", "30d"], ["24 hours", "7 days", "30 days"], rng, (v) => link(v, scope, group)),
      Scopes: choices(["self", "all"], ["Yours", "Everything"], scope, (v) => link(rng, v, "")),
      Notice: notice,
      Error: failure
    }
    const [groupValues, groupLabels] =
      scope === "all"
        ? [
            ["", "principal", "model", "route"],
            ["Total", "Who", "Model", "Route"]
          ]
        : [
            ["", "model", "route"],
            ["Total", "Model", "Route"]
          ]
    data.Groups = choices(groupValues, groupLabels, group, (v) => link(rng, scope, v))

    const q: Record<string, string> = { range: rng, scope }
    if (group !== "") q.group = group
    const res = yield* u.call(r, "GET", "/_localbase/usage?" + encode(q), "", undefined)
    const parsed = res.status === 200 ? parseJSON(res.body) : { ok: false as const }
    if (!parsed.ok || !isObject(parsed.value)) {
      const msg = apiError(res)
      data.LoadError = msg !== "" ? msg : "Could not read usage. Try again."
      return data
    }
    const report = parsed.value
    const totals = statsOf(isObject(report.totals) ? report.totals : {})
    data.Usage = report
    data.Recording = report.recording === true
    data.RetentionDays = num(report.retentionDays)
    data.Empty = totals.requests === 0
    data.Totals = figures(totals)
    const rows: Array<UsageRow> = []
    for (const g of Array.isArray(report.groups) ? report.groups : []) {
      if (!isObject(g)) continue
      const row: UsageRow = { Who: "", Model: "", Route: "", Stats: figures(statsOf(g)) }
      if (isObject(g.principal)) {
        const pr = g.principal
        row.Who = usageWho({
          kind: typeof pr.kind === "string" ? pr.kind : "",
          id: typeof pr.id === "string" ? pr.id : "",
          name: typeof pr.name === "string" ? pr.name : ""
        })
      }
      if (typeof g.model === "string") row.Model = g.model === "" ? "No model named" : g.model
      if (typeof g.route === "string") row.Route = g.route
      rows.push(row)
    }
    data.Rows = rows
    return data
  })

/** A key's name, or an opaque id. A browser identity has no name here, because none is stored. */
export const usageWho = (p: Usage.Principal): string => {
  if (p.name !== undefined && p.name !== "") return p.name
  if (p.kind === "browser") {
    let id = p.id.startsWith("browser:") ? p.id.slice("browser:".length) : p.id
    if (id.length > 8) id = id.slice(0, 8)
    return "Signed-in person " + id
  }
  if (p.kind === "local") return "This computer"
  return p.id
}

const asBody = (r: Req) => {
  r.headers.set("HX-Request", "true")
  r.headers.set("HX-Target", "usage-body")
}

/** usageChange sends a change to the API, which applies its own permission check. */
export const usageChange = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const f = (k: string) => r.postFormValue(k)
    let body: Data
    let notice: string
    switch (f("action")) {
      case "clear":
        body = { action: "clear" }
        notice = "Usage totals cleared."
        break
      case "retention": {
        const days = atoi(f("days").trim())
        if (days === undefined) {
          asBody(r)
          yield* u.render(r, w, "usage", yield* usageData(u, r, "", "Keep totals for a whole number of days."))
          return
        }
        body = { action: "set-retention", days }
        notice = `Saved. Totals are kept for ${days} days.`
        break
      }
      case "recording": {
        const on = f("enabled") === "on"
        body = { action: "set-recording", enabled: on }
        notice = on
          ? "Recording is on."
          : "Recording is off. Nothing new is counted, and what exists stays until you clear it or it ages out."
        break
      }
      default:
        httpError(w, "Bad Request", 400)
        return
    }
    const { msg } = yield* u.apiCall(r, "POST", "/_localbase/usage", body)
    if (msg !== "") notice = ""
    asBody(r)
    yield* u.render(r, w, "usage", yield* usageData(u, r, notice, msg))
  })

/** Go's strconv.Atoi: an optional sign and decimal digits, within 64 bits. */
export const atoi = (s: string): number | undefined => {
  if (!/^[+-]?\d+$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : undefined
}
