// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Model import, backend selection and the backends page. Detection findings are labels and warnings:
 * every registered backend stays selectable.
 */
import { Effect, Result } from "effect"
import { WARN_INSECURE_HTTP } from "../acquire/plan.ts"
import type { Plan } from "../acquire/plan.ts"
import { loadProfiles } from "../acquire/profiles.ts"
import type { Definition, Registry } from "../backends/definition.ts"
import { INCOMPATIBLE, LIKELY, SUPPORTED, UNKNOWN, messages, runsOn } from "../backends/detect.ts"
import { INSTALLABLE, INSTALLED, MISSING, type Host, installLabel, installOf } from "../backends/host.ts"
import type { Recommendation, Selection } from "../backends/routing.ts"
import { TRUST_NOTICE } from "../hub/starts.ts"
import { cancelImport, chooseBackend, type ImportRequest, resolveImport, startImport } from "../library/imports.ts"
import type { Job } from "../library/jobs.ts"
import { type Entry, type Library, NotFoundError } from "../library/library.ts"
import type { Inspection } from "../models/inspect.ts"
import { type Fact, hasTask, type Model, TASKS, known } from "../models/model.ts"
import { can, importCapabilities } from "../runtime/capabilities.ts"
import { boundedText } from "../obs/event.ts"
import { newId } from "../root/root.ts"
import * as Auth from "../auth/auth.ts"
import type { Actor } from "../shared/changeLog.ts"
import { Refused, type Unavailable } from "../shared/refusal.ts"
import { type Data, type UI } from "./core.ts"
import { type Req, type Res, notFound, redirect } from "./http.ts"
import { type DetailsParts, detailsParts } from "./models.ts"
import { placementData } from "./placement.ts"
import { errorText } from "../shared/errors.ts"

const RATING_LABELS: Readonly<Record<string, string>> = {
  [SUPPORTED]: "Supported",
  [LIKELY]: "Likely to work",
  [UNKNOWN]: "Support unknown",
  [INCOMPATIBLE]: "Detected as incompatible"
}

const INSTALL_LABELS: Readonly<Record<string, string>> = {
  [INSTALLED]: "installed",
  [INSTALLABLE]: "installs on first use",
  [MISSING]: "not installed here"
}

export interface OptionView {
  readonly ID: string
  readonly Name: string
  readonly Rating: string
  readonly RatingLabel: string
  readonly Install: string
  readonly Reason: string
  readonly Warnings: ReadonlyArray<string> | undefined
  readonly Selected: boolean
  readonly Recommended: boolean
}

export interface BackendView {
  readonly ModelID: string
  readonly Mode: string
  readonly BackendID: string
  readonly BackendName: string
  readonly Unavailable: boolean
  readonly Rating: string
  readonly RatingLabel: string
  readonly Reasons: ReadonlyArray<string> | undefined
  readonly Warnings: ReadonlyArray<string> | undefined
  readonly DownloadBytes: number
  readonly Recommended: string
  readonly Options: ReadonlyArray<OptionView> | undefined
  /**
   * A custom backend that can run this model is among the choices. LocalBase never picks a custom
   * backend by itself, so "none detected as compatible" would be false.
   */
  readonly CustomChoice: boolean
  Message: string
  readonly Error: string
}

const emptyBackend = (modelID: string, error: string): BackendView => ({
  ModelID: modelID,
  Mode: "",
  BackendID: "",
  BackendName: "",
  Unavailable: false,
  Rating: "",
  RatingLabel: "",
  Reasons: undefined,
  Warnings: undefined,
  DownloadBytes: 0,
  Recommended: "",
  Options: undefined,
  CustomChoice: false,
  Message: "",
  Error: error
})

export const options = (reg: Registry, h: Host, rec: Recommendation, selected: string): Array<OptionView> =>
  rec.options.map((o) => ({
    ID: o.backendId,
    Name: reg.get(o.backendId)?.name ?? o.backendId,
    Rating: o.rating,
    RatingLabel: RATING_LABELS[o.rating] ?? "",
    Install: installLabel(h, o.backendId),
    Selected: o.backendId === selected,
    Recommended: o.backendId === rec.backendId,
    Warnings: messages(o.warnings),
    Reason: o.reasons[0]?.message ?? ""
  }))

