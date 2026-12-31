// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * First run: a computer with no chat model goes from hello, to choosing one, to its
 * download, to a first chat. Sizes and fit are the catalog's and this machine's.
 */
import { Effect, Result } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import type { Data, UI } from "./core.ts"
import * as F from "./funcs.ts"
import { hostName } from "./host.ts"
import { type Req, type Res, goTo, notFound, redirect } from "./http.ts"
import { num, optionalNumber, record, records, str } from "./json.ts"
import { isVerified } from "../install/checksums.ts"
import { REASON_CHECK_FAILED } from "../install/reason.ts"
import { isObject } from "../shared/guards.ts"
import { removalOf } from "./removal.ts"
import { roomDoubt } from "./room.ts"
import { type CatalogRow, catalogRow, catalogRows, freeDisk, installedBytes, machineOf, task } from "./models.ts"

/** The API's answer, or undefined when the request failed. */
const ask = (u: UI, r: Req, path: string) =>
  u.api(r, "GET", path, undefined, record).pipe(Effect.orElseSucceed(() => undefined))

export const welcome = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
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

/** One chat model on the choosing page. */
export interface WelcomeChoice extends CatalogRow {
  TooBigDisk: boolean
  Pick: boolean
  /** The smallest download that fits, or the model with the same weights that does more. */
  Quick: boolean
  /** The largest that fits this computer's whole memory, whatever else is open. */
  Best: boolean
}

export const welcomeChoices = Effect.fnUntraced(function* (u: UI, r: Req) {
  const { rows } = yield* catalogRows(u, "chat")
  return chooseFrom(yield* withLiveState(u, r, rows), freeDisk(u.rootDir))
})

/** Asks the gateway which models are installing, and whether each other one would fit right now. */
export const withLiveState = Effect.fnUntraced(function* (u: UI, r: Req, rows: Array<CatalogRow>) {
  const ids = yield* installing(u, r)
  const canManage = Auth.can(u.caller(r), "models:manage")
  for (const row of rows) {
    row.CanManage = canManage
    row.Installing = ids.includes(row.ID)
    const a = yield* ask(u, r, `/_localbase/models/${encodeURIComponent(row.ID)}/admission?assumeInstalled=1`)
    if (a === undefined) continue
    const refusal = isObject(a.refusal) ? a.refusal : undefined
    if (a.admitted === true) row.Room = "now"
    else if (refusal?.permanent === true) row.Room = "never"
    else if (refusal?.code === "insufficient_memory") {
      row.Room = "close-others"
      row.FreeFirstBytes = Math.max(num(a.requestedBytes) + num(a.reserveBytes) - num(a.availableBytes), 0)
    }
    if (row.ExceedsGpu && row.Room !== "" && row.Room !== "never") row.Room = "over-gpu"
    else if (row.Room === "close-others" && row.Fit === "unlikely") row.Room = "unlikely"
    if (row.Installed || row.Room === "") continue
    row.Doubt = roomDoubt(row.Room)
    row.Fit = row.Room === "now" ? "fits" : row.Room === "never" ? "wont-fit" : row.Doubt !== "" ? "unlikely" : row.Room
    if (a.demandSource === "estimated") continue
    row.Forecast = true
    const requested = optionalNumber(a.requestedBytes)
    if (requested !== undefined) row.UsesBytes = requested
  }
  const total = (yield* u.readHost(r))?.memory.total ?? 0
  for (const row of rows) {
    if (row.Fit !== "wont-fit" || row.Forecast || row.Installed) continue
    row.Room = "never"
    row.MayNotFit = F.mayNotFitText(row.UsesBytes, total)
    row.Doubt = row.MayNotFit
  }
  return rows
})

/**
 * Marks two choices and puts them first: "quick start", the smallest that fits memory and disk (or, if none
 * is here yet, one with the same weights that does more and fits as well), which is also the one picked, and "best for this computer", the largest that fits its whole memory, as in
 * `models recommend` (library/taskPlan.ts).
 */
