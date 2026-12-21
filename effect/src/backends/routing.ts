// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Routing (internal/backends/routing.go, selection.go): the versioned rule table turns ratings into
 * an automatic recommendation, and a stored per-device choice combines with fresh detection into
 * the selection that runs a model on this device.
 *
 * routing.json, per platform, lists the order automatic selection tries backends: a backend id, or
 * "engine:<name>" for any backend of that engine. Backends no rule names are never chosen
 * automatically, only by hand.
 */
import * as J from "../models/gojson.ts"
import type { Inspection } from "../models/inspect.ts"
import { variantById, type Model, type Variant } from "../models/model.ts"
import { automaticFor, type Registry } from "./definition.ts"
import { assess, findingCodec, plausible, ratingRank, type Finding } from "./detect.ts"
import { installOf, lookup, MISSING, type Host } from "./host.ts"

/** Variant id -> its file inspection. */
export type Inspections = ReadonlyMap<string, Inspection>

/** The backend ids automatic selection tries on host h, in order. */
export const preference = (r: Registry, h: Host): Array<string> => {
  let prefer: ReadonlyArray<string> = []
  for (const rule of r.routing().rules) {
    if ((rule.os === h.os || rule.os === "*") && (rule.arch === h.arch || rule.arch === "*")) {
      prefer = rule.prefer
      break
    }
  }
  const out: Array<string> = []
  for (const p of prefer) {
    if (p.startsWith("engine:")) {
      const engine = p.slice("engine:".length)
      for (const d of r.all()) if (d.engine === engine && !out.includes(d.id)) out.push(d.id)
      continue
    }
    if (r.get(p) !== undefined && !out.includes(p)) out.push(p)
  }
  return out
}

/** The automatic choice and every option with its finding. */
export interface Recommendation {
  /** Empty when nothing plausible was found. */
  readonly backendId: string
  readonly variantId: string
  /**
   * Every registered backend: recommended first, then other plausible ones, then the rest. Each is
   * selectable.
   */
  readonly options: ReadonlyArray<Finding>
}

/** encoding/json of a Recommendation. */
export const recommendationCodec: J.Codec<Recommendation> = J.struct<Recommendation>(
  "Recommendation",
  "backends.Recommendation",
  {
    backendId: J.field(J.string),
    variantId: J.field(J.string),
    options: J.field(J.slice(findingCodec))
  }
)

const better = (a: Finding, b: Finding): boolean => {
  const ra = ratingRank(a.rating)
  const rb = ratingRank(b.rating)
  if (ra !== rb) return ra > rb
  return a.missing.length < b.missing.length
}

const assessWith =
  (m: Model, h: Host, inspections: Inspections | undefined) =>
  (r: Registry, id: string, v: Variant): Finding => {
    const d = r.get(id)
    if (d === undefined) throw new Error(`backend ${id} is not registered`) // callers pass registered ids
    const inspection = inspections?.get(v.id)
    return inspection === undefined ? assess(m, v, d, h) : assess(m, inspection.variant, d, h, inspection.missing)
  }

/**
 * Applies the routing rules to model m. inspections maps variant ids to their file inspection (for
 * missing files); a variant without one is rated on its record alone.
 */
export const recommend = (r: Registry, m: Model, h: Host, inspections?: Inspections): Recommendation => {
  const rate = assessWith(m, h, inspections)
  let backendId = ""
  let variantId = ""
  const order = preference(r, h)
  for (const id of order) {
    const d = r.get(id)
    // Automatic selection only picks something that can run here and may be picked.
    if (d === undefined || installOf(h, id) === MISSING || lookup(h.unpinned, id) === true || !automaticFor(d, m)) {
      continue
    }
    for (const v of m.variants) {
      const f = rate(r, id, v)
      if (plausible(f.rating) && f.drops.length === 0) {
        backendId = id
        variantId = f.variantId
        break
      }
    }
    if (backendId !== "") break
  }
  // Every backend appears once, with its best variant.
  const options: Array<Finding> = []
  for (const d of r.all()) {
    let best: Finding | undefined
    for (const v of m.variants) {
      const f = rate(r, d.id, v)
      if (d.id === backendId && f.variantId !== variantId) continue
      if (best === undefined || better(f, best)) best = f
    }
    // Go appends *best, which panics for a model with no variants; a record always has one.
    if (best !== undefined) options.push(best)
  }
  const rank = new Map(order.map((id, i) => [id, i] as const))
  const position = (f: Finding): number => (f.backendId === backendId ? -1 : (rank.get(f.backendId) ?? rank.size))
  // Recommended first; the rest by rating, then by the routing order. Stable, as Go's SliceStable.
  options.sort((a, b) => {
    const ra = ratingRank(a.rating)
    const rb = ratingRank(b.rating)
    if (ra !== rb && a.backendId !== backendId && b.backendId !== backendId) return rb - ra
    return position(a) - position(b)
  })
  return { backendId, variantId, options }
}

