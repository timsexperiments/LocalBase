// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * First run (welcome.go): a computer with no chat model goes from hello, to choosing one, to its
 * download, to a first chat. Sizes and fit are the catalog's and this machine's.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { type Data, type UI, objectField } from "./core.ts"
import * as F from "./funcs.ts"
import { type Req, type Res, pathEscape, queryEscape, redirect } from "./http.ts"
import { type CatalogRow, catalogRows, freeDisk, installedBytes } from "./models.ts"

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const numOf = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)

export const welcome = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const p = u.caller(r)
    yield* u.render(r, w, "welcome", {
      Step: "hello",
      FreeDisk: freeDisk(u.rootDir),
      CanManage: Auth.can(p, "models:manage"),
      CanAdmin: Auth.can(p, "access:read") || Auth.can(p, "keys:read"),
      NoSignIn: u.d.signInEnabled !== true,
      Host: yield* nameOfHost(u, r)
    })
  })

/** The stated rule behind the "Small download" label: size only. */
const SMALL_DOWNLOAD = 5_000_000_000

/** One chat model on the choosing page. */
export interface WelcomeChoice extends CatalogRow {
  TooBigDisk: boolean
  Small: boolean
  Pick: boolean
}

export const welcomeChoices = (u: UI, r: Req) =>
  Effect.gen(function* () {
    const { rows } = yield* catalogRows(u, "chat")
    return chooseFrom(yield* withForecast(u, r, rows), freeDisk(u.rootDir))
  })

/** withForecast asks the gateway whether each model that isn't installed would fit right now. */
export const withForecast = (u: UI, r: Req, rows: Array<CatalogRow>) =>
  Effect.gen(function* () {
    for (const row of rows) {
      if (row.Installed) continue
      const res = yield* u.apiCall(
        r,
        "GET",
        `/_localbase/models/${pathEscape(row.ID)}/admission?assumeInstalled=1`,
        undefined,
        (v) => objectField(v, undefined)
      )
      const a = res.value
      if (res.msg !== "" || a === undefined) continue
      if (a.demandSource === "estimated") continue
      const refusal = objectField(a, "refusal")
      if (a.admitted === true) {
        row.Fit = "fits"
        row.Forecast = true
      } else if (refusal !== undefined && refusal.permanent === true) {
        row.Fit = "wont-fit"
        row.Forecast = true
      } else if (refusal !== undefined && refusal.code === "insufficient_memory") {
        row.Fit = "close-others"
        row.Forecast = true
      } else continue
      const requested = numOf(a.requestedBytes)
      if (requested !== undefined) {
        row.UsesBytes = requested
        if (row.Fit === "close-others") {
          row.FreeFirstBytes = Math.max(requested + (numOf(a.reserveBytes) ?? 0) - (numOf(a.availableBytes) ?? 0), 0)
        }
      }
    }
    let free = -1
    const h = yield* u.readHost(r)
    if (h !== undefined && h.memory.total !== undefined && h.memory.available !== undefined) {
      free = F.memoryRows(h.memory.total, h.memory.available, h.memory.localBase.bytes)[2]
    }
    for (const row of rows) {
      if (row.Fit === "wont-fit" && !row.Forecast && !row.Installed)
        row.MayNotFit = F.mayNotFitText(row.UsesBytes, free)
    }
    return rows
  })

/** chooseFrom picks the smallest that fits both memory and disk, so the first download is small. */
export const chooseFrom = (rows: ReadonlyArray<CatalogRow>, disk: number): Array<WelcomeChoice> => {
  const out: Array<WelcomeChoice> = []
  let pick = -1
  let fallback = -1
  rows.forEach((row, i) => {
    const c: WelcomeChoice = {
      ...row,
      Small: !row.Installed && row.DownloadBytes < SMALL_DOWNLOAD,
      TooBigDisk: !row.Installed && disk >= 0 && row.DownloadBytes > disk,
      Pick: false
    }
    const cur = out[pick]
    const better =
      pick < 0 ||
      (row.Installed && cur !== undefined && !cur.Installed) ||
      (cur !== undefined && row.Installed === cur.Installed && row.DownloadBytes < cur.DownloadBytes)
    if (!c.TooBigDisk && row.Fit !== "wont-fit" && better) pick = i
    // Only consider models with a warning when nothing clearly fits.
    if (!c.TooBigDisk && c.MayNotFit !== "" && (fallback < 0 || c.DownloadBytes < out[fallback]!.DownloadBytes))
      fallback = i
    out.push(c)
  })
  if (pick < 0) pick = fallback
  if (pick >= 0) (out[pick] as WelcomeChoice).Pick = true
  return out
}

export const welcomeChoose = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = yield* downloading(u, r)
    if (id !== "") {
      redirect(w, r, "/app/welcome/getting?model=" + queryEscape(id), 302)
      return
    }
    yield* renderChooseAsking(u, r, w, "", "")
  })