/** A custom (not built-in) backend rated supported or likely is among the choices. */
const customChoice = (reg: Registry, rec: Recommendation): boolean =>
  rec.options.some((o) => (o.rating === SUPPORTED || o.rating === LIKELY) && reg.get(o.backendId)?.builtIn === false)

const backendView = (u: UI, modelID: string, s: Selection): BackendView => {
  const l = u.d.library
  if (l === undefined) return emptyBackend(modelID, "")
  const reg = l.registry
  const rec = s.recommendation.backendId
  const f = s.finding
  return {
    ModelID: modelID,
    Mode: s.mode,
    BackendID: s.backendId,
    BackendName: reg.get(s.backendId)?.name ?? "",
    Unavailable: s.unavailable,
    DownloadBytes: s.downloadBytes,
    Options: options(reg, l.host(), s.recommendation, s.backendId),
    Recommended: rec === "" ? "" : (reg.get(rec)?.name ?? rec),
    CustomChoice: customChoice(reg, s.recommendation),
    Rating: f?.rating ?? "",
    RatingLabel: f === undefined ? "" : (RATING_LABELS[f.rating] ?? ""),
    Reasons: f === undefined ? undefined : messages(f.reasons),
    Warnings: f === undefined ? undefined : messages(f.warnings),
    Message: "",
    Error: ""
  }
}

// ---- model settings: backend

export const backendPanel = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  if (r.header("HX-Request") !== "true") {
    redirect(w, "/app/models/m/" + encodeURIComponent(id), 303)
    return
  }
  const l = u.d.library
  if (l === undefined) {
    notFound(w)
    return
  }
  let res: Result.Result<Selection, unknown>
  let msg = ""
  if (r.method === "POST") {
    const action = r.formValue("reset") !== "" ? "reset" : "set"
    const backend = r.formValue("backend")
    const actor = yield* actorOf(u, r)
    if (action === "reset") {
      res = yield* Effect.result(chooseBackend(l, id, undefined, actor))
      msg = "Reset to automatic selection."
    } else if (backend === "") {
      res = Result.fail(new Error("choose a backend"))
    } else {
      res = yield* Effect.result(chooseBackend(l, id, { backendId: backend, variantId: "" }, actor))
      msg = "Saved for this device. Detection will not change it."
    }
    if (Result.isFailure(res)) {
      const missing = res.failure instanceof NotFoundError
      const change = { action, targetKind: "model", targetId: missing ? "" : id }
      const reason = missing ? "model_not_found" : "validation_failed"
      yield* l.changes.refused("model-backend", actor, change, missing ? 404 : 400, reason)
    }
  } else {
    res = yield* Effect.result(Effect.flatMap(l.get(id), (e) => l.selection(e)))
  }
  if (Result.isFailure(res) && res.failure instanceof NotFoundError) {
    notFound(w)
    return
  }
  let v: BackendView
  if (Result.isFailure(res)) v = emptyBackend(id, errorText(res.failure))
  else {
    v = backendView(u, id, res.success)
    v.Message = msg
  }
  yield* u.render(r, w, "details", { Backend: v }, "backend-panel-frag")
})

// ---- import

export interface ImportForm {
  Source: string
  File: string
  Task: string
  AuthProfile: string
  SHA256: string
  ID: string
  Backend: string
  AllowHTTP: boolean
  Confirm: boolean
}

const EMPTY_FORM: ImportForm = {
  Source: "",
  File: "",
  Task: "",
  AuthProfile: "",
  SHA256: "",
  ID: "",
  Backend: "",
  AllowHTTP: false,
  Confirm: false
}

