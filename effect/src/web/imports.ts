// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Model import, backend selection and the backends page (imports.go, DESIGN §12.6). Detection
 * findings are labels and warnings: every registered backend stays selectable. The library's
 * records are shown through views with Go's field names.
 */
import { Effect, Result } from "effect"
import { WARN_INSECURE_HTTP } from "../acquire/plan.ts"
import type { Plan } from "../acquire/plan.ts"
import { loadProfiles } from "../acquire/profiles.ts"
import { checkSpace } from "../acquire/limits.ts"
import { type Request as AcquireRequest, resolve as acquireResolve } from "../acquire/resolve.ts"
import { backendChangedEvent } from "../audit/audit.ts"
import type { Registry } from "../backends/definition.ts"
import { INCOMPATIBLE, LIKELY, SUPPORTED, UNKNOWN, messages } from "../backends/detect.ts"
import { INSTALLABLE, INSTALLED, MISSING, type Host, installLabel } from "../backends/host.ts"
import type { Recommendation, Selection } from "../backends/routing.ts"
import { withOperation } from "../lease/lease.ts"
import type { Job } from "../library/jobs.ts"
import { type Entry, NotFoundError } from "../library/library.ts"
import type { Inspection } from "../models/inspect.ts"
import { type Fact, type Model, TASKS, known } from "../models/model.ts"
import { boundedText } from "../obs/event.ts"
import { newId } from "../root/root.ts"
import * as Auth from "../auth/auth.ts"
import { type Data, type UI } from "./core.ts"
import { type Req, type Res, notFound, pathEscape, redirect } from "./http.ts"
import { type DetailsParts, detailsParts } from "./models.ts"
import { placementData } from "./placement.ts"

export const RATING_LABELS: Readonly<Record<string, string>> = {
  [SUPPORTED]: "Supported",
  [LIKELY]: "Likely to work",
  [UNKNOWN]: "Support unknown",
  [INCOMPATIBLE]: "Detected as incompatible"
}

export const INSTALL_LABELS: Readonly<Record<string, string>> = {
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
   * backend by itself (#534), so "none detected as compatible" would be false.
   */
  readonly CustomChoice: boolean
  Message: string
  readonly Error: string
}

const nilIfEmpty = <A>(a: ReadonlyArray<A>): ReadonlyArray<A> | undefined => (a.length === 0 ? undefined : a)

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
    Warnings: nilIfEmpty(messages(o.warnings)),
    Reason: o.reasons[0]?.message ?? ""
  }))

/** customChoice: a custom (not built-in) backend rated supported or likely is among the choices. */
export const customChoice = (reg: Registry, rec: Recommendation): boolean =>
  rec.options.some((o) => (o.rating === SUPPORTED || o.rating === LIKELY) && reg.get(o.backendId)?.builtIn === false)

export const backendView = (u: UI, modelID: string, s: Selection): BackendView => {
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
    Options: nilIfEmpty(options(reg, l.host(), s.recommendation, s.backendId)),
    Recommended: rec === "" ? "" : (reg.get(rec)?.name ?? rec),
    CustomChoice: customChoice(reg, s.recommendation),
    Rating: f?.rating ?? "",
    RatingLabel: f === undefined ? "" : (RATING_LABELS[f.rating] ?? ""),
    Reasons: f === undefined ? undefined : nilIfEmpty(messages(f.reasons)),
    Warnings: f === undefined ? undefined : nilIfEmpty(messages(f.warnings)),
    Message: "",
    Error: ""
  }
}

/** An error's words, as Go's err.Error(). */
const errorText = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e)

// ---- model settings: backend

