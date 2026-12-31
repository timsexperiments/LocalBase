// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Library, Running and a model's page: the installed models with their memory
 * figures, what is loaded now, unloading, and one model's details.
 */
import { statfsSync } from "node:fs"
import { join } from "node:path"
import { Effect, Result } from "effect"
import * as Auth from "../auth/auth.ts"
import { retiredName } from "../catalog/builtin.ts"
import { bytesToCome } from "../catalog/download.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import type { Spec } from "../catalog/spec.ts"
import { readGeometrySync } from "../gguf/gguf.ts"
import { installedBytes as libraryInstalledBytes } from "../library/chatCandidates.ts"
import { type Entry, hasFiles, inspectEntry } from "../library/library.ts"
import { complete } from "../models/inspect.ts"
import { hasTask, modelSource, totalBytes } from "../models/model.ts"
import { LOAD_DEFAULTS } from "../conf/conf.ts"
import { pickedBackend } from "../library/deviceBackends.ts"
import { type Machine, machineFor, machineOn } from "../memory/machine.ts"
import { describeLaunchShape } from "../meta/labels.ts"
import { can, capabilitiesFor, type Resolved } from "../runtime/capabilities.ts"
import { fitFor, modelFit } from "../runtime/fit.ts"
import { type Config, isDefault } from "../store/config.ts"
import type { ObservedPeak } from "../store/records.ts"
import { type Data, TASK_NAMES, type UI } from "./core.ts"
import { EMPTY_HOST, type HostReading, busyWith } from "./host.ts"
import { field, num, parseJSON, str } from "./json.ts"
import * as F from "./funcs.ts"
import { type Req, type Res, notFound } from "./http.ts"
import { compareBytes } from "../shared/order.ts"
import { installRemarks } from "./welcome.ts"
import { type DownloadCard, downloadCard, downloadCards } from "./downloads.ts"
import { removalOf } from "./removal.ts"
import { type Room, roomDoubt } from "./room.ts"
import { withLiveState } from "./welcome.ts"

export const GIB = F.GIB

/** What a model does, for people, and whether it chats. */
export const task = (s: Spec): readonly [string, boolean] => {
  switch (s.kind) {
    case "llm":
      if (CatalogSpec.isEmbedding(s)) return ["Embeddings", false]
      if (CatalogSpec.isDecision(s)) return ["Decisions", false]
      return ["Chat", true]
    case "stt":
      return ["Transcription", false]
    case "tts":
      return ["Speech", false]
    case "image":
      return ["Images", false]
  }
  return ["Video", false]
}

/** What of s is on disk in its models directory (0 until all of it is). */
export const installedBytes = (u: UI, s: Spec): number => libraryInstalledBytes(join(u.rootDir, "models", s.kind), s)

const importsOf = (u: UI) => u.d.library?.imported() ?? Effect.succeed<ReadonlyArray<Entry>>([])

/** Whether any chat model has all its files. */
export const hasChatModel = Effect.fnUntraced(function* (u: UI) {
  const cat = u.d.catalog
  if (cat === undefined) return true
  if (cat.all().some((s) => task(s)[0] === "Chat" && installedBytes(u, s) > 0)) return true
  const imports = yield* Effect.orElseSucceed(importsOf(u), () => [])
  return imports.some((e) => hasTask(e.model, "chat") && hasFiles(e))
})

const UNKNOWN_HOST = { topology: () => ({ unified: true, systemCapacity: 0, gpuWorkingSetBytes: 0 }) }

export const machineOf = Effect.fnUntraced(function* (u: UI) {
  const { library, memory, llm } = u.d
  if (memory === undefined) return machineOn(UNKNOWN_HOST, LOAD_DEFAULTS)
  const gpu = yield* u.d.gpu ?? Effect.succeed(undefined)
  const chat = llm?.chatSettings?.() ?? llm?.config() ?? LOAD_DEFAULTS
  const backendOf = library && pickedBackend(library.registry, library.host())
  return machineFor(memory.host, memory.system, chat, gpu?.totalBytes, backendOf)
})

