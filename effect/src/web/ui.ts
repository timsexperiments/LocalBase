// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The UI's routes (web.go's New): Go 1.22 ServeMux patterns over the pages' handlers, and the
 * headers every answer carries. {@link makeUI} is what the gateway mounts under / and /app/.
 */
import { Effect } from "effect"
import type { AuthRequest } from "../auth/web.ts"
import * as admin from "./admin.ts"
import * as chat from "./chat.ts"
import * as connect from "./connect.ts"
import * as discover from "./discover.ts"
import { CSP, type Deps, type Handler, UI } from "./core.ts"
import * as home from "./home.ts"
import * as imports from "./imports.ts"
import * as lab from "./lab.ts"
import * as image from "./labimage.ts"
import * as runs from "./labruns.ts"
import * as speech from "./labspeech.ts"
import * as transcript from "./labtranscript.ts"
import * as video from "./labvideo.ts"
import { Req, Res, cleanPath, httpError, redirect } from "./http.ts"
import * as models from "./models.ts"
import * as placement from "./placement.ts"
import * as settings from "./settings.ts"
import * as studio from "./studio.ts"
import * as usage from "./usage.ts"
import * as voices from "./voices.ts"
import * as welcome from "./welcome.ts"

interface Route {
  readonly method: string | undefined
  readonly segments: ReadonlyArray<string>
  /** The pattern ends in "/": it matches every path under it. */
  readonly prefix: boolean
  readonly handler: Handler
}

const parsePattern = (pattern: string, handler: Handler): Route => {
  const space = pattern.indexOf(" ")
  const method = space < 0 ? undefined : pattern.slice(0, space)
  const path = space < 0 ? pattern : pattern.slice(space + 1)
  const prefix = path.endsWith("/")
  const segments = path.split("/").slice(1)
  if (prefix) segments.pop()
  return { method, segments, prefix, handler }
}

const unescape = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** A route's wildcards for a path, and whether it matched exactly (Go's exactMatch). */
interface Match {
  readonly values: Record<string, string>
  /** No multi wildcard (or trailing-slash prefix) took a non-empty rest of the path. */
  readonly exact: boolean
}

/** The route's wildcards for a path, or undefined when it doesn't match. */
const match = (route: Route, raw: ReadonlyArray<string>): Match | undefined => {
  const values: Record<string, string> = {}
  const segs = route.segments
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i] as string
    if (s === "{$}") return i === raw.length - 1 && raw[i] === "" ? { values, exact: true } : undefined
    if (s.startsWith("{") && s.endsWith("...}")) {
      // A multi wildcard follows a "/": "/m/{id...}" matches "/m/" but not "/m".
      if (raw.length <= i) return undefined
      const rest = raw.slice(i).join("/")
      values[s.slice(1, -4)] = unescape(rest)
      return { values, exact: rest === "" }
    }
    const part = raw[i]
    if (part === undefined) return undefined
    if (s.startsWith("{") && s.endsWith("}")) {
      if (part === "") return undefined
      values[s.slice(1, -1)] = unescape(part)
      continue
    }
    if (unescape(part) !== s) return undefined
  }
  if (route.prefix) {
    if (raw.length <= segs.length) return undefined
    return { values, exact: raw.length === segs.length + 1 && raw[segs.length] === "" }
  }
  return raw.length === segs.length ? { values, exact: true } : undefined
}

/** Go's cleanPath: path.Clean, keeping a trailing slash. */
const muxCleanPath = (p: string): string => {
  if (p === "") return "/"
  if (!p.startsWith("/")) p = "/" + p
  let np = cleanPath(p)
  if (p.endsWith("/") && np !== "/") np += "/"
  return np
}

/** Go's url.URL{Path: p}.EscapedPath(), for a path with no RawPath: p escaped as a path. */
const escapePathOf = (p: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(p)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~$&+,/:;=@]/.test(c)) out += c
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** The methods a request may use (GET bringing HEAD), sorted, for Go's Allow header. */
const sortedMethods = (ms: Set<string>): string => {
  if (ms.has("GET")) ms.add("HEAD")
  return [...ms].sort().join(", ")
}

/** How specific a pattern is: literal segments count most, then single wildcards, then a method. */
const specificity = (r: Route): number => {
  let n = 0
  for (const s of r.segments) {
    if (s.endsWith("...}")) n += 1
    else if (s.startsWith("{")) n += 100
    else n += 10_000
  }
  return n * 10 + (r.prefix ? 0 : 5) + (r.method === undefined ? 0 : 1)
}

