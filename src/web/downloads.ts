// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A model's download on the Library and on its own page: its progress, and cancelling, resuming or
 * discarding it. What was downloaded before a cancel stays until someone resumes or discards it.
 */
import { Effect, Result } from "effect"
import { existsSync } from "node:fs"
import * as Auth from "../auth/auth.ts"
import type { Spec } from "../catalog/spec.ts"
import { artifactPaths } from "../library/files.ts"
import type { UI } from "./core.ts"
import { goTo, notFound, type Req, type Res } from "./http.ts"
import { record } from "./json.ts"
import { installedBytes } from "./models.ts"
import { removalOf, removeModel } from "./removal.ts"
import { drawProgress, firstModel, installOf, readInstalls, startInstall, type WelcomeInstall } from "./welcome.ts"

export interface DownloadCard extends WelcomeInstall {
  /** It is downloading now, so the card asks again. */
  readonly Running: boolean
  /** Bytes an unfinished download left on disk. */
  readonly Kept: number
  readonly CanManage: boolean
  readonly Failure: string
}

/** Whether anything of a model is on disk. Most models have nothing, and this is much quicker than a plan. */
const hasAnyFile = (u: UI, spec: Spec): boolean =>
  artifactPaths(u.rootDir, spec).some((path) => existsSync(path) || existsSync(path + ".partial"))

const cardOf = (u: UI, r: Req, installs: ReadonlyArray<Record<string, unknown>>, spec: Spec, failure: string) => {
  if (installedBytes(u, spec) > 0) return undefined
  const v = installOf(u, installs, spec.modelId)
  if (v.Installed) return undefined
  const Running = v.State === "running"
  if (!Running && failure === "" && !hasAnyFile(u, spec)) return undefined
  const Kept = Running ? 0 : (removalOf(u, spec, undefined)?.Bytes ?? 0)
  if (!Running && Kept === 0 && failure === "") return undefined
  const CanManage = Auth.can(u.caller(r), "models:manage")
  return { ...v, Running, Kept, CanManage, Failure: failure } satisfies DownloadCard
}

/** The download of a catalog model; undefined when it isn't downloading and left nothing unfinished. */
export const downloadCard = Effect.fnUntraced(function* (u: UI, r: Req, id: string, failure = "") {
  const spec = u.d.catalog?.byId(id)
  if (spec === undefined || installedBytes(u, spec) > 0) return undefined
  return cardOf(u, r, (yield* readInstalls(u, r)).models, spec, failure)
})

/** The downloads running or left unfinished, the running one first. */
export const downloadCards = Effect.fnUntraced(function* (u: UI, r: Req) {
  const { models } = yield* readInstalls(u, r)
  const cards = (u.d.catalog?.all() ?? []).flatMap((spec) => cardOf(u, r, models, spec, "") ?? [])
  return cards.sort((a, b) => Number(b.Running) - Number(a.Running))
})

const draw = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, id: string, failure: string) {
  const card = yield* downloadCard(u, r, id, failure)
  if (card !== undefined) return yield* u.fragment(w, "library", "download-card", card)
  // It finished or was discarded, which changes the rest of the page too.
  w.headers.set("HX-Refresh", "true")
  w.writeHeader(204)
})

export const download = (u: UI, r: Req, w: Res) => draw(u, r, w, r.queryGet("model"), "")

/** Does what a download's button says, and why it couldn't ("" when it did). */
const act = Effect.fnUntraced(function* (u: UI, r: Req, id: string, action: string) {
  if (action === "resume") return yield* startInstall(u, r, id)
  const done =
    action === "discard"
      ? removeModel(u, r, id)
      : u.api(r, "POST", "/_localbase/model-management", { modelId: id, action: "cancel" }, record)
  const result = yield* Effect.result(done)
  return Result.isFailure(result) ? result.failure.message : ""
})

export const downloadPost = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.postFormValue("modelId")
  const action = r.postFormValue("action")
  const spec = u.d.catalog?.byId(id)
  if (spec === undefined || !["cancel", "resume", "discard"].includes(action)) return notFound(w)
  // A download that finished meanwhile is an installed model, which has its own way to be removed.
  const finished = installedBytes(u, spec) > 0
  const failure = finished ? "" : yield* act(u, r, id, action)
  if (r.postFormValue("from") !== "getting") return yield* draw(u, r, w, id, failure)
  if (action === "discard" && !finished && failure === "") {
    return goTo(w, r, firstModel(u, r, id) ? "/app/welcome/choose" : "/app/models/get")
  }
  yield* drawProgress(u, r, w, id, failure)
})