/** Bytes free for an unprivileged user under dir, or -1. */
export const freeDisk = (dir: string): number => {
  try {
    const st = statfsSync(dir === "" ? "." : dir)
    return st.bavail * st.bsize
  } catch {
    return -1
  }
}

const emptyConfig: Pick<Config, "selected" | "active" | "defaultLlms"> = { selected: {}, active: {} }

export interface Row {
  readonly ID: string
  readonly Name: string
  readonly Initial: string
  readonly Task: string
  readonly Provider: string
  readonly IsChat: boolean
  readonly DiskBytes: number
  MemoryGB: number
  MemorySource: string
  readonly Enabled: boolean
  readonly Default: boolean
  readonly Loaded: boolean
  readonly Busy: boolean
  readonly Trust: string
  /** Where an import came from; "" for a catalog model. */
  readonly From: string
  readonly FilesMissing: boolean
  readonly ReadsPictures: boolean
}

/** Where an import came from, without the link or the path: not everyone who can see the page may. */
const importedFrom = (e: Entry): string => {
  const s = modelSource(e.model)
  if (s.kind === "huggingface") return `Hugging Face ${s.repo}`
  return s.kind === "url" ? "a link" : "a file"
}

/** The models in memory now, and whether each is working: what Running lists. */
const loadedNow = Effect.fnUntraced(function* (u: UI, r: Req) {
  const running = u.d.llm?.running() ?? { modelId: "", plan: undefined, active: 0 }
  const h = (yield* u.readHost(r)) ?? EMPTY_HOST
  const list = runningRows(u, h, running.modelId, 0, running.active, { state: "", waiting: 0 })
  return new Map(list.map((row) => [row.ID, row.Active > 0]))
})

const importRow = (e: Entry, live: ReadonlyMap<string, boolean>): Row => {
  const name = e.model.name === "" ? e.model.id : e.model.name
  const bytes = [...inspectEntry(e).values()].filter(complete).map((i) => totalBytes(i.variant).total)
  return {
    ID: e.model.id,
    Name: name,
    Initial: F.initial(name),
    Task: TASK_NAMES[e.model.tasks[0] ?? ""] ?? "",
    Provider: importedFrom(e),
    IsChat: hasTask(e.model, "chat"),
    DiskBytes: bytes.reduce((n, b) => n + b, 0),
    Trust: "",
    Enabled: true,
    Default: false,
    Loaded: live.has(e.model.id),
    Busy: live.get(e.model.id) === true,
    MemoryGB: 0,
    MemorySource: "",
    From: importedFrom(e),
    FilesMissing: bytes.length === 0,
    ReadsPictures: false
  }
}

const byName = (a: string, b: string): number => compareBytes(a.toLowerCase(), b.toLowerCase())

const rows = Effect.fnUntraced(function* (u: UI, r: Req) {
  let missing = false
  const cfg = u.d.llm?.config() ?? emptyConfig
  const live = yield* loadedNow(u, r)
  const machine = yield* machineOf(u)
  const out: Array<Row> = []
  for (const s of u.d.catalog?.all() ?? []) {
    const disk = installedBytes(u, s)
    if (disk === 0) continue
    const [t, chat] = task(s)
    const row: Row = {
      ID: s.modelId,
      Name: CatalogSpec.name(s),
      Initial: F.initial(CatalogSpec.name(s)),
      Task: t,
      IsChat: chat,
      Provider: s.provider,
      DiskBytes: disk,
      Trust: s.trust,
      Enabled: (cfg.selected[s.kind] ?? []).includes(s.modelId) || cfg.active[s.kind] === s.modelId,
      Default: isDefault(cfg, s.kind, s.modelId),
      Loaded: live.has(s.modelId),
      Busy: live.get(s.modelId) === true,
      MemoryGB: 0,
      MemorySource: "",
      From: "",
      FilesMissing: false,
      ReadsPictures: CatalogSpec.readsPictures(s)
    }
    const f = yield* Effect.result(modelFit(u.d.store, u.d.catalog, s, join(u.rootDir, "models", s.kind), machine))
    if (Result.isFailure(f)) missing = true
    else {
      row.MemoryGB = f.success.minVramGb
      row.MemorySource = f.success.source
    }
    out.push(row)
  }
  const imports = yield* Effect.result(importsOf(u))
  if (Result.isSuccess(imports)) out.push(...imports.success.map((e) => importRow(e, live)))
  const order: Record<string, number> = {
    Chat: 0,
    Decisions: 1,
    Embeddings: 2,
    Transcription: 3,
    Speech: 4,
    Images: 5,
    Video: 6
  }
  out.sort((a, b) => {
    const ka = [order[a.Task] ?? 0, a.Default ? 0 : 1, a.Enabled ? 0 : 1]
    const kb = [order[b.Task] ?? 0, b.Default ? 0 : 1, b.Enabled ? 0 : 1]
    for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return (ka[i] as number) - (kb[i] as number)
    return byName(a.Name, b.Name)
  })
  return { rows: out, missing, importsMissing: Result.isFailure(imports) }
})