export const chooseFrom = (rows: ReadonlyArray<CatalogRow>, disk: number): Array<WelcomeChoice> => {
  const out: Array<WelcomeChoice> = []
  let pick = -1
  let fallback = -1
  let best = -1
  rows.forEach((row, i) => {
    const c: WelcomeChoice = {
      ...row,
      TooBigDisk: !row.Installed && disk >= 0 && row.DownloadBytes > disk,
      Pick: false,
      Quick: false,
      Best: false
    }
    const cur = out[pick]
    const better =
      pick < 0 ||
      (row.Installed && cur !== undefined && !cur.Installed) ||
      (cur !== undefined && row.Installed === cur.Installed && row.DownloadBytes < cur.DownloadBytes)
    const suits = !c.TooBigDisk && row.Fit !== "wont-fit" && row.Fit !== "unlikely"
    if (suits && better) pick = i
    const holds = row.Room === "now" || row.Room === "close-others"
    if (suits && holds && row.SizeBytes > (out[best]?.SizeBytes ?? 0)) best = i
    // Only consider models with a warning when nothing clearly fits.
    if (
      !c.TooBigDisk &&
      (c.Doubt !== "" || c.Fit === "unlikely") &&
      (fallback < 0 || c.DownloadBytes < out[fallback]!.DownloadBytes)
    )
      fallback = i
    out.push(c)
  })
  const least = out[pick]
  if (least !== undefined && !least.Installed) {
    const more = out.findIndex(
      (c) => c.Outdoes.includes(least.ID) && !c.TooBigDisk && c.Fit !== "wont-fit" && c.Room === least.Room
    )
    if (more >= 0) pick = more
  }
  if (pick >= 0) out[pick]!.Quick = true
  if (best >= 0) out[best]!.Best = true
  if (pick < 0) pick = fallback
  if (pick >= 0) out[pick]!.Pick = true
  const rank = (c: WelcomeChoice) => (c.Quick ? 0 : c.Best ? 1 : 2)
  return out.sort((a, b) => rank(a) - rank(b))
}

export const welcomeChoose = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = yield* downloading(u, r)
  if (id !== "") {
    redirect(w, "/app/welcome/getting?model=" + encodeURIComponent(id), 302)
    return
  }
  yield* renderChooseAsking(u, r, w, "", "")
})

/** The models being installed right now. */
const installing = Effect.fnUntraced(function* (u: UI, r: Req) {
  const answer = yield* ask(u, r, "/_localbase/model-management")
  return records(answer?.models)
    .filter(({ operation }) => {
      const { action, state } = record(operation)
      return action === "install" && state === "running"
    })
    .map(({ id }) => str(id))
})

/** The chat model being installed right now, or "". */
export const downloading = Effect.fnUntraced(function* (u: UI, r: Req) {
  const ids = yield* installing(u, r)
  return (
    ids.find((id) => {
      const s = u.d.catalog?.byId(id)
      return s !== undefined && task(s)[1]
    }) ?? ""
  )
})

/** Draws choose, asking first about a model that may not load. */
const renderChooseAsking = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, failure: string, ask: string) {
  const choices = yield* welcomeChoices(u, r)
  if (ask !== "") for (const c of choices) c.Pick = c.ID === ask
  const picked = choices.findIndex((c) => c.Pick)
  const data: Data = {
    Step: "choose",
    Choices: choices,
    Failure: failure,
    DiskShort: choices.length > 0 && !choices.some((c) => !c.TooBigDisk),
    AnyForecast: choices.some((c) => c.Room !== ""),
    CanManage: Auth.can(u.caller(r), "models:manage")
  }
  if (picked >= 0) {
    data.Picked = choices[picked]
    if (ask !== "") data.Confirm = choices[picked]
  }
  yield* u.render(r, w, "welcome", data)
})

/** Starts installing a catalog model, and says why it couldn't ("" when it did). */
export const startInstall = Effect.fnUntraced(function* (u: UI, r: Req, id: string) {
  const install = { modelId: id, action: "install" }
  const started = yield* Effect.result(u.api(r, "POST", "/_localbase/model-management", install, record))
  if (Result.isFailure(started)) return started.failure.message
  return started.success.state === "failed" ? str(started.success.detail) : ""
})