const readImportForm = (r: Req): ImportForm => ({
  Source: r.formValue("source").trim(),
  File: r.formValue("file").trim(),
  Task: r.formValue("task"),
  AuthProfile: r.formValue("auth_profile"),
  SHA256: r.formValue("sha256").trim(),
  ID: r.formValue("id").trim(),
  Backend: r.formValue("backend"),
  AllowHTTP: r.formValue("allow_http") === "1",
  Confirm: r.formValue("confirm") === "1"
})

const profileNames = (u: UI) =>
  Effect.map(Effect.result(loadProfiles(u.rootDir)), (res) =>
    Result.isFailure(res) || res.success.profiles.length === 0 ? undefined : res.success.profiles.map((p) => p.id)
  )

export const importPage = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  yield* u.render(r, w, "import", {
    Tasks: TASKS,
    Profiles: yield* profileNames(u),
    Form: EMPTY_FORM,
    Trust: TRUST_NOTICE
  })
})

const CANT_IMPORT = "This LocalBase can’t import models."

/** The form's source as an import is asked for. */
const importRequest = (f: ImportForm): ImportRequest => ({
  source: f.Source,
  revision: "",
  sha256: f.SHA256,
  authProfile: f.AuthProfile,
  allowHttp: f.AllowHTTP,
  id: f.ID,
  task: f.Task,
  confirmed: f.Confirm,
  ...(f.File !== "" ? { files: [f.File] } : {})
})

const inPageWords = (e: Refused | Unavailable): string => {
  if (!(e instanceof Refused)) return `${e.service} is unavailable.`
  if (e.code === "import_choose_file") return "Choose one of the repository's files."
  if (e.code === "custom_source_unconfirmed") return "Confirm that you trust this custom source to download it."
  return boundedText(e.message, 512)
}

/** A plan as import.html reads it. */
const planView = (p: Plan) => ({
  ID: p.id,
  Name: p.name,
  Display: p.display,
  Revision: p.revision,
  Custom: p.custom,
  Task: p.task,
  License: p.license,
  Warnings: p.warnings.map((x) => ({ Code: x.code, Text: x.text })),
  Files: p.files.map((f) => ({ Filename: f.filename, Role: f.role, SizeBytes: f.sizeBytes, HashTrust: f.hashTrust })),
  TotalBytes: p.totalBytes,
  SizeKnown: p.sizeKnown,
  Choices: p.choices
})

export const importResolve = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const f = readImportForm(r)
  const data: Data = { Form: f, Tasks: TASKS }
  if (f.Source === "") {
    data.Error = "Enter a Hugging Face repository, a URL or a file path."
    return yield* u.render(r, w, "import", data, "import-plan")
  }
  const l = u.d.library
  if (l === undefined) {
    data.Error = CANT_IMPORT
    return yield* u.render(r, w, "import", data, "import-plan")
  }
  const res = yield* Effect.result(resolveImport(l, importRequest(f), ""))
  if (Result.isFailure(res)) {
    data.Error = inPageWords(res.failure)
    return yield* u.render(r, w, "import", data, "import-plan")
  }
  const plan = res.success
  data.Plan = planView(plan)
  data.Token = remember(u, f)
  data.Form = EMPTY_FORM // never echo the source or checksum back
  data.Insecure = plan.warnings.some((x) => x.code === WARN_INSECURE_HTTP)
  const rec = l.preview(plan)
  data.Options = options(l.registry, l.host(), rec, "")
  data.Recommended = rec.backendId === "" ? "" : (l.registry.get(rec.backendId)?.name ?? rec.backendId)
  yield* u.render(r, w, "import", data, "import-plan")
})