/** The tasks the Library and Get models show, in order. */
const TASK_ORDER = ["Chat", "Images", "Speech", "Transcription", "Video", "Embeddings", "Decisions"]

/** Reads ?filter: "all", a task in lower case, or "other" (all but chat). */
export const taskFilter = (r: Req): string => {
  const f = r.queryGet("filter")
  if (f === "other" || TASK_ORDER.some((t) => t.toLowerCase() === f)) return f
  return "all"
}

const matchesTask = (filter: string, t: string): boolean =>
  filter === "all" || (filter === "other" && t !== "Chat") || t.toLowerCase() === filter

/** Whether text has every word of the query. */
const matchesWords = (query: string, text: string): boolean =>
  query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.toLowerCase().includes(word))

/** The filter chips: the tasks that have at least one model. */
const presentTasks = (tasks: ReadonlyArray<string>): Array<string> => {
  const out = TASK_ORDER.filter((t) => tasks.includes(t))
  return out
}

export const MISSING_FIGURES_NOTICE =
  "Some memory figures couldn't be read, so they're left out. Try again in a moment."

const MISSING_IMPORTS_NOTICE = "Imported models couldn't be read, so they're left out. Try again in a moment."

/** The name of the transcription model in use, if it has left the catalog; "" otherwise. */
export const retiredSpeechModel = (u: UI): string => retiredName(u.d.llm?.config().active["stt"] ?? "") ?? ""

export const library = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const filter = taskFilter(r)
  const q = r.queryGet("q").trim()
  const { rows: all, missing, importsMissing } = yield* rows(u, r)
  const shown: Array<Row> = []
  let disk = 0
  const tasks: Array<string> = []
  for (const row of all) {
    disk += row.DiskBytes
    tasks.push(row.Task)
    if (!matchesTask(filter, row.Task)) continue
    if (!matchesWords(q, `${row.Name} ${row.Task} ${row.Provider} ${row.ID}`)) continue
    shown.push(row)
  }
  const freed = r.queryGet("freed")
  yield* u.render(r, w, "library", {
    Removed: /^\d{1,15}$/.test(freed) ? { Freed: Number(freed) } : undefined,
    Downloads: yield* downloadCards(u, r),
    ReadNotice: importsMissing ? MISSING_IMPORTS_NOTICE : missing ? MISSING_FIGURES_NOTICE : "",
    RetiredModel: retiredSpeechModel(u),
    Rows: shown,
    Listed: all.length,
    Installed: all.filter((row) => !row.FilesMissing).length,
    Filter: filter,
    Query: q,
    DiskBytes: disk,
    FreeDisk: freeDisk(u.rootDir),
    Tasks: presentTasks(tasks)
  })
})

