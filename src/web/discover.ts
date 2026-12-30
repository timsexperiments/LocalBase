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
import { describeLaunchShape, formatFileSize, formatGiB } from "../meta/labels.ts"
import type { Data, UI } from "./core.ts"
import * as F from "./funcs.ts"
import { type Req, type Res } from "./http.ts"
import { encodeJSON, field, num, optionalString, parseJSON, str } from "./json.ts"
import { TRUST_NOTICE } from "../hub/starts.ts"
import { isObject } from "../shared/guards.ts"
import { pastedRepository } from "../hub/reference.ts"
import { repoUrl } from "../hub/client.ts"
import { type Room, roomDoubt, roomFor, roomWords } from "./room.ts"
import {
  type CatalogRow,
  MISSING_FIGURES_NOTICE,
  catalogRow,
  catalogRows,
  hasChatModel,
  machineOf,
  taskFilter
} from "./models.ts"
import { welcomeChoices, withLiveState } from "./welcome.ts"

/** What Hugging Face is searched for under each filter; a kind LocalBase can't add from there is left out. */
const HUB_KINDS: Readonly<Record<string, string>> = {
  all: "llm",
  other: "llm",
  chat: "llm",
  embeddings: "llm",
  decisions: "llm",
  images: "image",
  transcription: "stt"
}

/** The filter of an address from before the search and the filter were one ("kind"). */
const KIND_FILTERS: Readonly<Record<string, string>> = { llm: "chat", image: "images", stt: "transcription" }

/** What a repository's model does, in the words of the other pages. */
export const kindWords = (label: string): string => {
  const known: Readonly<Record<string, string>> = {
    llm: "Chat",
    "llm (vision)": "Chat, reads pictures",
    "llm (no pipeline tag)": "Chat",
    decision: "Decisions",
    stt: "Transcription",
    "speech to text": "Transcription"
  }
  return known[label] ?? label.charAt(0).toUpperCase() + label.slice(1)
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
  /** What it needs of a GPU with memory of its own; 0 when the computer has none. */
  readonly GPUMemoryGB: number
  /** The free memory its smallest load needs. */
  readonly FreeNeededGB: number
  readonly ExceedsGpu: boolean
}

interface ChoiceData {
  readonly Path: string
  readonly SizeBytes: number
  readonly PartCount: number
  readonly Quant: string | undefined
  readonly ModelID: string
  readonly Existing: string | undefined
  readonly Fit: FitView | undefined
  /** A problem to know of before downloading, "" when none is known. */
  readonly Problem: string
  readonly Annotation: AnnotationView | undefined
}

const problemOf = (start: unknown): string => {
  if (start === undefined || !b(start, "warn")) return ""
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
        : {
            Verdict: s(fit, "verdict"),
            MinVramGB: n(fit, "minVramGb"),
            GPUMemoryGB: n(fit, "gpuMemoryGb"),
            FreeNeededGB: n(fit, "freeMemoryNeededGb"),
            ExceedsGpu: b(fit, "exceedsGpu")
          },
    Problem: problemOf(start),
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
  /** The day it last changed, or "". */
  readonly Updated: string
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
    Updated: s(v, "updatedAt").slice(0, 10),
    Likely: { Kind: sp(likely, "kind"), Label: kindWords(s(likely, "label")) },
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
  readonly Room: Room
  /** Why to ask before downloading it, or "". */
  readonly Doubt: string
  /** The person can get it from the row, without opening it. */
  readonly Ready: boolean
  Memory: string
  Advice: string
  Peak: string
  PeakWhere: string
}

