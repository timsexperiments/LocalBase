// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The UI's routes, each with the guard it needs, and the headers every answer carries.
 * {@link makeUI} is what the gateway mounts under / and /app/.
 */
import { Effect } from "effect"
import type { AuthRequest } from "../auth/web.ts"
import { nameRoute } from "../otlp/trace.ts"
import * as admin from "./admin.ts"
import { serveAsset } from "./assets.ts"
import * as chat from "./chat.ts"
import * as connect from "./connect.ts"
import { CSP, type Deps, type Handler, UI } from "./core.ts"
import * as discover from "./discover.ts"
import * as home from "./home.ts"
import { Req, Res, cleanPath, httpError, notFound, redirect } from "./http.ts"
import * as imports from "./imports.ts"
import * as lab from "./lab.ts"
import * as image from "./labimage.ts"
import * as runs from "./labruns.ts"
import * as speech from "./labspeech.ts"
import * as transcript from "./labtranscript.ts"
import * as video from "./labvideo.ts"
import * as models from "./models.ts"
import * as removal from "./removal.ts"
import * as downloads from "./downloads.ts"
import * as placement from "./placement.ts"
import * as settings from "./settings.ts"
import * as studio from "./studio.ts"
import * as tools from "./tools.ts"
import * as usage from "./usage.ts"
import * as voices from "./voices.ts"
import * as welcome from "./welcome.ts"

interface Route {
  readonly pattern: string
  /** The pattern's path, as traces name it. */
  readonly path: string
  readonly method: string | undefined
  readonly segments: ReadonlyArray<string>
  /** The pattern ends in "/": it matches every path under it. */
  readonly prefix: boolean
  readonly handler: Handler
}

/** A pattern is "METHOD /path" or "/path", with {name}, {name...} and {$} (the path ends here). */
const parsePattern = (pattern: string, handler: Handler): Route => {
  const space = pattern.indexOf(" ")
  const method = space < 0 ? undefined : pattern.slice(0, space)
  const path = pattern.slice(space + 1)
  const segments = path.split("/").slice(1)
  const prefix = segments.at(-1) === ""
  if (prefix) segments.pop()
  const named = path.replace("{$}", "").replaceAll("...}", "}")
  return { pattern, path: named, method, segments, prefix, handler }
}

const unescape = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** The route's wildcards for a path's segments, or undefined when it doesn't match. */
const match = (route: Route, parts: ReadonlyArray<string>): Record<string, string> | undefined => {
  const values: Record<string, string> = {}
  for (const [i, segment] of route.segments.entries()) {
    if (segment === "{$}") return i === parts.length - 1 && parts[i] === "" ? values : undefined
    const part = parts[i]
    if (part === undefined) return undefined
    if (segment.endsWith("...}")) {
      values[segment.slice(1, -4)] = unescape(parts.slice(i).join("/"))
      return values
    }
    if (segment.startsWith("{")) {
      if (part === "") return undefined
      values[segment.slice(1, -1)] = unescape(part)
    } else if (unescape(part) !== segment) return undefined
  }
  const rest = parts.length - route.segments.length
  return (route.prefix ? rest > 0 : rest === 0) ? values : undefined
}

/** How specific a pattern is: literal segments count most, then single wildcards, then a method. */
const specificity = (route: Route): number => {
  let n = 0
  for (const s of route.segments) n += s.endsWith("...}") ? 1 : s.startsWith("{") ? 100 : 10_000
  return n * 10 + (route.prefix ? 0 : 5) + (route.method === undefined ? 0 : 1)
}

const takes = (route: Route, method: string): boolean =>
  route.method === undefined || route.method === method || (route.method === "GET" && method === "HEAD")

