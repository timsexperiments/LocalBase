// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `usage` (cmd/localbase/usage.go): requests, tokens, errors and latency, and the totals' settings. */
import { Effect, Result } from "effect"
import { type Ctx, inputf, type Writer } from "../cli/cli.ts"
import { errorText } from "../cli/printable.ts"
import * as instance from "../instance/instance.ts"
import { goFixed1 } from "../obs/read.ts"
import * as root from "../root/root.ts"
import type { Owner } from "../root/lock.ts"
import { printable } from "../termsafe/termsafe.ts"
import * as usage from "../usage/usage.ts"
import { type Cmd, structDeep, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"

/** The one line that says what this is, here and on the page (DESIGN §32.1). */
export const USAGE_NOTE = "Counts only, stored on this computer, never prompts or replies; turn off or clear any time"

export const usageCommand = (): Cmd => ({
  name: "usage",
  summary: "Show requests, tokens, errors and latency",
  options: [
    { name: "range", value: "<24h|7d|30d>", help: "How far back; defaults to 7d" },
    { name: "from", value: "<time>", help: "Start, RFC 3339, instead of --range" },
    { name: "to", value: "<time>", help: "End, RFC 3339, instead of --range" },
    { name: "by", value: "<key|model|route>", repeatable: true, help: "Break down by this" },
    { name: "key", value: "<id>", help: "One key or person" },
    { name: "model", value: "<id>", help: "One model" },
    { name: "route", value: "<route>", help: "One route" }
  ],
  examples: ["local-base usage", "local-base usage --range 30d --by key --by model", "local-base usage clear --yes"],
  run: withEnv(runUsage),
  sub: [
    {
      name: "clear",
      summary: "Remove the totals",
      options: [
        { name: "before", value: "<time>", help: "Only what is older than this, RFC 3339" },
        { name: "yes", alias: "y", bool: true, help: "Confirm" }
      ],
      run: withEnv(runUsageClear)
    },
    {
      name: "retention",
      summary: "Keep totals for this many days",
      usage: "<days>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv(runUsageRetention)
    },
    {
      name: "recording",
      summary: "Turn counting on or off",
      usage: "<on|off>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv(runUsageRecording)
    }
  ]
})

function runUsage(c: Ctx, e: Env) {
  return Effect.gen(function* () {
    const groups: Array<string> = []
    for (const by of c.strings("by")) {
      if (by === "key") groups.push("principal")
      else if (by === "model" || by === "route") groups.push(by)
      else return yield* inputf("by: expected key, model or route")
    }
    const route = c.string("route")
    if (route !== "" && !usage.ROUTES.includes(route)) {
      return yield* inputf(`route: expected one of ${usage.ROUTES.join(", ")}`)
    }
    const rng = usage.parseRange(c.string("range"), c.string("from"), c.string("to"), new Date())
    if (Result.isFailure(rng)) return yield* inputf(rng.failure.message)
    const rec = yield* usage.Recorder.make(storeOf(e))
    const q: usage.Query = {
      from: rng.success.from,
      to: rng.success.to,
      group: groups,
      ...(c.string("key") !== "" ? { principal: c.string("key") } : {}),
      ...(c.string("model") !== "" ? { model: c.string("model") } : {}),
      ...(route !== "" ? { route } : {})
    }
    const report: usage.Report = { ...(yield* rec.report(q)), scope: "all" }
    if (!c.global.json) {
      const err = printUsage(c, report)
      if (err !== undefined) return yield* Effect.fail(err)
    }
    return structDeep(usage.reportJSON(report))
  })
}

/** A string's width as text/tabwriter counts it: in runes. */
const runes = (s: string): number => [...s].length

/**
 * text/tabwriter with minwidth 0, padding 2 and spaces, for a table whose rows all have the same
 * cells: every cell but the last in a row is padded to its column's widest cell plus 2.
 */
export const tabulate = (rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const widths: Array<number> = []
  for (const row of rows) {
    row.slice(0, -1).forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, runes(cell))
    })
  }
  return rows
    .map(
      (row) =>
        row
          .map((cell, i) => (i < row.length - 1 ? cell + " ".repeat((widths[i] ?? 0) + 2 - runes(cell)) : cell))
          .join("") + "\n"
    )
    .join("")
}

