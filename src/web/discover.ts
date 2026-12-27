// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Get models: the catalog, and Hugging Face discovery over
 * /_localbase/model-discovery as the signed-in person. Search is a GET with the query in the URL;
 * the card actions are htmx POSTs that redraw the part of the card they change.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { describeLaunchShape, formatFileSize, formatGB } from "../meta/labels.ts"
import type { Data, UI } from "./core.ts"
import * as F from "./funcs.ts"
import { type Req, type Res } from "./http.ts"
import { encodeJSON, field, num, optionalString, parseJSON, str } from "./json.ts"
import { TRUST_NOTICE } from "../hub/starts.ts"
import { isObject } from "../shared/guards.ts"
import { type CatalogRow, MISSING_FIGURES_NOTICE, catalogRows, hasChatModel, taskFilter } from "./models.ts"
import { welcomeChoices, withLiveState } from "./welcome.ts"

const DISCOVERY_KINDS: ReadonlyArray<{ readonly Value: string; readonly Label: string }> = [
  { Value: "llm", Label: "Chat" },
  { Value: "stt", Label: "Transcription" },
  { Value: "image", Label: "Image" }
]

export const FIT_LABELS: Readonly<Record<string, string>> = {
  fits: "Fits",
  tight: "Tight fit",
  "wont-fit": "May not fit"
}

/** The errors a saved Hugging Face token can fix. */
const TOKEN_CODES = new Set(["hub_auth_required", "hub_rate_limited"])

/** An API error with whether a token would help. */
export interface DiscoveryFailure {
  readonly Message: string
  readonly Token: boolean
}

// ---- the API's JSON

const s = (v: unknown, name: string): string => str(field(v, name))
const sp = (v: unknown, name: string): string | undefined => optionalString(field(v, name))
const n = (v: unknown, name: string): number => num(field(v, name))
const b = (v: unknown, name: string): boolean => field(v, name) === true
const obj = (v: unknown, name: string): unknown => (isObject(field(v, name)) ? field(v, name) : undefined)
const arr = (v: unknown, name: string): ReadonlyArray<unknown> => {
  const x = field(v, name)
  return Array.isArray(x) ? x : []
}

interface MemoryPeakView {
  readonly Variant: string
  readonly LaunchShape: string
  readonly PeakBytes: number
  readonly Hardware: string
}

interface AnnotationView {
  readonly Repo: string
  readonly Revision: string
  readonly File: string | undefined
  readonly ModelID: string | undefined
  readonly Status: string | undefined
  readonly RevisionMatch: boolean
  readonly UnsupportedCapabilities:
    | ReadonlyArray<{ readonly ID: string; readonly Label: string; readonly Reason: string; readonly Applied: boolean }>
    | undefined
  readonly MemoryPeaks: ReadonlyArray<MemoryPeakView>
  readonly Recipe: { readonly ModelID: string; readonly FileCount: number; readonly TotalBytes: number } | undefined
}

const annotationView = (v: unknown): AnnotationView | undefined => {
  if (v === undefined) return undefined
  const recipe = obj(v, "recipe")
  return {
    Repo: s(v, "repo"),
    Revision: s(v, "revision"),
    File: sp(v, "file"),
    ModelID: sp(v, "modelId"),
    Status: sp(v, "status"),
    RevisionMatch: b(v, "revisionMatch"),
    UnsupportedCapabilities: arr(v, "unsupportedCapabilities").map((m) => ({
      ID: s(m, "id"),
      Label: s(m, "label"),
      Reason: s(m, "reason"),
      Applied: b(m, "applied")
    })),
    MemoryPeaks: arr(v, "memoryPeaks").map((p) => ({
      Variant: s(p, "variant"),
      LaunchShape: s(p, "launchShape"),
      PeakBytes: n(p, "peakBytes"),
      Hardware: s(p, "hardware")
    })),
    Recipe:
      recipe === undefined
        ? undefined
        : { ModelID: s(recipe, "modelId"), FileCount: n(recipe, "fileCount"), TotalBytes: n(recipe, "totalBytes") }
  }
}

interface FitView {
  readonly Verdict: string
  readonly MinVramGB: number
  readonly Message: string
}

interface ChoiceData {
  readonly Path: string
  readonly SizeBytes: number
  readonly PartCount: number
  readonly Quant: string | undefined
  readonly ModelID: string
  readonly Existing: string | undefined
  readonly Fit: FitView | undefined
  /** Why LocalBase won't start the model by itself, "" when it will or can't tell. */
  readonly WontStart: string
  readonly Annotation: AnnotationView | undefined
}