// ---- selection ----------------------------------------------------------------------------------

/** Modes of a selection. */
export const MODE_AUTO = "auto"
export const MODE_MANUAL = "manual"

/**
 * The stored, per-device selection. Automatic mode stores nothing; a manual choice keeps its backend
 * id even if that backend disappears.
 */
export interface Choice {
  readonly mode: string
  readonly backendId: string
  readonly variantId: string
}

/** encoding/json of a Choice. */
export const choiceCodec: J.Codec<Choice> = J.struct<Choice>("Choice", "backends.Choice", {
  mode: J.field(J.string),
  backendId: J.field(J.string),
  variantId: J.field(J.string, true)
})

/** What runs a model on this device right now. */
export interface Selection {
  readonly mode: string
  /** empty: no backend selected */
  readonly backendId: string
  readonly variantId: string
  /**
   * A manual choice names a backend that is no longer registered. Nothing is substituted; the person
   * picks a replacement.
   */
  readonly unavailable: boolean
  /** Rates the selected backend and variant (undefined when none). */
  readonly finding: Finding | undefined
  /**
   * The selected variant's files that are not present, and their known size; selecting another
   * engine never swaps files silently.
   */
  readonly needsDownload: ReadonlyArray<string>
  readonly downloadBytes: number
  /** The automatic result, shown even in manual mode. */
  readonly recommendation: Recommendation
}

/** encoding/json of a Selection. */
export const selectionCodec: J.Codec<Selection> = J.struct<Selection>("Selection", "backends.Selection", {
  mode: J.field(J.string),
  backendId: J.field(J.string),
  variantId: J.field(J.string),
  unavailable: J.field(J.bool),
  finding: J.field(J.ptr(findingCodec)),
  needsDownload: J.field(J.slice(J.string), true),
  downloadBytes: J.field(J.int("int64"), true),
  recommendation: J.field(recommendationCodec)
})

/** Combines the stored choice with fresh detection. */
export const resolve = (
  r: Registry,
  m: Model,
  h: Host,
  inspections: Inspections | undefined,
  c: Choice | undefined
): Selection => {
  const recommendation = recommend(r, m, h, inspections)
  let s: Selection = {
    mode: MODE_AUTO,
    backendId: "",
    variantId: "",
    unavailable: false,
    finding: undefined,
    needsDownload: J.NIL,
    downloadBytes: 0,
    recommendation
  }
  if (c === undefined || c.mode !== MODE_MANUAL) {
    s = { ...s, backendId: recommendation.backendId, variantId: recommendation.variantId }
  } else {
    s = { ...s, mode: MODE_MANUAL, backendId: c.backendId, variantId: c.variantId }
    if (r.get(c.backendId) === undefined) return { ...s, unavailable: true }
    if (s.variantId === "" || variantById(m, s.variantId) === undefined) {
      // The best-rated variant for the chosen backend.
      for (const f of recommendation.options) if (f.backendId === c.backendId) s = { ...s, variantId: f.variantId }
    }
  }
  const d = r.get(s.backendId)
  if (s.backendId === "" || d === undefined) return s
  const v = variantById(m, s.variantId)
  if (v === undefined) return s
  const inspection = inspections?.get(v.id)
  const rated = inspection?.variant ?? v
  const missing = inspection?.missing ?? J.NIL
  s = { ...s, finding: assess(m, rated, d, h, missing) }
  if (missing.length > 0) {
    let bytes = 0
    for (const a of rated.artifacts) for (const name of missing) if (a.filename === name) bytes += a.sizeBytes
    s = { ...s, needsDownload: missing, downloadBytes: bytes }
  }
  return s
}