/** The report for a person; an Error when the table could not be written. */
export const printUsage = (c: Ctx, r: usage.Report): Error | undefined => {
  if (r.totals.requests === 0) c.info`No requests in this period.`
  else {
    const t = r.totals
    c.info`${count(t.requests)} requests, ${count(t.failed + t.refused)} errors (${goFixed1(t.errorRate * 100)}%), ${count(t.cancelled)} cancelled`
    c.info`Tokens: ${count(t.inputTokens)} in, ${count(t.outputTokens)} out, from the ${count(t.requestsWithTokens)} requests that reported them`
    if (t.latencyMs.p50 !== null) {
      c.info`Latency, approximately: ${ms(t.latencyMs.p50)} p50, ${ms(t.latencyMs.p95 ?? 0)} p95, ${ms(t.latencyMs.p99 ?? 0)} p99`
    }
  }
  if (r.groups.length > 0) {
    c.info``
    const w: Writer = c.global.json ? c.stderr : c.stdout
    const rows: Array<Array<string>> = [
      ["WHO", "MODEL", "ROUTE", "REQUESTS", "ERRORS", "TOKENS IN", "TOKENS OUT", "P95"]
    ]
    for (const g of r.groups) {
      const who = g.principal !== undefined ? principalLabel(g.principal) : "-"
      const model = g.model !== undefined && g.model !== "" ? g.model : "-"
      const route = g.route ?? "-"
      const p95 = g.latencyMs.p95 !== null ? ms(g.latencyMs.p95) : "-"
      rows.push([
        printable(who),
        printable(model),
        printable(route),
        count(g.requests),
        count(g.failed + g.refused),
        count(g.inputTokens),
        count(g.outputTokens),
        p95
      ])
    }
    try {
      w.write(tabulate(rows))
    } catch (err) {
      return commandError(`could not write the usage table: ${errorText(err)}`)
    }
  }
  c.info``
  c.info`Recording is ${r.recording ? "on" : "off"}. Totals are kept for ${r.retentionDays} days.`
  c.info`${USAGE_NOTE}.`
  return undefined
}

/**
 * A key's name and id, or an opaque id: there is no name for a browser identity, because none was
 * stored.
 */
export const principalLabel = (p: usage.Principal): string => {
  if (p.name !== undefined && p.name !== "") return `${p.name} (${p.id})`
  // Go slices bytes; ids are ASCII.
  if (p.id.length > 20) return p.id.slice(0, 20) + "…"
  return p.id
}

/** A count with thousands separators. */
export const count = (n: number): string => {
  const neg = n < 0
  let s = String(Math.abs(Math.trunc(n)))
  for (let i = s.length - 3; i > 0; i -= 3) s = s.slice(0, i) + "," + s.slice(i)
  return (neg ? "-" : "") + s
}

/** fmt's %.0f: rounded half to even. */
const fixed0 = (v: number): string => {
  const f = Math.floor(v)
  const d = v - f
  const r = d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f
  return String(r + 0)
}

/** A latency in ms, or in seconds from 1000 ms. */
export const ms = (v: number): string => (v >= 1000 ? `${goFixed1(v / 1000)} s` : `${fixed0(v)} ms`)

const runUsageClear = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    if (!c.bool("yes")) return yield* inputf("clear removes usage totals. Re-run with --yes to confirm.")
    const body: Record<string, unknown> = { action: "clear" }
    let before: Date | undefined
    const v = c.string("before")
    if (v !== "") {
      before = usage.parseRFC3339(v)
      if (before === undefined) return yield* inputf("before: expected an RFC 3339 time")
      body["before"] = v
    }
    const out = yield* usageWrite(e, body, (r) => r.clear(before))
    c.info`Cleared the usage totals.`
    return out
  })

const runUsageRetention = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const arg = c.args[0] ?? ""
    // strconv.Atoi: decimal digits with an optional sign, within Go's 64-bit int.
    if (!/^[+-]?\d+$/.test(arg)) return yield* inputf("days: expected a whole number")
    const whole = BigInt(arg)
    if (whole < -(2n ** 63n) || whole >= 2n ** 63n) return yield* inputf("days: expected a whole number")
    const days = Number(whole)
    if (days < 1 || days > 365) return yield* inputf(new usage.InvalidRetention({ days }).message)
    const out = yield* usageWrite(e, { action: "set-retention", days }, (r) => r.setRetention(days))
    c.info`Usage totals are now kept for ${days} days.`
    return out
  })

