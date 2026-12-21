// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Studio (studio.go, DESIGN §22.15, §27): a landing page of tools, each with its own page. The
 * landing says what each tool makes and whether it can run here, and shows the person's latest
 * results.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { STUDIO_NAMES, type UI } from "./core.ts"
import { type Req, type Res, notFound, queryEscape, redirect } from "./http.ts"
import { type LabModel, lab, labModels } from "./lab.ts"
import { labRuns, splitLost } from "./labruns.ts"
import { readyVideoModels } from "./labvideo.ts"
import { installedBytes } from "./models.ts"
import { searchModels } from "./search.ts"

export { STUDIO_NAMES }

/** The tools with a page, in landing order. */
export const STUDIO_TOOLS = ["image", "video", "speech", "transcribe", "decisions", "search"]

/** How many results the landing's strip holds; the strip scrolls within itself. */
export const STUDIO_RECENT_MAX = 6

/** One tool on the landing. */
interface StudioCard {
  readonly Tool: string
  readonly Name: string
  readonly Line: string
  Href: string
  /** ready | needs | ask | denied */
  State: string
  /** The page's banner already says it, so the row need not repeat it. */
  Calm: boolean
}

/**
 * installedOnly keeps the models a tool can really run. A fresh install selects default models
 * before any of them has been downloaded, and selected isn't usable.
 */
export const installedOnly = <M extends LabModel>(u: UI, models: ReadonlyArray<M>): Array<M> =>
  models.filter((m) => {
    const s = u.d.catalog?.byId(m.ID)
    return s !== undefined && installedBytes(u, s) > 0
  })

/** decisionModels are the selected models that answer typed questions. */
export const decisionModels = (u: UI): Array<LabModel> =>
  labModels(u, "llm").filter((m) => {
    const s = u.d.catalog?.byId(m.ID)
    return s !== undefined && CatalogSpec.isDecision(s)
  })

/** toolAvailable says whether a person may use a tool and whether it has a model, with the Get models filter. */
export const toolAvailable = (u: UI, r: Req, tool: string) =>
  Effect.gen(function* () {
    const p = u.caller(r)
    const of = (perm: string, n: number, filter: string) => ({ allowed: Auth.can(p, perm), hasModel: n > 0, filter })
    switch (tool) {
      case "image":
        return of("inference:image", installedOnly(u, labModels(u, "image")).length, "images")
      case "video":
        return of("inference:video", readyVideoModels(u).length, "video")
      case "speech":
        return of("inference:speech", installedOnly(u, labModels(u, "tts")).length, "speech")
      case "transcribe":
        return of("inference:transcription", installedOnly(u, labModels(u, "stt")).length, "transcription")
      case "decisions":
        return of("inference:decision", installedOnly(u, decisionModels(u)).length, "decisions")
      case "search":
        return of("inference:embeddings", (yield* searchModels(u)).length, "embeddings")
    }
    return { allowed: false, hasModel: false, filter: "" }
  })

const LINES: Readonly<Record<string, string>> = {
  image: "A picture, from a few words.",
  video: "A short clip, from words or a picture.",
  speech: "A script, read in a voice.",
  transcribe: "A recording, turned into words.",
  decisions: "A question, with odds you can read.",
  search: "Your own text, searched by meaning."
}

export const studio = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    // What was lost has nothing to show here.
    const { kept } = splitLost(yield* labRuns(u, r))
    const canGet = Auth.can(u.caller(r), "models:manage")
    const cards: Array<StudioCard> = []
    let usable = false
    let missing = false
    for (const tool of STUDIO_TOOLS) {
      const c: StudioCard = {
        Tool: tool,
        Name: STUDIO_NAMES[tool] ?? "",
        Line: LINES[tool] ?? "",
        Href: "/app/studio/" + tool,
        State: "ready",
        Calm: false
      }
      const { allowed, hasModel, filter } = yield* toolAvailable(u, r, tool)
      if (!allowed) {
        c.State = "denied"
        c.Href = ""
      } else if (!hasModel && canGet) {
        c.State = "needs"
        c.Href = "/app/models/get?filter=" + queryEscape(filter)
        missing = true
      } else if (!hasModel) {
        c.State = "ask"
        c.Href = ""
        missing = true
      } else usable = true
      cards.push(c)
    }
    if (missing && !usable) for (const c of cards) c.Calm = true
    const recent = kept.slice(0, STUDIO_RECENT_MAX)
    yield* u.render(r, w, "studio", {
      Cards: cards,
      Recent: recent.length === 0 ? undefined : recent,
      NoModels: missing && !usable,
      CanGet: canGet
    })
  })

/** studioTile re-draws one result on the landing while it is being made; a result gone answers with nothing. */
export const studioTile = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    for (const it of yield* labRuns(u, r)) {
      if (it.ID === r.pathValue("id")) return yield* u.fragment(r, w, "studio", "studio-tile", it)
    }
    w.headers.set("Content-Type", "text/html; charset=utf-8")
  })

/** studioTool is one tool's page. */
export const studioTool = (u: UI, r: Req, w: Res) => {
  const tool = r.pathValue("tool")
  if (!STUDIO_TOOLS.includes(tool)) {
    notFound(w)
    return Effect.void
  }
  return lab(u, r, w, tool)
}

/** labRedirect keeps old Lab links working. */
export const labRedirect = (_u: UI, r: Req, w: Res) => {
  let target = "/app/studio"
  const tab = r.queryGet("tab")
  if (STUDIO_TOOLS.includes(tab)) target += "/" + tab
  redirect(w, r, target, 302)
  return Effect.void
}