/** A qualified catalog model on Get models. */
export interface CatalogRow {
  ID: string
  Name: string
  Initial: string
  Task: string
  /** All its files. */
  SizeBytes: number
  /** What is still to be downloaded: files it shares with a model that is here don't count. */
  DownloadBytes: number
  UsesBytes: number
  FreeFirstBytes: number
  /** Its room now (room.ts), or "" when admission wasn't asked. */
  Room: Room
  Fit: string
  /** It needs more than the graphics card holds. */
  ExceedsGpu: boolean
  /** The figures are measured or read from its files, not guessed from its size. */
  Forecast: boolean
  /** Why a guess says it is too big, or "". It may be got anyway. */
  MayNotFit: string
  /** What to say, and ask, before a download that may not load, or "". */
  Doubt: string
  Installed: boolean
  Installing: boolean
  EditsPictures: boolean
  ReadsPictures: boolean
  /** Models with the same weights that do less. */
  Outdoes: ReadonlyArray<string>
  CanManage: boolean
}

/** One model as a catalog row, and whether its memory figure was read. */
export const catalogRow = Effect.fnUntraced(function* (u: UI, machine: Machine, s: Spec) {
  const row: CatalogRow = {
    ID: s.modelId,
    Name: CatalogSpec.name(s),
    Initial: F.initial(CatalogSpec.name(s)),
    Task: task(s)[0],
    Installed: installedBytes(u, s) > 0,
    Installing: false,
    EditsPictures: CatalogSpec.hasCapability(s, "image-to-image"),
    ReadsPictures: CatalogSpec.readsPictures(s),
    Outdoes: (u.d.catalog?.all() ?? []).filter((o) => CatalogSpec.doesMoreThan(s, o)).map((o) => o.modelId),
    SizeBytes: CatalogSpec.totalArtifactBytes(s),
    DownloadBytes: bytesToCome(s, join(u.rootDir, "models", s.kind)),
    UsesBytes: 0,
    FreeFirstBytes: 0,
    Room: "",
    Fit: "",
    ExceedsGpu: false,
    Forecast: false,
    MayNotFit: "",
    Doubt: "",
    CanManage: false
  }
  const f = yield* Effect.result(modelFit(u.d.store, u.d.catalog, s, join(u.rootDir, "models", s.kind), machine))
  if (Result.isFailure(f)) return { row, missing: true }
  row.Fit = f.success.fit
  row.ExceedsGpu = f.success.exceedsGpu
  if (row.Fit === "unlikely") row.Doubt = roomDoubt(row.ExceedsGpu ? "over-gpu" : "unlikely")
  row.UsesBytes = f.success.demandBytes
  return { row, missing: false }
})

/** The qualified models this computer can install, by task, those that fit first. */
export const catalogRows = Effect.fnUntraced(function* (u: UI, filter: string, query = "") {
  const out: Array<CatalogRow> = []
  const tasks: Array<string> = []
  const machine = yield* machineOf(u)
  let missing = false
  for (const s of u.d.catalog?.all() ?? []) {
    if (!CatalogSpec.qualified(s) || s.experimentalRuntime) continue
    const [t] = task(s)
    tasks.push(t)
    if (!matchesTask(filter, t)) continue
    if (!matchesWords(query, `${CatalogSpec.name(s)} ${t} ${s.provider} ${s.family} ${s.modelId} ${s.source}`)) continue
    const read = yield* catalogRow(u, machine, s)
    missing ||= read.missing
    out.push(read.row)
  }
  const fitRank: Record<string, number> = { fits: 0, tight: 1, "": 2, unlikely: 3, "wont-fit": 4 }
  out.sort((a, b) => {
    const d = TASK_ORDER.indexOf(a.Task) - TASK_ORDER.indexOf(b.Task)
    if (d !== 0) return d
    const e = (fitRank[a.Fit] ?? 0) - (fitRank[b.Fit] ?? 0)
    if (e !== 0) return e
    return byName(a.Name, b.Name)
  })
  return { rows: out, tasks: presentTasks(tasks), missing }
})

// ---- Running

interface RunningRow {
  Runtime: string
  ID: string
  Name: string
  Task: string
  Bytes: number
  Source: string
  Active: number
  Waiting: number
  State: string
  Sheet: string
}

export const running = (u: UI, r: Req, w: Res) => renderRunning(u, r, w, "", false)