const runUsageRecording = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const arg = c.args[0] ?? ""
    if (arg !== "on" && arg !== "off") return yield* inputf("recording: expected on or off")
    const on = arg === "on"
    const out = yield* usageWrite(e, { action: "set-recording", enabled: on }, (r) => r.setRecording(on))
    c.info`Usage recording is ${arg}.`
    return out
  })

/** A usage change, through the gateway or to the database. */
const usageWrite = <E>(e: Env, body: Record<string, unknown>, direct: (r: usage.Recorder) => Effect.Effect<void, E>) =>
  writeThroughGateway(
    e,
    "/_localbase/usage",
    body,
    Effect.gen(function* () {
      const rec = yield* usage.Recorder.make(storeOf(e))
      yield* direct(rec)
      const action = typeof body["action"] === "string" ? body["action"] : ""
      yield* e.audit.change("usage", action, "usage", "")
      const { recording, retentionDays } = rec.settings()
      const out: Record<string, unknown> = { recording, retentionDays, cleared: body["action"] === "clear" }
      return out
    })
  )

/**
 * Makes a change without going behind a running gateway's back (DESIGN §32.4): with one running, the
 * change goes through it, and otherwise this refuses. It writes the database only when no gateway has
 * the root.
 */
export const writeThroughGateway = <E, R>(
  e: Env,
  route: string,
  body: Record<string, unknown>,
  direct: Effect.Effect<Record<string, unknown>, E, R>
) =>
  Effect.gen(function* () {
    // A write goes only to a proven gateway.
    const { client, state, detail } = yield* instance.dial(e.root)
    if (state === "active" && client !== undefined) return yield* throughGateway(e.root.dir, client, route, body)
    if (state === "missing" || state === "stale") {
      const out = yield* direct
      out["via"] = "database"
      return out
    }
    return yield* Effect.fail(
      commandError(
        `Cannot tell whether a gateway is running on this root: ${detail === "" ? "its lock could not be read" : detail}. Nothing changed.`
      )
    )
  })

/**
 * For a change that needs the gateway stopped, since with none running it writes to the database
 * directly. Stopping the service also disables it, so this says how to get it back. A gateway started
 * with serve isn't the service, and `stop` refuses it, so this doesn't name that for one.
 */
export const stopGatewayAdvice = (rootDir: string, owner: Owner | undefined): Effect.Effect<string> =>
  Effect.map(root.defaultRootNote(rootDir), (note) => {
    const start = " Nothing changed." + note
    if (owner !== undefined && owner.serviceId === "") {
      return (
        start +
        " Try again, or stop the gateway where it is running, with Ctrl-C or by ending that process. The service commands don't control it."
      )
    }
    const q = root.shellQuote(rootDir)
    return `${start} Try again, or stop the gateway first: local-base --root ${q} stop. That also disables the service, until you run: local-base --root ${q} start`
  })

const throughGateway = (rootDir: string, gw: instance.Client, route: string, body: Record<string, unknown>) =>
  Effect.gen(function* () {
    const stopIt = yield* stopGatewayAdvice(rootDir, gw.owner)
    const a = yield* Effect.result(gw.post(route, body, { timeoutMs: 10_000 }))
    if (a._tag === "Failure") {
      return yield* Effect.fail(commandError("A gateway is running on this root, but it did not answer." + stopIt))
    }
    let out: unknown
    let decoded = a.success.status === 200
    if (decoded) {
      try {
        out = a.success.decode()
      } catch {
        decoded = false
      }
    }
    if (!decoded || typeof out !== "object" || out === null || Array.isArray(out)) {
      return yield* Effect.fail(
        commandError(
          `The gateway running on this root did not accept the change (HTTP ${a.success.status}). It may be an older build, or not reachable from this computer's loopback address.${stopIt}`
        )
      )
    }
    const m = { ...(out as Record<string, unknown>) } // a JSON object, checked above
    delete m["object"]
    m["via"] = "gateway"
    return m
  })