const wontStart = (start: unknown): string => {
  if (start === undefined || sp(start, "backendId") !== undefined) return ""
  const byHand =
    sp(start, "tryBackendId") === undefined ? "" : " You can still add it and choose a backend on its page."
  return s(start, "message") + byHand
}

const choiceData = (v: unknown): ChoiceData => {
  const fit = obj(v, "fit")
  const start = obj(v, "start")
  return {
    Path: s(v, "path"),
    SizeBytes: n(v, "sizeBytes"),
    PartCount: n(v, "partCount"),
    Quant: sp(v, "quant"),
    ModelID: s(v, "modelId"),
    Existing: sp(v, "existing"),
    Fit:
      fit === undefined
        ? undefined
        : { Verdict: s(fit, "verdict"), MinVramGB: n(fit, "minVramGb"), Message: s(fit, "message") },
    WontStart: wontStart(start),
    Annotation: annotationView(obj(v, "annotation"))
  }
}

interface PreviewData {
  readonly Kind: string
  readonly Choices: ReadonlyArray<ChoiceData>
}

const previewData = (v: unknown): PreviewData | undefined =>
  v === undefined ? undefined : { Kind: s(v, "kind"), Choices: arr(v, "choices").map(choiceData) }

interface CatalogNoteView extends AnnotationView {
  readonly DisplayName: string | undefined
  readonly Installable: boolean
}

interface HitView {
  readonly Repo: string
  readonly URL: string
  readonly Downloads: number
  readonly License: string | undefined
  readonly PipelineTag: string | undefined
  readonly Gated: boolean
  readonly SHA: string
  readonly Likely: { readonly Kind: string | undefined; readonly Label: string }
  readonly Preview: PreviewData | undefined
  readonly Reason: string | undefined
  readonly ReasonCode: string
  readonly Catalog: ReadonlyArray<CatalogNoteView>
}

const hitView = (v: unknown): HitView => {
  const likely = obj(v, "likely")
  return {
    Repo: s(v, "repo"),
    URL: s(v, "url"),
    Downloads: n(v, "downloads"),
    License: sp(v, "license"),
    PipelineTag: sp(v, "pipelineTag"),
    Gated: b(v, "gated"),
    SHA: s(v, "sha"),
    Likely: { Kind: sp(likely, "kind"), Label: s(likely, "label") },
    Preview: previewData(obj(v, "preview")),
    Reason: sp(v, "reason"),
    ReasonCode: s(v, "reasonCode"),
    Catalog: arr(v, "catalog").map((c) => ({
      ...(annotationView(c) as AnnotationView),
      DisplayName: sp(c, "displayName"),
      Installable: b(c, "installable")
    }))
  }
}

/** Asks the discovery API; out reads its answer. */
const discovery = <A>(u: UI, r: Req, body: Record<string, unknown>, out: (v: unknown) => A | undefined) =>
  Effect.gen(function* () {
    const res = yield* u.call(r, "POST", "/_localbase/model-discovery", "application/json", encodeJSON(body))
    const parsed = parseJSON(res.body)
    if (res.status !== 200) {
      const e = obj(parsed, "error")
      let msg = s(e, "message")
      if (msg === "") msg = `Request failed (${res.status}). Try again.`
      return { failure: { Message: msg, Token: TOKEN_CODES.has(s(e, "code")) } as DiscoveryFailure }
    }
    const value = typeof parsed === "object" && parsed !== null ? out(parsed) : undefined
    if (value === undefined) {
      return { failure: { Message: "The gateway returned an unexpected response.", Token: false } as DiscoveryFailure }
    }
    return { value }
  })

// ---- cards

/** One download file on a card. */
interface ChoiceView extends ChoiceData {
  readonly Key: string
  readonly Recommended: boolean
  readonly Selected: boolean
  readonly Addable: boolean
  readonly Low: boolean
  QuantLabel: string
  readonly Size: string
  FitLabel: string
  Badge: string
  Memory: string
  Advice: string
  Peak: string
  PeakWhere: string
}

/** The download part of a card. */
interface FilesView {
  Repo: string
  readonly Card: string
  readonly Trust: string
  readonly Choices: ReadonlyArray<ChoiceView> | undefined
  readonly Selected: ChoiceView | undefined
  readonly Open: boolean
  readonly CanManage: boolean
}