/** One row for every runtime in the host reading; the text model too if it's missing. */
const runningRows = (
  u: UI,
  h: HostReading,
  llmID: string,
  llmPlanned: number,
  llmActive: number,
  st: { readonly state: string; readonly waiting: number }
): Array<RunningRow> => {
  const out: Array<RunningRow> = []
  let seenLLM = false
  const add = (rt: string, id: string, bytes: number, source: string, a: { inFlight: number; queued: number }) => {
    const row: RunningRow = {
      Runtime: rt,
      ID: id,
      Name: id,
      Task: F.RUNTIME_TASKS[rt] ?? "",
      Bytes: bytes,
      Source: F.ROW_SOURCE[source] ?? "",
      Active: a.inFlight,
      Waiting: a.queued,
      State: "",
      Sheet: "unload-sheet-" + rt
    }
    const s = u.d.catalog?.byId(id)
    if (s !== undefined) {
      row.Name = CatalogSpec.name(s)
      const [t] = task(s)
      if (t !== "") row.Task = t
    }
    if (rt === "llm" && (llmID === "" || id === llmID)) {
      row.State = st.state
      row.Active = llmActive
      row.Waiting = st.waiting
      row.Sheet = "unload-sheet"
    }
    if (out.some((o) => o.Sheet === row.Sheet)) row.Sheet = `${row.Sheet}-${out.length}`
    out.push(row)
  }
  for (const rt of h.memory.localBase.runtimes) {
    if (rt.modelId === undefined || rt.modelId === "") continue
    seenLLM = seenLLM || rt.runtime === "llm"
    add(rt.runtime, rt.modelId, rt.bytes, rt.source, h.activity.byRuntime[rt.runtime] ?? { inFlight: 0, queued: 0 })
  }
  if (llmID !== "" && !seenLLM) add("llm", llmID, llmPlanned, "planned", { inFlight: 0, queued: 0 })
  return out
}

/** Draws Running now; notice is the outcome of an unload. */
const renderRunning = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, notice: string, failed: boolean) {
  const run = u.d.llm?.running() ?? { modelId: "", plan: undefined, active: 0 }
  const h = (yield* u.readHost(r)) ?? EMPTY_HOST
  const state = u.d.llm?.snapshot() ?? { state: "", waiting: 0 }
  const planned = run.modelId !== "" ? (run.plan?.demand.unifiedBytes ?? 0) : 0
  const list = runningRows(u, h, run.modelId, planned, run.active, state)
  const listed = list.reduce((n, row) => n + row.Bytes, 0)
  const gettingReady = h.memory.localBase.bytes - listed
  let summary = "Nothing is loaded."
  const first = list[0]
  if (state.state === "starting") summary = "A model is starting."
  else if (list.length > 1) summary = `${list.length} models are loaded.`
  else if (first !== undefined && first.State === "draining")
    summary = `${first.Name} is finishing before another model loads.`
  else if (first !== undefined && first.Active > 0) summary = `${first.Name} is busy.`
  else if (first !== undefined) summary = `${first.Name} is loaded and idle.`
  const data: Data = u.memory(h)
  Object.assign(data, {
    GettingReady: Math.max(gettingReady, 0),
    BusyWith: busyWith(h),
    Rows: list,
    Starting: state.state === "starting" && list.length === 0,
    Summary: summary,
    CanManage: Auth.can(u.caller(r), "models:manage"),
    Notice: notice,
    Failed: failed
  })
  yield* u.render(r, w, "running", data)
})

/** Asks the gateway to unload a model, then redraws Running with the outcome. */
export const unload = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  const res = yield* u.call(r, "POST", `/_localbase/models/${encodeURIComponent(id)}/unload`, "", undefined)
  const answer = parseJSON(res.body)
  const freed = num(field(answer, "memoryFreedBytes"))
  const error = field(answer, "error")
  const code = str(field(error, "code"))
  const message = str(field(error, "message"))
  const inFlight = num(field(error, "in_flight"))
  if (res.status === 200 && freed > 0) {
    return yield* renderRunning(u, r, w, `Freed ${F.gibText(freed)}. Its files stay installed.`, false)
  }
  if (res.status === 200) return yield* renderRunning(u, r, w, "Done. Its files stay installed.", false)
  if (code === "model_busy" && inFlight > 0) {
    return yield* renderRunning(
      u,
      r,
      w,
      `It’s busy with ${inFlight} ${inFlight === 1 ? "request" : "requests"}. Try again when they finish.`,
      true
    )
  }
  if (code === "model_busy")
    return yield* renderRunning(u, r, w, "It is busy, so it stayed loaded. Try again in a moment.", true)
  if (code === "model_not_loaded") return yield* renderRunning(u, r, w, "It was already out of memory.", false)
  if (res.status === 404 && code === "") {
    return yield* renderRunning(u, r, w, "This LocalBase can’t free a model’s memory yet.", true)
  }
  yield* renderRunning(u, r, w, message !== "" ? message : "Its memory couldn’t be freed. Try again.", true)
})