/** Gets a model from its row in the catalog, or from its own page. */
export const getFromCatalog = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const s = u.d.catalog?.byId(r.postFormValue("modelId"))
  if (s === undefined) return notFound(w)
  if (r.postFormValue("anyway") !== s.modelId) {
    const { row } = yield* catalogRow(u, yield* machineOf(u), s)
    yield* withLiveState(u, r, [row])
    if (!row.Installed && row.Doubt !== "") return yield* u.fragment(w, "get", "catalog-action", row)
  }
  const Failure = yield* startInstall(u, r, s.modelId)
  yield* u.fragment(w, "get", "catalog-action", {
    ID: s.modelId,
    Name: CatalogSpec.name(s),
    Fit: "",
    Doubt: "",
    CanManage: true,
    Installing: Failure === "",
    Failure
  })
})

/** Starts the download of the chosen model. */
export const welcomeGet = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.postFormValue("modelId")
  const s = u.d.catalog?.byId(id)
  if (s !== undefined && installedBytes(u, s) > 0) {
    goTo(w, r, yield* finishInstall(u, r, id))
    return
  }
  if (r.postFormValue("anyway") !== id && (yield* welcomeChoices(u, r)).some((c) => c.ID === id && c.Doubt !== "")) {
    yield* renderChooseAsking(u, r, w, "", id)
    return
  }
  const failure = yield* startInstall(u, r, id)
  const first = r.postFormValue("from") !== "models"
  if (failure !== "" && first) {
    yield* renderChooseAsking(u, r, w, failure, "")
    return
  }
  if (first) chose(u, r, id)
  goTo(w, r, "/app/welcome/getting?model=" + encodeURIComponent(id))
})

const chosenOf = (u: UI) => u.keep("welcome.chosen", () => new Map<string, string>())

const ownerOf = (u: UI, r: Req): string => {
  const p = u.caller(r)
  return Auth.authenticated(p) ? Auth.ownerId(p) : ""
}

/** Records that this person started installing id from first run. */
export const chose = (u: UI, r: Req, id: string) => chosenOf(u).set(ownerOf(u, r), id)

/** Finishes id from a GET only if this person started it here. */
const finishChosen = Effect.fnUntraced(function* (u: UI, r: Req, id: string) {
  const chosen = chosenOf(u)
  const owner = ownerOf(u, r)
  if (chosen.get(owner) !== id) return "/app/models"
  chosen.delete(owner)
  return yield* finishInstall(u, r, id)
})