/** downloading names a model being installed right now, or "". */
export const downloading = (u: UI, r: Req) =>
  Effect.gen(function* () {
    const res = yield* u.apiCall(r, "GET", "/_localbase/model-management", undefined, (v) => objectField(v, undefined))
    if (res.msg !== "" || res.value === undefined) return ""
    const list = Array.isArray(res.value.models) ? res.value.models : []
    for (const m of list) {
      const op = objectField(objectField(m, undefined), "operation")
      if (op !== undefined && op.action === "install" && op.state === "running")
        return str(objectField(m, undefined)?.id) ?? ""
    }
    return ""
  })

/** renderChooseAsking draws choose, asking first about a model that may not fit. */
const renderChooseAsking = (u: UI, r: Req, w: Res, failure: string, ask: string) =>
  Effect.gen(function* () {
    const choices = yield* welcomeChoices(u, r)
    if (ask !== "") for (const c of choices) c.Pick = c.ID === ask
    const picked = choices.findIndex((c) => c.Pick)
    const data: Data = {
      Step: "choose",
      Choices: choices.length === 0 ? undefined : choices,
      Failure: failure,
      DiskShort: choices.length > 0 && !choices.some((c) => !c.TooBigDisk),
      AnyForecast: choices.some((c) => c.Forecast),
      SmallRule: "5 GB",
      CanManage: Auth.can(u.caller(r), "models:manage")
    }
    if (picked >= 0) {
      data.Picked = choices[picked]
      if (ask !== "") data.Confirm = choices[picked]
    }
    yield* u.render(r, w, "welcome", data)
  })

/** welcomeGet starts the download of the chosen model. */
export const welcomeGet = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.postFormValue("modelId")
    const s = u.d.catalog?.byId(id)
    if (s !== undefined && installedBytes(u, s) > 0) {
      loadPage(w, r, yield* finishInstall(u, r, id))
      return
    }
    if (
      r.postFormValue("anyway") !== id &&
      (yield* welcomeChoices(u, r)).some((c) => c.ID === id && c.MayNotFit !== "")
    ) {
      yield* renderChooseAsking(u, r, w, "", id)
      return
    }
    const res = yield* u.apiCall(r, "POST", "/_localbase/model-management", { modelId: id, action: "install" }, (v) =>
      objectField(v, undefined)
    )
    if (res.msg !== "") {
      yield* renderChooseAsking(u, r, w, res.msg, "")
      return
    }
    if (fieldFold(res.value, "state") === "failed") {
      yield* renderChooseAsking(u, r, w, fieldFold(res.value, "detail") ?? "", "")
      return
    }
    chose(u, r, id)
    loadPage(w, r, "/app/welcome/getting?model=" + queryEscape(id))
  })

/** A string member matched case-insensitively, as json.Unmarshal into an untagged struct field. */
const fieldFold = (o: Record<string, unknown> | undefined, name: string): string | undefined => {
  if (o === undefined) return undefined
  let out: string | undefined
  for (const [k, v] of Object.entries(o)) if (k.toLowerCase() === name && typeof v === "string") out = v
  return out
}

const chosenOf = (u: UI) => u.keep("welcome.chosen", () => new Map<string, string>())

const ownerOf = (u: UI, r: Req): string => {
  const p = u.caller(r)
  return Auth.authenticated(p) ? Auth.ownerId(p) : ""
}

/** chose records that this person started installing id from first run. */
export const chose = (u: UI, r: Req, id: string) => chosenOf(u).set(ownerOf(u, r), id)

/** finishChosen finishes id from a GET only if this person started it here. */
const finishChosen = (u: UI, r: Req, id: string) =>
  Effect.gen(function* () {
    const chosen = chosenOf(u)
    const owner = ownerOf(u, r)
    if (chosen.get(owner) !== id) return "/app/models"
    chosen.delete(owner)
    return yield* finishInstall(u, r, id)
  })

/** loadPage sends htmx to a real page load. */
export const loadPage = (w: Res, r: Req, path: string): void => {
  if (r.header("HX-Request") === "true") {
    w.headers.set("HX-Redirect", path)
    w.writeHeader(204)
    return
  }
  redirect(w, r, path, 303)
}

/** A model's download as the gateway reports it. */
interface WelcomeInstall {
  ID: string
  Name: string
  Installed: boolean
  State: string
  Done: number
  Total: number
  Word: string
  Left: string
  Failed: boolean
  Reason: string
  Detail: string
}

const PACE_AFTER_MS = 20_000
const PACE_BYTES = 50_000_000