/** The UI: its handler for a request, and the pages auth's local sign-in renders. */
export interface WebUI {
  readonly ui: UI
  /** Serves a request under / or /app/. */
  readonly handle: (r: AuthRequest, tls?: boolean) => Effect.Effect<Response>
}

export const makeUI = (d: Deps): WebUI => {
  const u = new UI(d)
  const routes: Array<Route> = []
  const add = (pattern: string, h: Handler) => routes.push(parsePattern(pattern, h))
  const need = (perm: string, h: Handler) => u.need(perm, h)
  const mutating = (perm: string, h: Handler) => u.mutating(perm, h)
  const uploading = (perm: string, limit: number, h: Handler) => u.uploading(perm, limit, h)

  add("GET /{$}", home.home)
  add("GET /app", home.home)
  add("GET /app/{$}", home.home)
  add("GET /app/welcome", need("models:read", welcome.welcome))
  add("GET /app/welcome/choose", need("models:read", welcome.welcomeChoose))
  add("POST /app/welcome/get", mutating("models:manage", welcome.welcomeGet))
  add("GET /app/welcome/getting", need("models:read", welcome.welcomeGetting))
  add("GET /app/welcome/progress", need("models:read", welcome.welcomeProgress))
  add("GET /app/chat", need("models:read", chat.chat))
  add("GET /app/chat/default", need("models:read", chat.chatDefault))
  add("GET /app/settings", need("models:read", settings.settings))
  add("POST /app/settings/hf-token", mutating("models:manage", settings.hfToken))
  add("POST /app/settings/computer-name", mutating("models:manage", settings.computerNameSave))
  add("POST /app/settings/update-check", mutating("models:read", settings.updateCheck))
  add("POST /app/settings/default-models", mutating("models:manage", settings.defaultModels))
  add("GET /app/admin", admin.admin)
  add("POST /app/admin/access", mutating("access:manage", admin.adminAccess))
  add("POST /app/admin/keys", mutating("keys:manage", admin.adminKeys))
  add("GET /app/usage", need("models:read", usage.usagePage))
  add("POST /app/usage/change", mutating("models:read", usage.usageChange))
  add("GET /app/connect", need("models:read", connect.connectPage))
  add("POST /app/connect/key", mutating("keys:manage", connect.connectKey))
  add("GET /app/assets/{name...}", (ui, r, w) => ui.asset(r, w))
  add("GET /app/models", need("models:read", models.library))
  add("GET /app/models/get", need("models:read", discover.getModels))
  add("POST /app/models/get/preview", mutating("models:manage", discover.discoverPreview))
  add("POST /app/models/get/add", mutating("models:manage", discover.discoverAdd))
  add("POST /app/models/get/recipe", mutating("models:manage", discover.discoverRecipe))
  add("GET /app/models/running", need("models:read", models.running))
  add("GET /app/strip", need("models:read", home.stripFragment))
  add("POST /app/models/unload/{id...}", mutating("models:manage", models.unload))
  add("GET /app/models/m/{id...}", need("models:read", models.details))
  add("POST /app/models/placement/{id...}", mutating("models:manage", placement.placementPost))
  add("GET /app/models/import", need("models:manage", imports.importPage))
  add("POST /app/models/import/resolve", mutating("models:manage", imports.importResolve))
  add("POST /app/models/import/start", mutating("models:manage", imports.importStart))
  add("POST /app/models/import/cancel", mutating("models:manage", imports.importCancel))
  add("GET /app/models/import/jobs/{job}", need("models:manage", imports.importJob))
  add("GET /app/models/backend/{id}", need("models:read", imports.backendPanel))
  add("POST /app/models/backend/{id}", mutating("models:manage", imports.backendPanel))
  add("GET /app/backends", need("models:read", imports.backendsPage))
  add("GET /app/studio", need("models:read", studio.studio))
  add("GET /app/studio/{tool}", need("models:read", studio.studioTool))
  add("GET /app/studio/tile/{id}", need("models:read", studio.studioTile))
  add("GET /app/lab", need("models:read", studio.labRedirect))
  add("GET /app/lab/voices", need("models:read", lab.labVoiceOptions))
  add("POST /app/lab/image", mutating("inference:image", lab.labImage))
  add("POST /app/lab/speech", mutating("inference:speech", speech.labSpeech))
  add("POST /app/lab/transcribe", uploading("inference:transcription", 26 << 20, lab.labTranscribe))
  add("GET /app/lab/results/{id}", need("models:read", lab.labResult))
  add("GET /app/lab/runs/{id}", need("models:read", runs.labRunGet))
  add("GET /app/lab/runs/{id}/export", need("models:read", transcript.labTranscriptExport))
  add("POST /app/lab/clear-lost", mutating("models:read", runs.labRunsClearLost))
  add("POST /app/lab/runs/{id}/stop", mutating("models:read", runs.labRunStop))
  add("POST /app/lab/runs/{id}/again", mutating("inference:image", image.labImageAgain))
  add("POST /app/lab/runs/{id}/remove", mutating("models:read", runs.labRunRemove))
  add("GET /app/lab/video/options", need("models:read", video.labVideoOptions))
  add("GET /app/lab/active", need("models:read", video.labActive))
  add("GET /app/lab/voices/preview", need("inference:speech", speech.labVoicePreview))
  add("GET /app/lab/speech/{id}", need("models:read", speech.labSpeechStatus))
  add("POST /app/lab/speech/{id}/stop", mutating("inference:speech", speech.labSpeechStop))
  add("POST /app/lab/speech/{id}/again", mutating("inference:speech", speech.labSpeechAgain))
  add("POST /app/lab/speech/{id}/remove", mutating("inference:speech", speech.labSpeechRemove))
  add("POST /app/lab/video/{id}/again", mutating("inference:video", video.labVideoAgain))
  add("POST /app/lab/video/{id}/remove", mutating("inference:video", video.labVideoRemove))
  add("POST /app/lab/video", uploading("inference:video", video.VIDEO_FORM_LIMIT + (64 << 10), video.labVideo))
  add("GET /app/lab/video/{id}", need("inference:video", video.labVideoStatus))
  add("POST /app/lab/video/{id}/cancel", mutating("inference:video", video.labVideoCancel))
  add("GET /app/lab/video/{id}/content", need("inference:video", video.labVideoContent))
  add("GET /app/voices", need("models:read", voices.voicesPage))
  add("POST /app/voices", uploading("models:manage", 13 << 20, voices.voiceCreate))
  add("POST /app/voices/{id}/rename", mutating("models:manage", voices.voiceRename))
  add("POST /app/voices/{id}/delete", mutating("models:manage", voices.voiceDelete))
  add("GET /app/voices/{id}/audio", need("models:manage", voices.voiceAudio))
  add("/app/", home.notFound)

  const handle = (ar: AuthRequest, tls = false): Effect.Effect<Response> =>
    Effect.gen(function* () {
      const r = new Req(ar, tls)
      const w = new Res()
      w.headers.set("X-Content-Type-Options", "nosniff")
      w.headers.set("Referrer-Policy", "same-origin")
      w.headers.set("Content-Security-Policy", CSP)
      // Go's ServeMux matches the cleaned escaped path, and redirects to it when cleaning changed it.
      const escaped = r.rawPath
      const path = muxCleanPath(escaped)
      const methodOK = (route: Route) =>
        route.method === undefined || route.method === r.method || (route.method === "GET" && r.method === "HEAD")
      /** The most specific route for the method, and the methods other routes on the path take. */
      const find = (p: string) => {
        const raw = p.split("/").slice(1)
        let best: { route: Route; m: Match } | undefined
        const others = new Set<string>()
        for (const route of routes) {
          const m = match(route, raw)
          if (m === undefined) continue
          if (!methodOK(route)) {
            if (route.method !== undefined) others.add(route.method)
            continue
          }
          if (best === undefined || specificity(route) > specificity(best.route)) best = { route, m }
        }
        return { best, others }
      }
      const found = find(path)
      const query = r.rawQuery === "" ? "" : "?" + r.rawQuery
      // A path that only matches with a trailing slash added is redirected there (matchOrRedirect).
      if ((found.best === undefined || !found.best.m.exact) && !path.endsWith("/")) {
        const slashed = find(path + "/")
        if (slashed.best?.m.exact === true) {
          redirect(w, r, escapePathOf(muxCleanPath(r.path)) + "/" + query, 307)
          return w.toResponse()
        }
      }
      if (path !== escaped) {
        // As Go does, the cleaned path is escaped again as the redirect's Path.
        redirect(w, r, escapePathOf(path) + query, 307)
        return w.toResponse()
      }
      const best = found.best
      if (best === undefined) {
        // Go's mux: a path some pattern has for another method is a 405; anything else a 404.
        const allowed = found.others
        if (!path.endsWith("/")) for (const m of find(path + "/").others) allowed.add(m)
        if (allowed.size > 0) {
          w.headers.set("Allow", sortedMethods(allowed))
          httpError(w, "Method Not Allowed", 405)
        } else httpError(w, "404 page not found", 404)
        return w.toResponse()
      }
      r.pathValues = best.m.values
      yield* best.route.handler(u, r, w)
      return w.toResponse()
    })

  return { ui: u, handle }
}