interface RecipeView {
  readonly ModelID: string
  readonly Label: string
  Facts: string
  File: string
  readonly Installable: boolean
}

interface CardView {
  readonly Hit: HitView
  readonly ID: string
  readonly Org: string
  readonly Name: string
  readonly Downloads: string
  Status: string
  Fit: string
  FitHint: string
  Match: F.CatalogIdentity | undefined
  Files: FilesView | undefined
  Reason: string
  TokenHint: boolean
  CanShow: boolean
  Recipes: Array<RecipeView> | undefined
  readonly CanManage: boolean
}

/** Such as 1.2M, 3.4k or 56. */
export const compactCount = (v: number): string => {
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`
  return String(v)
}

/** GiB above 1 GiB, else MiB. */
const discoverySize = (v: number): string => {
  if (v >= 2 ** 30) return `${(v / 2 ** 30).toFixed(1)} GiB`
  return `${Math.max(1, Math.trunc(v / 2 ** 20 + 0.5))} MiB`
}

const catalogIdentities = (u: UI): Array<F.CatalogIdentity> =>
  (u.d.catalog?.all() ?? []).map((spec) => ({
    ID: spec.modelId,
    Name: spec.family,
    DisplayName: CatalogSpec.name(spec),
    Source: spec.source,
    QualificationState: spec.qualificationState,
    Trust: spec.trust
  }))

const headlinePeak = (a: AnnotationView | undefined): MemoryPeakView | undefined => {
  let best: MemoryPeakView | undefined
  for (const p of a?.MemoryPeaks ?? []) if (best === undefined || p.PeakBytes > best.PeakBytes) best = p
  return best
}

const describePeak = (p: MemoryPeakView): string => {
  let shape = describeLaunchShape(p.LaunchShape)
  if (shape === p.LaunchShape) shape = p.LaunchShape.split(";").join(", ")
  return formatGB(p.PeakBytes) + " with " + shape
}

const feedStatus = (a: AnnotationView | undefined, showRevision: boolean): string => {
  if (a === undefined || a.Status === undefined) return ""
  let label =
    ({ qualified: "Qualified by LocalBase", verified: "Verified by LocalBase" } as Record<string, string>)[a.Status] ??
    ""
  if (!a.RevisionMatch && showRevision) label += " (other revision)"
  return label
}

/** The download part of a card, from a preview. */
const files = (card: string, p: PreviewData, match: boolean, canManage: boolean): FilesView => {
  const choices: Array<F.DownloadChoice> = p.Choices.map((c) => ({
    path: c.Path,
    sizeBytes: c.SizeBytes,
    quant: c.Quant,
    verdict: c.Fit?.Verdict ?? ""
  }))
  const order = F.orderedChoices(choices)
  const rec = F.recommendedChoice(choices)
  // Preselected: the recommendation, else an unidentified file that fits.
  let selected = rec
  if (selected < 0) {
    for (const i of order) {
      if ((choices[i] as F.DownloadChoice).quant === undefined) {
        selected = i
        break
      }
    }
  }
  const out: Array<ChoiceView> = []
  order.forEach((i, k) => {
    const c = p.Choices[i] as ChoiceData
    const v: ChoiceView = {
      ...c,
      Key: `${card}-f${k}`,
      Recommended: i === rec,
      Selected: i === selected,
      Addable: c.Existing === undefined || c.Existing === "user",
      Low: F.lowQualityQuant(c.Quant),
      Size: discoverySize(c.SizeBytes),
      QuantLabel: "Quantization unknown",
      FitLabel: "",
      Badge: "",
      Memory: "",
      Advice: "",
      Peak: "",
      PeakWhere: ""
    }
    const quant = c.Quant ?? ""
    if (c.Quant !== undefined) v.QuantLabel = quant
    if (v.Low) {
      v.FitLabel = "Low quality: prefer Q4 or a smaller model"
      v.Advice =
        "Very low-bit compression saves space but can noticeably reduce quality. Choose a Q4 file or a smaller model when possible."
    } else if (quant.toUpperCase().includes("Q4")) {
      v.Advice =
        "A balance of download size and quality. Higher-bit files use more memory for potentially better fidelity."
    } else if (quant !== "") {
      v.Advice = "Higher-bit files use more memory. Compare the estimated fit before installing."
    } else {
      v.Advice = "Quantization is not identified. Check the publisher’s notes and estimated fit before installing."
    }
    if (!v.Low) v.FitLabel = c.Fit !== undefined ? (FIT_LABELS[c.Fit.Verdict] ?? "") : "Fit unknown"
    if (c.Fit !== undefined) {
      v.Badge = FIT_LABELS[c.Fit.Verdict] ?? ""
      v.Memory = `~${c.Fit.MinVramGB.toFixed(1)} GB`
    }
    const peak = headlinePeak(c.Annotation)
    if (peak !== undefined) {
      v.Peak = describePeak(peak)
      v.PeakWhere = peak.Hardware
    }
    out.push(v)
  })
  return {
    Repo: "",
    Card: card,
    Trust: TRUST_NOTICE,
    Open: !match,
    CanManage: canManage,
    Choices: out,
    Selected: [...out].reverse().find((c) => c.Selected)
  }
}

const card = (k: number, h: HitView, idents: ReadonlyArray<F.CatalogIdentity>, canManage: boolean): CardView => {
  const slash = h.Repo.indexOf("/")
  const c: CardView = {
    Hit: h,
    ID: "hit-" + k,
    Downloads: compactCount(h.Downloads),
    CanManage: canManage,
    Org: slash < 0 ? h.Repo : h.Repo.slice(0, slash),
    Name: slash < 0 ? "" : h.Repo.slice(slash + 1),
    Status: "",
    Fit: "",
    FitHint: "",
    Match: undefined,
    Files: undefined,
    Reason: "",
    TokenHint: false,
    CanShow: false,
    Recipes: undefined
  }
  const i = F.qualifiedCatalogMatch(h.Repo, idents)
  if (i >= 0) c.Match = idents[i]
  if (h.Preview !== undefined) {
    c.Files = files(c.ID, h.Preview, c.Match !== undefined, canManage)
    c.Files.Repo = h.Repo
  }
  let annotation: AnnotationView | undefined
  const sel = c.Files?.Selected
  if (sel !== undefined) {
    annotation = sel.Annotation
    if (sel.Fit !== undefined) {
      c.Fit = FIT_LABELS[sel.Fit.Verdict] ?? ""
      c.FitHint = sel.Fit.Message
    }
  }
  if (annotation !== undefined) c.Status = feedStatus(annotation, true)
  else if (h.Catalog.length > 0) c.Status = feedStatus(h.Catalog[0], h.SHA !== "")
  if (h.Preview === undefined) {
    if (h.Reason !== undefined && h.Reason !== h.Likely.Label) {
      c.Reason = h.Reason
      c.TokenHint = TOKEN_CODES.has(h.ReasonCode)
    }
    c.CanShow = h.Likely.Kind !== undefined && (h.Reason === undefined || h.Reason.startsWith("Could not"))
  }
  const recipes: Array<RecipeView> = []
  for (const note of h.Catalog) {
    if (note.Recipe === undefined) continue
    const rv: RecipeView = {
      ModelID: note.Recipe.ModelID,
      Label: note.DisplayName ?? note.Recipe.ModelID,
      Installable: note.Installable,
      Facts: `${note.Recipe.FileCount} files · ${formatFileSize(note.Recipe.TotalBytes)}`,
      File: note.File ?? ""
    }
    const peak = headlinePeak(note)
    if (peak !== undefined) rv.Facts += " · peak " + describePeak(peak)
    recipes.push(rv)
  }
  c.Recipes = recipes as Array<RecipeView> | undefined
  return c
}

// ---- the page and its posts

export const getModels = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const canManage = Auth.can(u.caller(r), "models:manage")
  const q = r.queryGet("q").trim()
  let kind = r.queryGet("kind")
  if (kind !== "stt" && kind !== "image") kind = "llm"
  const data: Data = { Query: q, Kind: kind, Kinds: DISCOVERY_KINDS, CanManage: canManage }
  if (q === "") {
    const filter = taskFilter(r)
    const got = yield* catalogRows(u, filter)
    if (got.missing) data.ReadNotice = MISSING_FIGURES_NOTICE
    let rows: Array<CatalogRow> = yield* withLiveState(u, r, got.rows)
    data.Tasks = got.tasks
    data.AnyForecast = rows.some((x) => x.Forecast)
    data.Filter = filter
    // Nothing to chat with yet: the smallest that fits comes before anything to search.
    if (canManage && (filter === "all" || filter === "chat") && !(yield* hasChatModel(u))) {
      for (const c of yield* welcomeChoices(u, r)) {
        if (c.Pick) {
          const row: CatalogRow = { ...c }
          data.Recommended = row
          // Once on the page is enough.
          rows = rows.filter((x) => x.ID !== row.ID)
        }
      }
    }
    data.Catalog = rows
  }
  for (const k of DISCOVERY_KINDS) if (k.Value === kind) data.KindLabel = k.Label.toLowerCase()
  if (q !== "" && canManage) {
    const res = yield* discovery(u, r, { action: "search", kind, query: q }, (v) => ({
      cached: b(v, "cached"),
      hits: arr(v, "hits").map(hitView)
    }))
    if ("failure" in res) data.Failure = res.failure
    else {
      const idents = catalogIdentities(u)
      data.Cards = res.value.hits.map((h, i) => card(i, h, idents, canManage))
      data.Cached = res.value.cached
      data.Searched = true
    }
  }
  yield* u.render(r, w, "get", data)
})

/** Reads a repository's files ("Show files"). */
export const discoverPreview = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const repo = r.postFormValue("repo")
  const cardID = safeID(r.postFormValue("card"))
  const data: Data = { Card: cardID, Repo: repo }
  const res = yield* discovery(u, r, { action: "preview", repo }, (v) => ({
    preview: previewData(obj(v, "preview"))
  }))
  const preview = "value" in res ? res.value.preview : undefined
  if ("failure" in res || preview === undefined) {
    data.Failure = "failure" in res ? res.failure : { Message: "Could not read the repo.", Token: false }
    return yield* u.fragment(w, "get", "discover-preview-failed", data)
  }
  const match = F.qualifiedCatalogMatch(repo, catalogIdentities(u)) >= 0
  const f = files(cardID, preview, match, true)
  f.Repo = repo
  yield* u.fragment(w, "get", "discover-files", f)
})

const operationOf = (v: unknown) => {
  const op = obj(v, "operation")
  return op === undefined ? undefined : { State: s(op, "state"), Detail: s(op, "detail") }
}

/** Saves the chosen file to the catalog, and installs it on request. */
export const discoverAdd = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const repo = r.postFormValue("repo")
  const selector = r.postFormValue("selector")
  const install = r.postFormValue("install") === "1"
  const data: Data = {}
  if (selector === "") {
    data.Failure = { Message: "Choose a file to add.", Token: false }
    return yield* u.fragment(w, "get", "discover-result", data)
  }
  const res = yield* discovery(u, r, { action: "add", install, repo, selector }, (v) => ({
    modelId: s(v, "modelId"),
    displayName: s(v, "displayName"),
    replaced: b(v, "replaced"),
    operation: operationOf(v)
  }))
  if ("failure" in res) {
    data.Failure = res.failure
    return yield* u.fragment(w, "get", "discover-result", data)
  }
  const out = res.value
  const failed = out.operation?.State === "failed"
  let notice = `${out.replaced ? "Updated" : "Added"} ${out.displayName} (${out.modelId})`
  if (install && !failed) notice += "; installing now"
  data.Notice = notice + "."
  data.ModelID = out.modelId
  if (failed) {
    const detail = out.operation?.Detail !== "" ? out.operation?.Detail : "unknown error"
    data.Failure = { Message: "Added, but the install did not start: " + detail, Token: false }
  }
  yield* u.fragment(w, "get", "discover-result", data)
})

/** Installs a catalog-feed recipe. */
export const discoverRecipe = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const data: Data = {}
  const res = yield* discovery(u, r, { action: "install-recipe", modelId: r.postFormValue("modelId") }, (v) => ({
    modelId: s(v, "modelId"),
    displayName: s(v, "displayName"),
    operation: operationOf(v)
  }))
  if ("failure" in res) data.Failure = res.failure
  else if (res.value.operation?.State === "failed") {
    const detail = res.value.operation.Detail !== "" ? res.value.operation.Detail : "unknown error"
    data.Failure = { Message: "The install did not start: " + detail, Token: false }
  } else {
    data.Notice = `Installing ${res.value.displayName} (${res.value.modelId}).`
    data.ModelID = res.value.modelId
  }
  yield* u.fragment(w, "get", "discover-result", data)
})

/** Keeps an element id the page made (letters, digits, '-'). */
const safeID = (id: string): string => {
  if (!/^[-a-z0-9]*$/.test(id) || id === "" || id.length > 40) return "card"
  return id
}