export const importStart = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const token = r.formValue("token")
  const remembered = recall(u, token)
  if (remembered === undefined) {
    return yield* u.render(r, w, "import", { Error: "This check expired. Check the source again." }, "import-plan")
  }
  const f: ImportForm = { ...remembered }
  const file = r.formValue("file").trim()
  if (file !== "") f.File = file
  const task = r.formValue("task")
  if (task !== "") f.Task = task
  f.Backend = r.formValue("backend")
  f.Confirm = r.formValue("confirm") === "1"
  const data: Data = { Tasks: TASKS }
  const fail = (msg: string) => {
    data.Error = msg
    return u.render(r, w, "import", data, "import-plan")
  }
  const l = u.d.library
  if (l === undefined) return yield* fail(CANT_IMPORT)
  const actor = yield* actorOf(u, r)
  const started = yield* Effect.result(startImport(l, importRequest(f), f.Backend, actor))
  if (Result.isFailure(started)) {
    yield* importRefused(l, actor, "start", "", started.failure)
    return yield* fail(inPageWords(started.failure))
  }
  forget(u, token)
  yield* u.render(r, w, "import", { Job: jobView(l.job(started.success.job)) }, "import-job")
})

const importRefused = (l: Library, actor: Actor, action: string, job: string, e: Refused | Unavailable) => {
  const [status, reason] = e instanceof Refused ? [e.status, e.code] : [503, "service_unavailable"]
  return l.changes.refused("imports", actor, { action, targetKind: "import-job", targetId: job }, status, reason)
}

export const importJob = (u: UI, r: Req, w: Res) => renderImportJob(u, r, w, r.pathValue("job"))

/** Stops an import and shows its job again; the page keeps polling until it has stopped. */
export const importCancel = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.postFormValue("job")
  const l = u.d.library
  if (l === undefined) {
    notFound(w)
    return
  }
  const actor = yield* actorOf(u, r)
  const cancelled = yield* Effect.result(cancelImport(l, id, actor))
  if (Result.isFailure(cancelled)) {
    yield* importRefused(l, actor, "cancel", "", cancelled.failure)
    notFound(w)
    return
  }
  yield* renderImportJob(u, r, w, id)
})

/** A model as the job card and the imported model's page read it. */
const modelView = (m: Model) => ({
  ID: m.id,
  Name: m.name,
  Tasks: m.tasks,
  Origin: m.origin,
  License: m.license,
  Variants: m.variants.map((v) => ({
    ID: v.id,
    Artifacts: v.artifacts.map((a) => ({
      Filename: a.filename,
      Role: a.role,
      Required: a.required,
      SizeBytes: a.sizeBytes,
      SHA256: a.sha256,
      HashTrust: a.hashTrust,
      Source: {
        Kind: a.source.kind,
        Repo: a.source.repo,
        Revision: a.source.revision,
        Path: a.source.path,
        AuthProfile: a.source.authProfile
      }
    }))
  }))
})

const factView = <T extends string | number>(f: Fact<T>) => ({
  Value: f.value,
  Source: f.source,
  Known: () => known(f)
})

const inspectionView = (ins: Map<string, Inspection>) => {
  const out: Record<string, unknown> = {}
  for (const [id, i] of ins) {
    out[id] = {
      Variant: {
        ID: i.variant.id,
        Format: factView(i.variant.format),
        Architecture: factView(i.variant.architecture),
        Precision: factView(i.variant.precision),
        ContextLength: factView(i.variant.contextLength)
      },
      Missing: i.missing,
      Problems: i.problems
    }
  }
  return out
}

const jobView = (j: Job | undefined) =>
  j === undefined
    ? undefined
    : {
        ID: j.id,
        State: j.state,
        Progress: {
          Phase: j.progress.phase,
          File: j.progress.file,
          Done: j.progress.done,
          Total: j.progress.total,
          Note: j.progress.note
        },
        Error: j.error,
        Detail: j.detail,
        Model: j.model === undefined ? undefined : modelView(j.model)
      }

const renderImportJob = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, id: string) {
  const job = u.d.library?.job(id)
  if (job === undefined) {
    notFound(w)
    return
  }
  const data: Data = { Job: jobView(job) }
  if (job.selection !== undefined) data.Backend = backendView(u, job.model?.id ?? "", job.selection)
  yield* u.render(r, w, "import", data, "import-job")
})

// ---- backends

/**
 * Who the change log names for a page's change: whoever the gateway's browser resolver names
 * (`d.principal`), not the guard's principal. Under --no-auth that is a signed-in session if there is
 * one, else "environment" with no id, never the synthetic no-auth principal.
 */
