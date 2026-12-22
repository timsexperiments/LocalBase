// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * First run: a computer with no chat model goes from hello, to choosing one, to its
 * download, to a first chat. Sizes and fit are the catalog's and this machine's.
 */
import { Effect, Result } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import type { Data, UI } from "./core.ts"
import * as F from "./funcs.ts"
import { hostName } from "./host.ts"
import { type Req, type Res, redirect } from "./http.ts"
import { field, num, optionalNumber, record, records, str } from "./json.ts"
import { isObject } from "../shared/guards.ts"
import { type CatalogRow, catalogRows, freeDisk, installedBytes } from "./models.ts"

/** The API's answer, or undefined when the request failed. */
const ask = (u: UI, r: Req, path: string) =>
  u.api(r, "GET", path, undefined, record).pipe(Effect.orElseSucceed(() => undefined))

export const welcome = Effect.fn("web.welcome")(function* (u: UI, r: Req, w: Res) {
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

export const welcomeChoices = Effect.fn("web.welcomeChoices")(function* (u: UI, r: Req) {
  const { rows } = yield* catalogRows(u, "chat")
  return chooseFrom(yield* withForecast(u, r, rows), freeDisk(u.rootDir))
})

/** withForecast asks the gateway whether each model that isn't installed would fit right now. */
export const withForecast = Effect.fn("web.withForecast")(function* (u: UI, r: Req, rows: Array<CatalogRow>) {
  for (const row of rows) {
    if (row.Installed) continue
    const a = yield* ask(u, r, `/_localbase/models/${encodeURIComponent(row.ID)}/admission?assumeInstalled=1`)
    if (a === undefined) continue
    if (a.demandSource === "estimated") continue
    const refusal = isObject(a.refusal) ? a.refusal : undefined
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
    const requested = optionalNumber(a.requestedBytes)
    if (requested !== undefined) {
      row.UsesBytes = requested
      if (row.Fit === "close-others") {
        row.FreeFirstBytes = Math.max(requested + num(a.reserveBytes) - num(a.availableBytes), 0)
      }
    }
  }
  let free = -1
  const h = yield* u.readHost(r)
  if (h !== undefined && h.memory.total !== undefined && h.memory.available !== undefined) {
    free = F.memoryRows(h.memory.total, h.memory.available, h.memory.localBase.bytes)[2]
  }
  for (const row of rows) {
    if (row.Fit === "wont-fit" && !row.Forecast && !row.Installed) row.MayNotFit = F.mayNotFitText(row.UsesBytes, free)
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

export const welcomeChoose = Effect.fn("web.welcomeChoose")(function* (u: UI, r: Req, w: Res) {
  const id = yield* downloading(u, r)
  if (id !== "") {
    redirect(w, "/app/welcome/getting?model=" + encodeURIComponent(id), 302)
    return
  }
  yield* renderChooseAsking(u, r, w, "", "")
})

/** downloading names a model being installed right now, or "". */
export const downloading = Effect.fn("web.downloading")(function* (u: UI, r: Req) {
  const answer = yield* ask(u, r, "/_localbase/model-management")
  const running = records(answer?.models).find((m) => {
    const op = record(m.operation)
    return op.action === "install" && op.state === "running"
  })
  return str(running?.id)
})

/** renderChooseAsking draws choose, asking first about a model that may not fit. */
const renderChooseAsking = Effect.fn("web.renderChooseAsking")(function* (
  u: UI,
  r: Req,
  w: Res,
  failure: string,
  ask: string
) {
  const choices = yield* welcomeChoices(u, r)
  if (ask !== "") for (const c of choices) c.Pick = c.ID === ask
  const picked = choices.findIndex((c) => c.Pick)
  const data: Data = {
    Step: "choose",
    Choices: choices,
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
export const welcomeGet = Effect.fn("web.welcomeGet")(function* (u: UI, r: Req, w: Res) {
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
  const install = { modelId: id, action: "install" }
  const started = yield* Effect.result(u.api(r, "POST", "/_localbase/model-management", install, record))
  if (Result.isFailure(started)) {
    yield* renderChooseAsking(u, r, w, started.failure.message, "")
    return
  }
  if (started.success.state === "failed") {
    yield* renderChooseAsking(u, r, w, str(started.success.detail), "")
    return
  }
  chose(u, r, id)
  loadPage(w, r, "/app/welcome/getting?model=" + encodeURIComponent(id))
})

const chosenOf = (u: UI) => u.keep("welcome.chosen", () => new Map<string, string>())

const ownerOf = (u: UI, r: Req): string => {
  const p = u.caller(r)
  return Auth.authenticated(p) ? Auth.ownerId(p) : ""
}

/** chose records that this person started installing id from first run. */
export const chose = (u: UI, r: Req, id: string) => chosenOf(u).set(ownerOf(u, r), id)

/** finishChosen finishes id from a GET only if this person started it here. */
const finishChosen = Effect.fn("web.finishChosen")(function* (u: UI, r: Req, id: string) {
  const chosen = chosenOf(u)
  const owner = ownerOf(u, r)
  if (chosen.get(owner) !== id) return "/app/models"
  chosen.delete(owner)
  return yield* finishInstall(u, r, id)
})

/** loadPage sends htmx to a real page load. */
const loadPage = (w: Res, r: Req, path: string): void => {
  if (r.header("HX-Request") === "true") {
    w.headers.set("HX-Redirect", path)
    w.writeHeader(204)
    return
  }
  redirect(w, path, 303)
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

const readInstall = Effect.fn("web.readInstall")(function* (u: UI, r: Req, id: string) {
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
  const answer = yield* Effect.result(u.api(r, "GET", "/_localbase/model-management", undefined, record))
  if (Result.isFailure(answer)) return { v, msg: answer.failure.message }
  for (const m of records(field(answer.success, "models"))) {
    if (m.id !== id) continue
    v.Installed = m.installed === true
    const op = isObject(m.operation) ? m.operation : undefined
    if (op !== undefined) {
      v.State = str(op.state)
      v.Word = installWords(str(op.detail))
      v.Done = num(op.downloadedBytes)
      v.Total = num(op.totalBytes)
      if (v.State === "failed") {
        v.Failed = true
        v.Detail = str(op.detail)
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
const finishInstall = Effect.fn("web.finishInstall")(function* (u: UI, r: Req, id: string) {
  const send = (action: string) => u.api(r, "POST", "/_localbase/model-management", { modelId: id, action })
  // A model that isn't enabled yet can't be activated.
  return yield* send("activate").pipe(
    Effect.catch(() => Effect.andThen(send("enable"), send("activate"))),
    Effect.match({ onSuccess: () => "/app/chat?ready=1", onFailure: () => "/app/models" })
  )
})

export const welcomeGetting = Effect.fn("web.welcomeGetting")(function* (u: UI, r: Req, w: Res) {
  const id = r.queryGet("model")
  const { v, msg } = yield* readInstall(u, r, id)
  if (msg === "" && v.Installed) {
    redirect(w, yield* finishChosen(u, r, id), 303)
    return
  }
  yield* u.render(r, w, "welcome", { Step: "getting", Install: v, Failure: msg, Host: yield* nameOfHost(u, r) })
})

export const welcomeProgress = Effect.fn("web.welcomeProgress")(function* (u: UI, r: Req, w: Res) {
  const id = r.queryGet("model")
  const { v, msg } = yield* readInstall(u, r, id)
  if (msg === "" && v.Installed) {
    w.headers.set("HX-Redirect", yield* finishChosen(u, r, id))
    w.writeHeader(204)
    return
  }
  yield* u.fragment(w, "welcome", "welcome-progress", { Install: v, Failure: msg, Host: yield* nameOfHost(u, r) })
})

/** This computer's name, on its own. */
const nameOfHost = (u: UI, r: Req) => Effect.map(u.readHost(r), (h) => hostName(u.d.computerName ?? "", h))