/** The download part of a card. */
interface FilesView {
  Repo: string
  readonly Card: string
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

const catalogIdentities = (u: UI): Array<F.CatalogIdentity> =>
  (u.d.catalog?.all() ?? []).map((spec) => ({
    ID: spec.modelId,
    Name: CatalogSpec.familyName(spec),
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
  return formatGiB(p.PeakBytes) + " with " + shape
}

const feedStatus = (a: AnnotationView | undefined, showRevision: boolean): string => {
  if (a === undefined || a.Status === undefined) return ""
  let label =
    ({ qualified: "Qualified by LocalBase", verified: "Verified by LocalBase" } as Record<string, string>)[a.Status] ??
    ""
  if (!a.RevisionMatch && showRevision) label += " (other revision)"
  return label
}

/** The room for each memory figure of these files. */
const roomsFor = Effect.fnUntraced(function* (u: UI, previews: ReadonlyArray<PreviewData | undefined>) {
  const rooms = new Map<string, Room>()
  if (!previews.some((p) => p?.Choices.some((c) => c.Fit !== undefined))) return rooms
  const gpu = yield* u.d.gpu ?? Effect.succeed(undefined)
  for (const p of previews) {
    for (const c of p?.Choices ?? []) {
      const key = roomKey(p, c)
      if (c.Fit !== undefined && !rooms.has(key)) rooms.set(key, yield* roomFor(u, p?.Kind ?? "", c.Fit, gpu))
    }
  }
  return rooms
})

const roomKey = (p: PreviewData | undefined, c: ChoiceData): string =>
  `${p?.Kind} ${c.Fit?.Verdict} ${c.Fit?.MinVramGB} ${c.Fit?.GPUMemoryGB} ${c.Fit?.FreeNeededGB}`

/** The download part of a card, from a preview; `wanted` is the file or quantization a person asked for by name. */
const files = (
  card: string,
  p: PreviewData,
  rooms: ReadonlyMap<string, Room>,
  match: boolean,
  canManage: boolean,
  wanted = ""
): FilesView => {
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
  const asked = p.Choices.findIndex((c) => c.Path === wanted || c.Quant?.toLowerCase() === wanted.toLowerCase())
  if (asked >= 0) selected = asked
  const out: Array<ChoiceView> = []
  order.forEach((i, k) => {
    const c = p.Choices[i] as ChoiceData
    const room = rooms.get(roomKey(p, c)) ?? ""
    const addable = c.Existing === undefined || c.Existing === "user"
    const v: ChoiceView = {
      ...c,
      Key: `${card}-f${k}`,
      Recommended: i === rec,
      Selected: i === selected,
      Addable: addable,
      Room: room,
      Doubt: roomDoubt(room),
      Ready: canManage && addable && room !== "never" && c.Problem === "",
      Low: F.lowQualityQuant(c.Quant),
      Size: formatFileSize(c.SizeBytes),
      QuantLabel: "Quantization unknown",
      FitLabel: "",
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
    if (!v.Low) v.FitLabel = roomWords(room) || "Fit unknown"
    if (c.Fit !== undefined) v.Memory = `~${c.Fit.MinVramGB.toFixed(1)} GiB`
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
    Open: !match,
    CanManage: canManage,
    Choices: out,
    Selected: [...out].reverse().find((c) => c.Selected)
  }
}

const card = (
  k: number,
  h: HitView,
  rooms: ReadonlyMap<string, Room>,
  idents: ReadonlyArray<F.CatalogIdentity>,
  canManage: boolean,
  wanted = ""
): CardView => {
  const slash = h.Repo.indexOf("/")
  const c: CardView = {
    Hit: h,
    ID: "hit-" + k,
    Downloads: compactCount(h.Downloads),
    CanManage: canManage,
    Org: slash < 0 ? h.Repo : h.Repo.slice(0, slash),
    Name: slash < 0 ? "" : h.Repo.slice(slash + 1),
    Status: "",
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
    c.Files = files(c.ID, h.Preview, rooms, c.Match !== undefined, canManage, wanted)
    c.Files.Repo = h.Repo
  }
  let annotation: AnnotationView | undefined
  const sel = c.Files?.Selected
  if (sel !== undefined) annotation = sel.Annotation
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
  const older = KIND_FILTERS[r.queryGet("kind")]
  const filter = older !== undefined && r.queryGet("filter") === "" ? older : taskFilter(r)
  const kind = HUB_KINDS[filter] ?? ""
  const pasted = pastedRepository(q)
  const sort = r.queryGet("sort") === "updated" ? "updated" : "downloads"
  // Hugging Face is asked only when the person sends the search, never while they type.
  const asked = q !== "" && canManage && (r.queryGet("hub") === "1" || older !== undefined)
  const got = yield* catalogRows(u, filter, pasted?.repo ?? q)
  let rows: Array<CatalogRow> = yield* withLiveState(u, r, got.rows)
  const data: Data = {
    Query: q,
    Filter: filter,
    HubKind: kind,
    Pasted: pasted !== undefined,
    Sort: sort,
    Trust: TRUST_NOTICE,
    CanManage: canManage,
    Tasks: got.tasks,
    AnyForecast: rows.some((x) => x.Room !== "")
  }
  if (got.missing) data.ReadNotice = MISSING_FIGURES_NOTICE
  // Nothing to chat with yet: quick start, and the best for this computer, come before anything to search.
  if (q === "" && canManage && (filter === "all" || filter === "chat") && !(yield* hasChatModel(u))) {
    const start = (yield* welcomeChoices(u, r)).filter((c) => c.Pick || c.Best)
    data.Recommended = start
    // Once on the page is enough.
    rows = rows.filter((x) => !start.some((c) => c.ID === x.ID))
  }
  data.Catalog = rows
  if (asked && (pasted !== undefined || kind !== "")) {
    data.Asked = true
    const res = yield* pasted === undefined ? searchHub(u, r, kind, q, sort) : openRepository(u, r, pasted.repo)
    if ("failure" in res) data.Failure = res.failure
    else {
      const idents = catalogIdentities(u)
      const { hits, cached } = res.value
      const rooms = yield* roomsFor(
        u,
        hits.map((h) => h.Preview)
      )
      data.Cards = hits.map((h, i) => card(i, h, rooms, idents, canManage, pasted?.selector))
      data.Cached = cached
    }
  }
  yield* u.render(r, w, "get", data)
})

const searchHub = (u: UI, r: Req, kind: string, query: string, sort: string) =>
  discovery(u, r, { action: "search", kind, query, sort }, (v) => ({
    cached: b(v, "cached"),
    hits: arr(v, "hits").map(hitView)
  }))

/** The one repository a person pasted, as a search result. */
const openRepository = (u: UI, r: Req, repo: string) =>
  discovery(u, r, { action: "preview", repo }, (v) => {
    const Preview = previewData(obj(v, "preview"))
    if (Preview === undefined) return undefined
    const label = Preview.Kind === "image" ? "image" : Preview.Kind
    return {
      cached: false,
      hits: [{ ...hitView({ repo, url: repoUrl(repo), likely: { kind: label, label } }), Preview }]
    }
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
  const f = files(cardID, preview, yield* roomsFor(u, [preview]), match, true)
  f.Repo = repo
  yield* u.fragment(w, "get", "discover-files", f)
})

const operationOf = (v: unknown) => {
  const op = obj(v, "operation")
  return op === undefined ? undefined : { State: s(op, "state"), Detail: s(op, "detail") }
}

const add = (u: UI, r: Req, repo: string, selector: string, install: boolean) =>
  discovery(u, r, { action: "add", install, repo, selector }, (v) => ({
    modelId: s(v, "modelId"),
    displayName: s(v, "displayName"),
    replaced: b(v, "replaced"),
    operation: operationOf(v)
  }))

/** Gets a result's file from its row, which then leads to the download. */
const getFromRow = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, Card: string, Repo: string, selector: string) {
  const res = yield* add(u, r, Repo, selector, true)
  const failed = "value" in res && res.value.operation?.State === "failed"
  yield* u.fragment(w, "get", "hub-get", {
    Card,
    Repo,
    Path: selector,
    Doubt: "",
    ModelID: "value" in res ? res.value.modelId : "",
    Installing: "value" in res && !failed,
    Failure:
      "failure" in res
        ? res.failure
        : failed
          ? { Message: "Added, but the install did not start: " + (res.value.operation?.Detail || "unknown error") }
          : undefined
  })
})

/** Saves the chosen file to the catalog, and installs it on request. */
export const discoverAdd = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const repo = r.postFormValue("repo")
  const selector = r.postFormValue("selector")
  const install = r.postFormValue("install") === "1"
  // The row's own button; the other forms are inside the opened row.
  const row = r.postFormValue("card")
  if (row !== "") return yield* getFromRow(u, r, w, safeID(row), repo, selector)
  const data: Data = {}
  if (selector === "") {
    data.Failure = { Message: "Choose a file to add.", Token: false }
    return yield* u.fragment(w, "get", "discover-result", data)
  }
  const res = yield* add(u, r, repo, selector, install)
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

/** Why to ask before installing a catalog model, or "", and whether it is known never to load here. */
const recipeDoubt = Effect.fnUntraced(function* (u: UI, r: Req, spec: CatalogSpec.Spec) {
  const { row } = yield* catalogRow(u, yield* machineOf(u), spec)
  yield* withLiveState(u, r, [row])
  if (row.Installed) return { Doubt: "", Never: false }
  const Never = row.Fit === "wont-fit" && row.MayNotFit === ""
  return { Doubt: Never ? "It is too big for this computer." : row.Doubt, Never }
})

/** Installs a catalog-feed recipe, and asks first when the model may not load. */
export const discoverRecipe = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const data: Data = {}
  const modelId = r.postFormValue("modelId")
  const spec = u.d.catalog?.byId(modelId)
  if (spec !== undefined && r.postFormValue("anyway") !== modelId) {
    const doubt = yield* recipeDoubt(u, r, spec)
    if (doubt.Doubt !== "") return yield* u.fragment(w, "get", "recipe-doubt", { ModelID: modelId, ...doubt })
  }
  const res = yield* discovery(u, r, { action: "install-recipe", modelId }, (v) => ({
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