// ---- a model's page

/** Whether a chat model uses tools, as its own page says it. A capability badge would say it a second time. */
export const toolsView = (caps: Resolved) => {
  const uses = can(caps, "tool-calling")
  return {
    Text: uses ? "Uses tools" : uses === false ? "Can’t use tools" : "Not known yet if it uses tools",
    Tried: caps.toolsTried
  }
}

/** A spec as details.html reads it. */
const specView = (s: Spec) => ({
  ModelID: s.modelId,
  Name: CatalogSpec.name(s),
  Provider: s.provider,
  Notes: s.notes,
  Catch: s.catch,
  Source: s.source,
  RepositoryRevision: s.repositoryRevision,
  Kind: s.kind,
  Trust: s.trust,
  Capabilities: s.capabilities.filter((c) => c.id !== "tool-calling").map((c) => ({ ID: c.id, Source: c.source })),
  Artifacts: s.artifacts.map((a) => ({
    Filename: a.filename,
    ExpectedSizeBytes: a.expectedSizeBytes,
    SHA256: a.sha256,
    Role: a.role,
    SourcePath: a.sourcePath
  }))
})

/** Hooks the backend panel and the placement card fill in (imports.ts, placement.ts). */
export interface DetailsParts {
  readonly backend: (
    u: UI,
    r: Req,
    id: string
  ) => Effect.Effect<{ readonly backend: unknown; readonly imported?: (Data & { readonly Entry: Entry }) | undefined }>
  readonly placement: (u: UI, r: Req, id: string) => Effect.Effect<unknown>
}

const MEMORY_BASIS: Readonly<Record<string, string>> = {
  estimate: "Estimated",
  measured: "Measured by LocalBase",
  feed: "Measured by LocalBase",
  observed: "Seen on this computer"
}

/** Where each kind of model is used, and what that takes. */
const USED_IN: Readonly<Record<string, readonly [path: string, label: string, permission: string]>> = {
  Chat: ["chat", "Chat", "inference:chat"],
  Images: ["studio/image", "Open in Image", "inference:image"],
  Video: ["studio/video", "Open in Video", "inference:video"],
  Speech: ["studio/speech", "Open in Speech", "inference:speech"],
  Transcription: ["studio/transcribe", "Open in Transcribe", "inference:transcription"],
  Decisions: ["studio/decisions", "Open in Decisions", "inference:decision"],
  Embeddings: ["studio/search", "Open in Search", "inference:embeddings"]
}

/** The page that uses a model of this kind, with it chosen; undefined when there is none, or it isn't theirs to use. */
const mainAction = (u: UI, r: Req, id: string, kind: string) => {
  const [path, Label, permission] = USED_IN[kind] ?? []
  if (path === undefined || permission === undefined || !Auth.can(u.caller(r), permission)) return undefined
  return { Href: `/app/${path}?model=${encodeURIComponent(id)}`, Label }
}

/** Offers an installed model to people and apps again ("enable"), or makes it the default of its kind. */
export const use = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const action = r.postFormValue("action") === "activate" ? "activate" : "enable"
  const body = { modelId: r.pathValue("id"), action }
  const done = yield* Effect.result(u.api(r, "POST", "/_localbase/model-management", body))
  if (Result.isFailure(done)) {
    return yield* u.fragment(w, "details", "remove-failure", { Failure: done.failure.message })
  }
  w.headers.set("HX-Refresh", "true")
  w.writeHeader(204)
})

