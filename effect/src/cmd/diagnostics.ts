// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `diagnostics` (cmd/localbase/diagnostics.go): a redacted diagnostics bundle. */
import { Effect } from "effect"
import { type Ctx, inputf } from "../cli/cli.ts"
import { collect, outputPath, writeArchive } from "../diagnostics/diagnostics.ts"
import { number as jsNumber } from "../jsjson/jsjson.ts"
import { capabilityLabel } from "../meta/labels.ts"
import * as root from "../root/root.ts"
import { Manager } from "../service/manager.ts"
import { printable, printableASCII } from "../termsafe/termsafe.ts"
import type { Cmd } from "./common.ts"
import { hostFor } from "./env.ts"

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)
const obj = (v: unknown): Obj => (isObj(v) ? v : {})
const list = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : [])

/** Go's %v of a decoded JSON value. */
const v = (x: unknown): string => {
  if (x === undefined || x === null) return "<nil>"
  if (Array.isArray(x)) return "[" + x.map(v).join(" ") + "]"
  if (typeof x === "number") return jsNumber(x)
  return String(x)
}

/** A capability mismatch in one line. */
export const formatMismatch = (m: Obj): string => {
  if ("unsupportedReason" in m) {
    return `${v(m["id"])} (verified unsupported: ${v(m["unsupportedReason"])}; using ${v(m["effective"])})`
  }
  const sources = [`declared ${v(m["declared"])}`]
  for (const [k, label] of [
    ["detected", "detected"],
    ["runtime", "runtime"],
    ["verified", "round-trip"]
  ] as const) {
    if (k in m) sources.push(`${label} ${v(m[k])}`)
  }
  return `${v(m["id"])} (${sources.join(", ")}; using ${v(m["effective"])})`
}

/** The models summary printed beside the bundle. */
export const printDiagnosticModels = (c: Ctx, data: Obj): void => {
  const feed = obj(data["catalogFeed"])
  if (feed["enabled"] === true) {
    const added = list(feed["added"])
    const f = feed["fetchedAt"]
    const fetched = typeof f === "string" && f !== "" ? "fetched " + f : "never downloaded"
    const stale = feed["stale"] === true ? ", stale" : ""
    const e = feed["lastError"]
    const lastErr = typeof e === "string" && e !== "" ? "; last error: " + e : ""
    c.info`Catalog feed: ${printableASCII(v(feed["url"]))} (${added.length} community model(s), ${fetched}${stale})${lastErr}`
  } else {
    c.info`Catalog feed: off`
  }
  for (const i of list(data["catalogIssues"])) {
    const o = obj(i)
    c.info`Catalog file skipped (${v(o["tier"])}): ${v(o["file"])}: ${v(o["message"])}`
  }
  for (const m of list(data["models"])) {
    const o = obj(m)
    const id = v(o["id"])
    const mem = obj(o["memory"])
    const gb = typeof mem["minimumGb"] === "number" ? jsNumber(mem["minimumGb"]) : "0"
    c.info`Memory for ${id}: ${gb} GB (${v(mem["source"])}), ${v(mem["verdict"])}`
    const trust = o["trust"]
    if (trust !== "qualified") {
      const patched = list(o["patchedFields"])
      const changed = patched.length > 0 ? "; changed " + patched.map(v).join(", ") : ""
      c.info`Catalog trust for ${id}: ${v(trust)} (${v(o["catalogTier"])} tier${changed})`
    }
    for (const u of list(o["unsupportedCapabilities"])) {
      const uo = obj(u)
      c.info`Verified unsupported for ${id}: ${capabilityLabel(v(uo["id"]))} (${v(uo["reason"])})`
    }
    const mismatches = list(o["capabilityMismatches"])
    if (mismatches.length === 0) continue
    c.info`Capability mismatch for ${id}: ${mismatches.map((x) => formatMismatch(obj(x))).join("; ")}`
  }
}

const runDiagnostics = (c: Ctx) =>
  Effect.gen(function* () {
    const requested = c.string("output")
    if (c.has("output") && (requested === "" || Buffer.byteLength(requested) > 4096)) {
      return yield* inputf("output: Too small: expected string to have >=1 characters")
    }
    const dir = yield* root.canonical(yield* root.resolve(c.global.root))
    const svc = yield* Manager.make
    const b = yield* collect(dir, svc, yield* hostFor)
    if (b.databaseErr !== undefined && b.databaseErr !== null) {
      c.error`Could not read this root's database: ${printable(b.databaseErr instanceof Error ? b.databaseErr.message : String(b.databaseErr))}`
    }
    const path = yield* Effect.fromResult(outputPath(requested))
    const size = yield* writeArchive(path, b.entries)
    c.info`Created diagnostics bundle: ${path}`
    for (const line of b.problems) c.info`Could not read: ${line}`
    if (b.unfinished !== "") c.info`${b.unfinished}`
    if (b.serviceStderr !== undefined) {
      c.info`Service stderr: ${b.serviceStderr.bytes} bytes captured at ${b.serviceStderr.path}. It holds unredacted gateway crash output, so the bundle records only its size; review it before sharing.`
    }
    if (b.models !== undefined) printDiagnosticModels(c, b.models)
    return { archive: { path, entries: b.entries.length, bytes: size } }
  })

export const diagnosticsCommand = (): Cmd => ({
  name: "diagnostics",
  summary: "Create a redacted LocalBase diagnostics bundle",
  examples: ["local-base diagnostics", "local-base diagnostics --output report.zip"],
  options: [{ name: "output", value: "<path.zip>", help: "Output ZIP path" }],
  run: runDiagnostics
})