const actorOf = (u: UI, r: Req): Effect.Effect<Actor> =>
  Effect.gen(function* () {
    const resolve = u.d.principal
    if (resolve !== undefined) {
      // Outside --no-auth the guard has just resolved it; reuse that answer.
      const p = u.d.noAuth === true ? yield* resolve(r.auth) : r.principal
      if (p !== undefined && (u.d.noAuth === true || Auth.authenticated(p))) return { kind: p.kind, id: p.id }
    }
    return { kind: "environment", id: "" }
  })

export const backendsPage = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const l = u.d.library
  if (l === undefined) {
    notFound(w)
    return
  }
  const host = l.host()
  const here = (d: Definition) => runsOn(d, host) || installOf(host, d.id) === INSTALLED
  const row = (d: Definition) => ({
    Def: {
      ID: d.id,
      Name: d.name,
      BuiltIn: d.builtIn,
      Tasks: d.tasks,
      Formats: d.formats,
      Notes: d.notes
    },
    Install: here(d) ? installLabel(host, d.id) : ""
  })
  const listed = l.registry.all()
  const usable = listed.filter(here)
  // Installed first, then what installs on first use.
  const rank = (d: Definition) => {
    const state = installOf(host, d.id)
    return state === INSTALLED ? 0 : state === INSTALLABLE ? 1 : 2
  }
  yield* u.render(r, w, "backends", {
    Host: { Accelerators: host.accelerators, OS: host.os, Arch: host.arch },
    Skipped: l.registry.skipped(),
    InstallLabels: INSTALL_LABELS,
    Backends: usable.sort((a, b) => rank(a) - rank(b)).map(row),
    Others: listed.filter((d) => !here(d)).map(row)
  })
})

// ---- pending imports

/**
 * A resolved import waiting for confirmation. The page gets only its token, so a source URL with
 * signed query values or a typed checksum is never sent back to the browser.
 */
interface PendingImport {
  readonly form: ImportForm
  readonly created: number
}

const PENDING_TTL = 30 * 60 * 1000

const pending = (u: UI) => u.keep("imports.pending", () => new Map<string, PendingImport>())

const remember = (u: UI, f: ImportForm): string => {
  const p = pending(u)
  const now = Date.now()
  for (const [k, v] of p) if (now - v.created > PENDING_TTL) p.delete(k)
  const token = newId()
  p.set(token, { form: f, created: now })
  return token
}

const recall = (u: UI, token: string): ImportForm | undefined => {
  const p = pending(u).get(token)
  return p === undefined || Date.now() - p.created > PENDING_TTL ? undefined : p.form
}

const forget = (u: UI, token: string): void => {
  pending(u).delete(token)
}

// ---- the model page's panels

/** The backend panel and placement card on a model's page, and an imported model's own page. */
const DETAILS_PARTS: DetailsParts = {
  backend: (u, _r, id) =>
    Effect.gen(function* () {
      const l = u.d.library
      if (l === undefined) return { backend: undefined }
      const e = yield* Effect.result(l.get(id))
      if (Result.isFailure(e)) return { backend: undefined }
      const entry: Entry = e.success
      const sel = yield* Effect.result(l.selection(entry))
      const backend = Result.isSuccess(sel) ? backendView(u, entry.model.id, sel.success) : undefined
      if (!entry.imported) return { backend }
      const caps = yield* importCapabilities(u.d.store, u.d.catalog, entry)
      return {
        backend,
        imported: {
          Entry: entry,
          Imported: {
            Model: modelView(entry.model),
            Capabilities: caps.capabilities.map((c) => c.id),
            ToolsUnknown: hasTask(entry.model, "chat") && can(caps, "tool-calling") === undefined
          },
          Inspection: inspectionView(l.inspect(entry))
        }
      }
    }),
  placement: (u, r, id) => placementData(u, r, id, "", "")
}

detailsParts.current = DETAILS_PARTS