/** What the default of each kind is used for. Chat's defaults are an ordered list in Settings. */
const DEFAULT_FOR: Readonly<Record<string, string>> = {
  stt: "transcription",
  tts: "speech",
  image: "images",
  video: "video"
}

export const detailsParts: { current: DetailsParts | undefined } = { current: undefined }

export const details = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  const s = u.d.catalog?.byId(id)
  let backend: unknown
  const parts = detailsParts.current
  if (parts !== undefined) {
    const b = yield* parts.backend(u, r, id)
    backend = b.backend
    if (s === undefined && b.imported !== undefined) {
      const { Entry: e } = b.imported
      const chat = hasTask(e.model, "chat")
      const kind = chat ? "Chat" : hasTask(e.model, "embeddings") ? "Embeddings" : ""
      yield* u.render(r, w, "details", {
        ...b.imported,
        Backend: backend,
        Action: hasFiles(e) ? mainAction(u, r, id, kind) : undefined,
        Remove: Auth.can(u.caller(r), "models:manage") ? removalOf(u, e, yield* u.readHost(r)) : undefined
      })
      return
    }
  }
  if (s === undefined) {
    notFound(w)
    return
  }
  const [t] = task(s)
  const geo =
    s.kind === "llm"
      ? readGeometrySync(join(u.rootDir, "models", "llm", CatalogSpec.primary(s)?.filename ?? ""))
      : undefined
  let peaks: ReadonlyArray<ObservedPeak> = []
  let readNotice = ""
  const sha = CatalogSpec.primary(s)?.sha256 ?? ""
  if (sha !== "" && u.d.store !== undefined) {
    const res = yield* Effect.result(u.d.store.observedPeaks(s.modelId, sha))
    if (Result.isFailure(res)) {
      readNotice = "What this model was seen to need couldn't be read, so this is its estimate. Try again in a moment."
    } else peaks = res.success
  }
  const place = s.kind === "llm" && parts !== undefined ? yield* parts.placement(u, r, s.modelId) : undefined
  const machine = yield* machineOf(u)
  const fit = fitFor(s, machine, geo, peaks, u.d.catalog?.plannableFeedPeaks(s) ?? [])
  const { row } = yield* catalogRow(u, machine, s)
  let card: DownloadCard | undefined
  yield* withLiveState(u, r, [row])
  if (!row.Installed) card = yield* downloadCard(u, r, id)
  const remarks = card === undefined ? yield* installRemarks(u, r, s) : ""
  const canManage = Auth.can(u.caller(r), "models:manage")
  const cfg = u.d.llm?.config() ?? emptyConfig
  const on = (cfg.selected[s.kind] ?? []).includes(id) || cfg.active[s.kind] === id
  yield* u.render(r, w, "details", {
    ReadNotice: readNotice,
    Row: { ...row, Main: true },
    Download: card,
    Remarks: remarks,
    Action: row.Installed && on ? mainAction(u, r, id, t) : undefined,
    Off: row.Installed && !on,
    IsDefault: isDefault(cfg, s.kind, id),
    UsedFor: row.Installed && on ? DEFAULT_FOR[s.kind] : undefined,
    CanManage: canManage,
    Remove: row.Installed && canManage ? removalOf(u, s, yield* u.readHost(r)) : undefined,
    Spec: specView(s),
    Tools:
      s.kind === "llm" && !CatalogSpec.isDecision(s) && !CatalogSpec.isEmbedding(s)
        ? toolsView(yield* capabilitiesFor(u.d.store, u.d.catalog, s, join(u.rootDir, "models", s.kind)))
        : undefined,
    Task: t,
    Disk: installedBytes(u, s),
    Fit: {
      MinVramGB: fit.minVramGb,
      GPUMemoryGB: fit.gpuMemoryGb,
      Basis: MEMORY_BASIS[fit.source] ?? "Estimated",
      LaunchShape: describeLaunchShape(fit.launchShape),
      Fit: fit.fit,
      SystemMemoryGB: fit.systemMemoryGb
    },
    Backend: backend,
    Placement: place
  })
})

export { F }