/** left says how long a download will take, from its measured speed so far. */
export const paceLeft = (
  since: Map<string, { at: number; bytes: number }>,
  id: string,
  now: number,
  done: number,
  total: number
): string => {
  const unknown = "How long this takes depends on your connection."
  const mark = since.get(id)
  if (mark === undefined || done < mark.bytes) {
    since.set(id, { at: now, bytes: done })
    return unknown
  }
  const elapsed = now - mark.at
  const moved = done - mark.bytes
  if (elapsed < PACE_AFTER_MS || moved < PACE_BYTES || total <= done) return unknown
  const seconds = (total - done) / (moved / (elapsed / 1000))
  const minutes = Math.ceil(seconds / 60)
  if (minutes <= 1) return "Less than a minute left."
  if (minutes >= 120) return "More than two hours left."
  return `About ${minutes} minutes left.`
}

/** installFailure says why a download stopped, in plain words. */
export const installFailure = (detail: string, total: number, free: number): string => {
  if (free >= 0 && total > free) {
    return `There isn’t enough disk space. This needs ${F.sizeText(total)}, and ${F.sizeText(free)} is free.`
  }
  if (detail.startsWith("Interrupted"))
    return "LocalBase stopped before this finished. It can pick up where it left off."
  return "The download stopped. This is usually the connection."
}

/** installWords says what a download is doing, from the installer's own events. */
export const installWords = (detail: string): string => {
  switch (detail) {
    case "download-progress":
    case "download-started":
    case "download-completed":
      return "Downloading."
    case "verification-started":
    case "verification-completed":
      return "Checking each file as it arrives."
    case "Preparing installation":
      return "Getting started."
  }
  return "Working on it."
}

const readInstall = (u: UI, r: Req, id: string) =>
  Effect.gen(function* () {
    const v: WelcomeInstall = {
      ID: id,
      Name: id,
      Installed: false,
      State: "",
      Done: 0,
      Total: 0,
      Word: "",
      Left: "",
      Failed: false,
      Reason: "",
      Detail: ""
    }
    const s = u.d.catalog?.byId(id)
    if (s !== undefined) v.Name = CatalogSpec.name(s)
    const res = yield* u.apiCall(r, "GET", "/_localbase/model-management", undefined, (x) => objectField(x, undefined))
    if (res.msg !== "") return { v, msg: res.msg }
    const list = Array.isArray(res.value?.models) ? (res.value?.models as Array<unknown>) : []
    for (const m0 of list) {
      const m = objectField(m0, undefined)
      if (m === undefined || m.id !== id) continue
      v.Installed = m.installed === true
      const op = objectField(m, "operation")
      if (op !== undefined) {
        v.State = str(op.state) ?? ""
        v.Word = installWords(str(op.detail) ?? "")
        v.Done = numOf(op.downloadedBytes) ?? 0
        v.Total = numOf(op.totalBytes) ?? 0
        if (v.State === "failed") {
          v.Failed = true
          v.Detail = str(op.detail) ?? ""
          v.Reason = installFailure(v.Detail, v.Total, freeDisk(u.rootDir))
        } else {
          v.Left = paceLeft(
            u.keep("welcome.pace", () => new Map<string, { at: number; bytes: number }>()),
            id,
            Date.now(),
            v.Done,
            v.Total
          )
        }
      }
    }
    return { v, msg: "" }
  })

/** finishInstall makes the finished model the one new chats use, and says where to go. */
const finishInstall = (u: UI, r: Req, id: string) =>
  Effect.gen(function* () {
    const send = (action: string) =>
      Effect.map(
        u.apiCall(r, "POST", "/_localbase/model-management", { modelId: id, action }, (v) => ({ v })),
        (res) => res.msg
      )
    if ((yield* send("activate")) !== "" && ((yield* send("enable")) !== "" || (yield* send("activate")) !== "")) {
      return "/app/models"
    }
    return "/app/chat?ready=1"
  })

export const welcomeGetting = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.queryGet("model")
    const { v, msg } = yield* readInstall(u, r, id)
    if (msg === "" && v.Installed) {
      redirect(w, r, yield* finishChosen(u, r, id), 303)
      return
    }
    yield* u.render(r, w, "welcome", { Step: "getting", Install: v, Failure: msg, Host: yield* nameOfHost(u, r) })
  })

export const welcomeProgress = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.queryGet("model")
    const { v, msg } = yield* readInstall(u, r, id)
    if (msg === "" && v.Installed) {
      w.headers.set("HX-Redirect", yield* finishChosen(u, r, id))
      w.writeHeader(204)
      return
    }
    yield* u.fragment(r, w, "welcome", "welcome-progress", { Install: v, Failure: msg, Host: yield* nameOfHost(u, r) })
  })

/** nameOfHost is this computer's name, on its own. */
export const nameOfHost = (u: UI, r: Req) => Effect.map(u.readHost(r), (h) => u.hostName(h))