export interface WebUI {
  /** The pages, including the sign-in pages the gateway asks for. */
  readonly ui: UI
  readonly patterns: ReadonlyArray<string>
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
  add("POST /app/settings/web-search", mutating("system:manage", settings.webSearch))
  add("POST /app/settings/computer-name", mutating("models:manage", settings.computerNameSave))
  add("POST /app/settings/update-check", mutating("models:read", settings.updateCheck))
  add("POST /app/settings/default-models", mutating("models:manage", settings.defaultModels))
  add("GET /app/admin", admin.admin)
  add("POST /app/admin/access", mutating("access:manage", admin.adminAccess))
  add("POST /app/admin/keys", mutating("keys:manage", admin.adminKeys))
  add("GET /app/usage", need("models:read", usage.usagePage))
  add("POST /app/usage/change", mutating("models:read", usage.usageChange))
  add("GET /app/connect", need("models:read", connect.connectPage))
  add("GET /app/connect/received", need("keys:manage", connect.connectReceived))
  add("POST /app/connect/key", mutating("keys:manage", connect.connectKey))
  add("GET /app/assets/{name...}", (_, r, w) => Effect.sync(() => serveAsset(r, w)))
  add("GET /app/models", need("models:read", models.library))
  add("GET /app/models/get", need("models:read", discover.getModels))
  add("POST /app/models/get/preview", mutating("models:manage", discover.discoverPreview))
  add("POST /app/models/get/add", mutating("models:manage", discover.discoverAdd))
  add("POST /app/models/get/install", mutating("models:manage", welcome.getFromCatalog))
  add("POST /app/models/get/recipe", mutating("models:manage", discover.discoverRecipe))
  add("GET /app/models/running", need("models:read", models.running))
  add("GET /app/strip", need("models:read", home.stripFragment))
  add("POST /app/models/unload/{id...}", mutating("models:manage", models.unload))
  add("GET /app/models/download", need("models:read", downloads.download))
  add("POST /app/models/download", mutating("models:manage", downloads.downloadPost))
  add("POST /app/models/remove/{id...}", mutating("models:manage", removal.removePost))
  add("POST /app/models/use/{id...}", mutating("models:manage", models.use))
  add("GET /app/models/m/{id...}", need("models:read", models.details))
  add("POST /app/settings/context-size", mutating("models:manage", settings.contextSize))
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
  add("GET /app/lab/voices", need("models:read", lab.labVoiceOptions))
  add("POST /app/lab/image", mutating("inference:image", lab.labImage))
  add("POST /app/lab/image/source", uploading("inference:image", image.SOURCE_FORM_LIMIT, image.labImageSource))
  add("POST /app/lab/speech", mutating("inference:speech", speech.labSpeech))
  add("POST /app/lab/transcribe", uploading("inference:transcription", 26 << 20, lab.labTranscribe))
  add("POST /app/lab/transcribe/{id}/again", mutating("inference:transcription", lab.labTranscribeAgain))
  add("GET /app/lab/transcribe/{id}/edit", need("models:read", transcript.labTranscriptEdit))
  add(
    "POST /app/lab/transcribe/{id}/edit",
    uploading("models:read", transcript.TRANSCRIPT_FORM_LIMIT, transcript.labTranscriptSave)
  )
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
  add("GET /app/tools", need("tools:manage", tools.toolsPage))
  add("POST /app/tools", mutating("tools:manage", tools.toolSave))
  add("POST /app/tools/{id}/edit", mutating("tools:manage", tools.toolSave))
  add("POST /app/tools/{id}/remove", mutating("tools:manage", tools.toolRemove))
  add("POST /app/tools/{id}/refresh", mutating("tools:manage", tools.toolRefresh))
  add("POST /app/tools/{id}/tool", mutating("tools:manage", tools.toolChoose))
  add("GET /app/voices", need("models:read", voices.voicesPage))
  add("POST /app/voices", uploading("models:manage", 13 << 20, voices.voiceCreate))
  add("POST /app/voices/{id}/rename", mutating("models:manage", voices.voiceRename))
  add("POST /app/voices/{id}/delete", mutating("models:manage", voices.voiceDelete))
  add("GET /app/voices/{id}/audio", need("models:manage", voices.voiceAudio))
  add("/app/", home.notFound)

  /** The most specific route for the request, and the methods other routes on its path take. */
  const find = (method: string, path: string) => {
    const parts = path.split("/").slice(1)
    let best: { route: Route; values: Record<string, string> } | undefined
    const others = new Set<string>()
    for (const route of routes) {
      const values = match(route, parts)
      if (values === undefined) continue
      if (!takes(route, method)) others.add(route.method as string)
      else if (best === undefined || specificity(route) > specificity(best.route)) best = { route, values }
    }
    return { best, others }
  }

  const route = (r: Req, w: Res): Effect.Effect<void> => {
    const cleaned = cleanPath("/" + r.rawPath)
    const path = r.rawPath.endsWith("/") && cleaned !== "/" ? cleaned + "/" : cleaned
    if (path !== r.rawPath) {
      redirect(w, r.rawQuery === "" ? path : path + "?" + r.rawQuery, 307)
      return Effect.void
    }
    const { best, others } = find(r.method, path)
    if (best !== undefined) {
      r.pathValues = best.values
      return Effect.andThen(nameRoute(r.method, best.route.path), best.route.handler(u, r, w))
    }
    if (others.size === 0) notFound(w)
    else {
      if (others.has("GET")) others.add("HEAD")
      w.headers.set("Allow", [...others].sort().join(", "))
      httpError(w, "Method Not Allowed", 405)
    }
    return Effect.void
  }

  const handle = (ar: AuthRequest, tls = false): Effect.Effect<Response> =>
    Effect.suspend(() => {
      const r = new Req(ar, tls)
      const w = new Res()
      w.headers.set("X-Content-Type-Options", "nosniff")
      w.headers.set("Referrer-Policy", "same-origin")
      w.headers.set("Content-Security-Policy", CSP)
      w.headers.set("Cache-Control", "no-store")
      return Effect.map(route(r, w), () => w.toResponse())
    })

  return { ui: u, patterns: routes.map((x) => x.pattern), handle }
}