/** A model's download as the gateway reports it. */
export interface WelcomeInstall {
  ID: string
  Name: string
  Installed: boolean
  State: string
  Done: number
  Total: number
  Word: string
  Left: string
  /** Someone cancelled it. */
  Cancelled: boolean
  Failed: boolean
  Reason: string
  Detail: string
  /** It failed because a file could not be checked. Reason says so, and that the file is kept. */
  Unchecked: boolean
  /** What it found wrong with a file that was already here. */
  Note: string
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

/** Says why a download stopped, in plain words. */
export const installFailure = (detail: string, total: number, free: number, reason = ""): string => {
  if (reason === REASON_CHECK_FAILED) return detail
  if (free >= 0 && total > free) {
    return `There isn’t enough disk space. This needs ${F.sizeText(total)}, and ${F.sizeText(free)} is free.`
  }
  if (detail.startsWith("Interrupted"))
    return "LocalBase stopped before this finished. It can pick up where it left off."
  return "The download stopped. This is usually the connection."
}

/** Says what a download is doing, from the installer's own events. */
const installWords = (detail: string): string => {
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

/** Every model's install state, and why it couldn't be read ("" when it could). */
export const readInstalls = (u: UI, r: Req) =>
  u.api(r, "GET", "/_localbase/model-management", undefined, record).pipe(
    Effect.match({
      onSuccess: (answer) => ({ models: records(answer.models), msg: "" }),
      onFailure: (e) => ({ models: [], msg: e.message })
    })
  )

export const readInstall = (u: UI, r: Req, id: string) =>
  Effect.map(readInstalls(u, r), ({ models, msg }) => ({ v: installOf(u, models, id), msg }))

/** One model's install, from the state of them all. */
export const installOf = (u: UI, models: ReadonlyArray<Record<string, unknown>>, id: string): WelcomeInstall => {
  const v: WelcomeInstall = {
    ID: id,
    Name: id,
    Installed: false,
    State: "",
    Done: 0,
    Total: 0,
    Word: "",
    Left: "",
    Cancelled: false,
    Failed: false,
    Reason: "",
    Detail: "",
    Unchecked: false,
    Note: ""
  }
  const s = u.d.catalog?.byId(id)
  if (s !== undefined) v.Name = CatalogSpec.name(s)
  for (const m of models) {
    if (m.id !== id) continue
    v.Installed = m.installed === true
    const op = isObject(m.operation) ? m.operation : undefined
    if (op !== undefined) {
      v.State = str(op.state)
      v.Cancelled = v.State === "cancelled"
      v.Word = installWords(str(op.detail))
      v.Done = num(op.downloadedBytes)
      v.Total = num(op.totalBytes)
      v.Note = str(op.note)
      if (v.State === "failed") {
        v.Failed = true
        const detail = str(op.detail)
        const reason = isObject(op.error) ? str(op.error["reason"]) : ""
        v.Reason = installFailure(detail, v.Total, freeDisk(u.rootDir), reason)
        v.Unchecked = reason === REASON_CHECK_FAILED
        v.Detail = v.Unchecked ? "" : detail
      } else if (!v.Cancelled) {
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
  return v
}

/** What the last install of a model without a download card found wrong with its files ("" for nothing). */
export const installRemarks = (u: UI, r: Req, spec: CatalogSpec.Spec) =>
  Effect.map(readInstall(u, r, spec.modelId), ({ v }) => {
    const dir = join(u.rootDir, "models", spec.kind)
    // A command in a terminal can have checked or removed the files since.
    const unverified = spec.artifacts.some((a) => {
      const path = join(dir, a.filename)
      return (existsSync(path) || existsSync(path + ".partial")) && !isVerified(path, a, dir)
    })
    const failure = v.Unchecked ? unverified : v.Failed && v.Note !== "" && !v.Installed
    return [v.Note, failure ? v.Reason : ""].filter(Boolean).join(" ")
  })

/** Makes the finished model the one new chats use, and says where to go. */
const finishInstall = Effect.fnUntraced(function* (u: UI, r: Req, id: string) {
  const send = (action: string) => u.api(r, "POST", "/_localbase/model-management", { modelId: id, action })
  // A model that isn't enabled yet can't be activated.
  return yield* send("activate").pipe(
    Effect.catch(() => Effect.andThen(send("enable"), send("activate"))),
    Effect.match({ onSuccess: () => "/app/chat?ready=1", onFailure: () => "/app/models" })
  )
})

/** Whether this person is getting id as their first model. */
export const firstModel = (u: UI, r: Req, id: string): boolean => chosenOf(u).get(ownerOf(u, r)) === id

/** What an unfinished download left on disk. */
const keptBytes = (u: UI, id: string): number => {
  const s = u.d.catalog?.byId(id)
  return s === undefined ? 0 : (removalOf(u, s, undefined)?.Bytes ?? 0)
}

const progressData = Effect.fnUntraced(function* (u: UI, r: Req, v: WelcomeInstall, msg: string) {
  return {
    Install: { ...v, Kept: v.Failed || v.Cancelled ? keptBytes(u, v.ID) : 0 },
    Failure: msg,
    Host: yield* nameOfHost(u, r),
    FirstModel: firstModel(u, r, v.ID),
    CanManage: Auth.can(u.caller(r), "models:manage")
  }
})

export const welcomeGetting = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.queryGet("model")
  const { v, msg } = yield* readInstall(u, r, id)
  if (msg === "" && v.Installed) {
    redirect(w, yield* finishChosen(u, r, id), 303)
    return
  }
  yield* u.render(r, w, "welcome", { Step: "getting", ...(yield* progressData(u, r, v, msg)) })
})

export const welcomeProgress = (u: UI, r: Req, w: Res) => drawProgress(u, r, w, r.queryGet("model"), "")

/** Draws a download's progress again; failure says why the last action didn't work. */
export const drawProgress = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, id: string, failure: string) {
  const { v, msg } = yield* readInstall(u, r, id)
  if (msg === "" && v.Installed) {
    w.headers.set("HX-Redirect", yield* finishChosen(u, r, id))
    w.writeHeader(204)
    return
  }
  yield* u.fragment(w, "welcome", "welcome-progress", yield* progressData(u, r, v, failure || msg))
})

/** This computer's name, on its own. */
const nameOfHost = (u: UI, r: Req) => Effect.map(u.readHost(r), (h) => hostName(u.d.computerName ?? "", h))