export const backendPanel = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.pathValue("id")
    if (r.header("HX-Request") !== "true") {
      redirect(w, r, "/app/models/m/" + pathEscape(id), 303)
      return
    }
    const l = u.d.library
    if (l === undefined) {
      notFound(w)
      return
    }
    let res: Result.Result<Selection, unknown>
    let msg = ""
    if (r.method === "POST" && r.formValue("reset") !== "") {
      res = yield* Effect.result(withOperation(u.rootDir, "update runtime configuration", l.resetBackend(id)))
      msg = "Reset to automatic selection."
      if (Result.isSuccess(res)) yield* auditBackendChoice(u, r, "reset", id, "")
    } else if (r.method === "POST") {
      const b = r.formValue("backend")
      if (b === "") res = Result.fail(new Error("choose a backend"))
      else {
        res = yield* Effect.result(withOperation(u.rootDir, "update runtime configuration", l.setBackend(id, b, "")))
        msg = "Saved for this device. Detection will not change it."
        if (Result.isSuccess(res)) yield* auditBackendChoice(u, r, "set", id, b)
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
    r.headers.set("HX-Target", "backend-panel-frag")
    yield* u.render(r, w, "details", { Backend: v })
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

export const readImportForm = (r: Req): ImportForm => ({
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

export const importPage = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    yield* u.render(r, w, "import", { Tasks: TASKS, Profiles: yield* profileNames(u), Form: EMPTY_FORM })
  })

export const resolvePlan = (u: UI, f: ImportForm) =>
  Effect.gen(function* () {
    const st = u.d.store
    const allowPrivate = st === undefined ? false : yield* Effect.orElseSucceed(st.privateImportsAllowed(), () => false)
    const allowLocal = st === undefined ? false : yield* Effect.orElseSucceed(st.localPathImportsAllowed(), () => false)
    let hfToken = ""
    if (st !== undefined) {
      const cfg = yield* Effect.result(st.loadConfig())
      if (Result.isSuccess(cfg)) hfToken = cfg.success.hfToken
    }
    if (hfToken === "") hfToken = process.env.HF_TOKEN ?? ""
    const req: AcquireRequest = {
      source: f.Source,
      revision: "",
      sha256: f.SHA256,
      authProfile: f.AuthProfile,
      allowHttp: f.AllowHTTP,
      id: f.ID,
      task: f.Task,
      allowPrivate,
      allowLocal,
      confirmed: f.Confirm,
      hfToken,
      ...(f.File !== "" ? { files: [f.File] } : {})
    }
    return yield* Effect.result(acquireResolve(u.rootDir, req))
  })

/** A plan with Go's field names, as import.html reads it. */
const planView = (p: Plan) => ({
  ID: p.id,
  Name: p.name,
  Display: p.display,
  Revision: p.revision,
  Custom: p.custom,
  Task: p.task,
  License: p.license,
  Warnings: nilIfEmpty(p.warnings.map((x) => ({ Code: x.code, Text: x.text }))),
  Files: nilIfEmpty(
    p.files.map((f) => ({ Filename: f.filename, Role: f.role, SizeBytes: f.sizeBytes, HashTrust: f.hashTrust }))
  ),
  TotalBytes: p.totalBytes,
  SizeKnown: p.sizeKnown,
  Choices: nilIfEmpty(p.choices)
})

export const importResolve = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const f = readImportForm(r)
    const data: Data = { Form: f, Tasks: TASKS }
    r.headers.set("HX-Target", "import-plan")
    if (f.Source === "") {
      data.Error = "Enter a Hugging Face repository, a URL or a file path."
      return yield* u.render(r, w, "import", data)
    }
    const res = yield* resolvePlan(u, f)
    if (Result.isFailure(res)) {
      data.Error = boundedText(errorText(res.failure), 512)
      return yield* u.render(r, w, "import", data)
    }
    const plan = res.success
    const l = u.d.library
    data.Plan = planView(plan)
    data.Token = remember(u, f)
    data.Form = EMPTY_FORM // never echo the source or checksum back
    data.Insecure = plan.warnings.some((x) => x.code === WARN_INSECURE_HTTP)
    if (l !== undefined) {
      const rec = l.preview(plan)
      data.Options = nilIfEmpty(options(l.registry, l.host(), rec, ""))
      data.Recommended = rec.backendId === "" ? "" : (l.registry.get(rec.backendId)?.name ?? rec.backendId)
    }
    yield* u.render(r, w, "import", data)
  })

export const importStart = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const token = r.formValue("token")
    const remembered = recall(u, token)
    r.headers.set("HX-Target", "import-plan")
    if (remembered === undefined) {
      return yield* u.render(r, w, "import", { Error: "This check expired. Check the source again." })
    }
    const f: ImportForm = { ...remembered }
    const file = r.formValue("file").trim()
    if (file !== "") f.File = file
    f.Backend = r.formValue("backend")
    f.Confirm = r.formValue("confirm") === "1"
    const data: Data = { Tasks: TASKS }
    const fail = (msg: string) => {
      data.Error = msg
      return u.render(r, w, "import", data)
    }
    const res = yield* resolvePlan(u, f)
    if (Result.isFailure(res)) return yield* fail(boundedText(errorText(res.failure), 512))
    const plan = res.success
    if (plan.choices.length > 0) return yield* fail("Choose one of the repository's files.")
    if (plan.custom && !f.Confirm) return yield* fail("Confirm that you trust this custom source to download it.")
    if (plan.task === "") return yield* fail("Choose what the model does.")
    const l = u.d.library
    if (l === undefined) return yield* fail("This LocalBase can’t import models.")
    if (Result.isSuccess(yield* Effect.result(l.get(plan.id)))) {
      return yield* fail(
        "A model with id " + plan.id + " already exists. Check the source again with another model id."
      )
    }
    if (f.Backend !== "" && f.Backend !== "auto" && l.registry.get(f.Backend) === undefined) {
      return yield* fail("That backend is not registered.")
    }
    const space = yield* Effect.result(checkSpace(u.rootDir, plan))
    if (Result.isFailure(space)) return yield* fail(boundedText(errorText(space.failure), 512))
    const started = yield* Effect.result(l.startImport(plan, f.Backend))
    if (Result.isFailure(started)) return yield* fail(errorText(started.failure))
    if (f.Backend !== "" && f.Backend !== "auto") yield* auditBackendChoice(u, r, "import", plan.id, f.Backend)
    forget(u, token)
    r.headers.set("HX-Target", "import-job")
    yield* u.render(r, w, "import", { Job: jobView(l.job(started.success)) })
  })

export const importJob = (u: UI, r: Req, w: Res) => renderImportJob(u, r, w, r.pathValue("job"))

/** importCancel stops an import and shows its job again; the page keeps polling until it has stopped. */
export const importCancel = (u: UI, r: Req, w: Res) => {
  const id = r.postFormValue("job")
  if (u.d.library === undefined || !u.d.library.cancelImport(id)) {
    notFound(w)
    return Effect.void
  }
  return renderImportJob(u, r, w, id)
}

/** A model with Go's field names, as the job card and the imported model's page read it. */
const modelView = (m: Model) => ({
  ID: m.id,
  Name: m.name,
  Tasks: nilIfEmpty(m.tasks),
  Capabilities: nilIfEmpty(m.capabilities),
  Origin: m.origin,
  License: m.license,
  Variants: nilIfEmpty(
    m.variants.map((v) => ({
      ID: v.id,
      Artifacts: nilIfEmpty(
        v.artifacts.map((a) => ({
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
      )
    }))
  )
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
      Missing: nilIfEmpty(i.missing),
      Problems: nilIfEmpty(i.problems)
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

const renderImportJob = (u: UI, r: Req, w: Res, id: string) =>
  Effect.gen(function* () {
    const job = u.d.library?.job(id)
    if (job === undefined) {
      notFound(w)
      return
    }
    const data: Data = { Job: jobView(job) }
    if (job.selection !== undefined) data.Backend = backendView(u, job.model?.id ?? "", job.selection)
    r.headers.set("HX-Target", "import-job")
    yield* u.render(r, w, "import", data)
  })

// ---- backends

/**
 * auditBackendChoice records who chose what runs a model. Ids only. As in Go, the actor is whoever
 * the gateway's own browser resolver names (`d.principal`), not the guard's principal: under
 * --no-auth that is a signed-in session if there is one, else "environment" with no id, never the
 * synthetic no-auth principal.
 */
export const auditBackendChoice = (
  u: UI,
  r: Req,
  action: string,
  model: string,
  backend: string
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const log = u.d.log
    if (log === undefined) return
    let actor = { kind: "environment", id: "" }
    const resolve = u.d.principal
    if (resolve !== undefined) {
      // Outside --no-auth the guard has just resolved it; reuse that answer.
      const p = u.d.noAuth === true ? yield* resolve(r.auth) : r.principal
      if (p !== undefined && (u.d.noAuth === true || Auth.authenticated(p))) actor = { kind: p.kind, id: p.id }
    }
    const e = backendChangedEvent(actor, action, model, backend)
    log("info", e.message, Object.fromEntries(e.attrs))
  })

export const backendsPage = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const l = u.d.library
    if (l === undefined) {
      notFound(w)
      return
    }
    const host = l.host()
    const rows = l.registry.all().map((d) => ({
      Def: {
        ID: d.id,
        Name: d.name,
        BuiltIn: d.builtIn,
        Tasks: nilIfEmpty(d.tasks),
        Formats: nilIfEmpty(d.formats),
        Notes: d.notes
      },
      Install: installLabel(host, d.id)
    }))
    yield* u.render(r, w, "backends", {
      Host: { Accelerators: nilIfEmpty(host.accelerators), OS: host.os, Arch: host.arch },
      Skipped: nilIfEmpty(l.registry.skipped()),
      InstallLabels: INSTALL_LABELS,
      Backends: nilIfEmpty(rows)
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
export const DETAILS_PARTS: DetailsParts = {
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
      return {
        backend,
        imported: { Imported: { Model: modelView(entry.model) }, Inspection: inspectionView(l.inspect(entry)) }
      }
    }),
  placement: (u, r, id) => placementData(u, r, id, "", "")
}

detailsParts.current = DETAILS_PARTS
