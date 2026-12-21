// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The route table as data (internal/gateway/routes.go, ui_routes.go, noauth.go, requestlog.go): every
 * path the gateway serves, in the order it registers them, with what usage counts a request as, what
 * the browser may call through /app/api, the methods a route takes, its permission and its audit
 * area. The server (server.ts) gives each row its handler by {@link RouteSpec.handler}; this module
 * holds what is looked up in the table by path, which needs no handler.
 */
import type { AuthRequest } from "../auth/web.ts"
import { LOCAL_ONCE_PATH } from "../auth/local.ts"
import { loopbackHost, proxied, sameOriginRequest } from "../auth/loopback.ts"
import { TARGETS } from "./runs/runs.ts"
import type { ChangeDescriber } from "./audit.ts"
import {
  computerNameChange,
  defaultModelsChange,
  discoveryChange,
  hfTokenChange,
  importsChange,
  modelsChange,
  voicesChange
} from "./audit.ts"

/** The handlers the table names; server.ts maps each to its route. */
export type HandlerKey =
  | "health"
  | "openAPI"
  | "uiAccess"
  | "ready"
  | "instance"
  | "host"
  | "computerName"
  | "defaultModel"
  | "placementState"
  | "modelContext"
  | "listModels"
  | "retrieveModel"
  | "responses"
  | "chat"
  | "embeddings"
  | "decisions"
  | "systemone"
  | "transcription"
  | "speech"
  | "imageGeneration"
  | "imageEdit"
  | "videoCreate"
  | "videoStatus"
  | "videoContent"
  | "videoCancel"
  | "runsList"
  | "runsRoute"
  | "modelMetadata"
  | "modelRoute"
  | "accessManagement"
  | "apiKeys"
  | "hfToken"
  | "backends"
  | "modelBackend"
  | "modelManagement"
  | "defaultChatModels"
  | "modelDiscovery"
  | "modelImports"
  | "authProfiles"
  | "localSessions"
  | "usage"
  | "update"
  | "voices"
  | "ui"
  | "unmatched"

/** One path the gateway serves (Go's route). */
export interface RouteSpec {
  readonly pattern: string
  readonly handler: HandlerKey
  /** What a request here is counted as in the hourly totals; absent when it isn't counted. */
  readonly usage?: string
  /** What the browser may call this exact path with through /app/api. */
  readonly ui?: ReadonlyArray<string>
  /** The same for the paths under a pattern ending in a wildcard or "/", given what follows its fixed part. */
  readonly uiSub?: (rest: string, method: string) => boolean
  /** The only methods the route takes: any other is 405 with them as Allow, once the caller may use the route. */
  readonly methods?: ReadonlyArray<string>
  /** Checks the caller first, for permission ("" is any authenticated caller). */
  readonly guarded?: boolean
  readonly permission?: string
  /** The area a change through this route is audited under; describe says what changed. */
  readonly audit?: string
  readonly describe?: ChangeDescriber
}

/** What the browser may call under /_localbase/voices/. */
export const uiVoice = (rest: string, method: string): boolean => {
  if (rest === "") return false
  if (rest.endsWith("/audio") && rest.split("/").length - 1 === 1) return method === "GET"
  if (!rest.includes("/")) return method === "GET" || method === "PATCH" || method === "DELETE"
  return false
}

/** What the browser may call under /_localbase/models/. */
export const uiModel = (rest: string, method: string): boolean => {
  if (rest.endsWith("/unload")) {
    const id = rest.slice(0, -"/unload".length)
    if (id !== "" && !id.includes("/")) return method === "POST"
  }
  if (rest.endsWith("/admission")) {
    const id = rest.slice(0, -"/admission".length)
    if (id !== "" && !id.includes("/")) return method === "GET"
  }
  return false
}

/** What the browser may call under /_localbase/runs/. */
export const uiRun = (rest: string, method: string): boolean => {
  if (rest === "") return false
  if (rest.startsWith("v1/")) {
    const known = Object.hasOwn(TARGETS, "/v1/" + rest.slice(3))
    return known && method === "POST"
  }
  const slash = rest.indexOf("/")
  const id = slash < 0 ? rest : rest.slice(0, slash)
  const action = slash < 0 ? "" : rest.slice(slash + 1)
  if (id === "") return false
  switch (action) {
    case "":
      return method === "GET" || method === "DELETE"
    case "events":
      return method === "GET"
    case "cancel":
      return method === "POST"
    case "result":
      return method === "GET"
  }
  return false
}

/** What the browser may call under /v1/videos/. */
export const uiVideoJob = (rest: string, method: string): boolean => {
  if (rest === "") return false
  if (rest.endsWith("/content")) return method === "GET"
  if (rest.endsWith("/cancel")) return method === "POST"
  if (!rest.includes("/")) return method === "GET" || method === "DELETE"
  return false
}

const GET_HEAD = ["GET", "HEAD"]
const POST = ["POST"]
const GET = ["GET"]

/** The routes before the UI's (routeTable's first list). */
export const API_ROUTES: ReadonlyArray<RouteSpec> = [
  { pattern: "/health", methods: GET_HEAD, handler: "health" },
  { pattern: "/openapi.json", methods: GET_HEAD, handler: "openAPI" },
  { pattern: "/app/login", handler: "uiAccess" },
  { pattern: LOCAL_ONCE_PATH, handler: "uiAccess" },
  { pattern: "/oidc/callback", handler: "uiAccess" },
  { pattern: "/github/callback", handler: "uiAccess" },
  { pattern: "/app/login/magic", handler: "uiAccess" },
  { pattern: "/magic-link/callback", handler: "uiAccess" },
  { pattern: "/app/logout", handler: "uiAccess" },
  { pattern: "/app/session", handler: "uiAccess" },
  { pattern: "/app/api", handler: "uiAccess" },
  { pattern: "/app/api/", handler: "uiAccess" },
  { pattern: "/health/ready", methods: GET_HEAD, handler: "ready" },
  { pattern: "/_localbase/instance", handler: "instance" },
  { pattern: "/_localbase/host", methods: GET, guarded: true, permission: "models:read", handler: "host", ui: GET },
  {
    pattern: "/_localbase/computer-name",
    audit: "computer-name",
    describe: computerNameChange,
    handler: "computerName",
    ui: ["PUT"]
  },
  // For the local CLI: an empty 404 without its instance token, by design.
  { pattern: "/_localbase/default-model", handler: "defaultModel" },
  { pattern: "/_localbase/placement-state", handler: "placementState" },
  // For the local CLI's connect: an empty 404 without its instance token.
  { pattern: "/_localbase/model-context", handler: "modelContext" },
  { pattern: "/v1/models", methods: GET, guarded: true, permission: "models:read", handler: "listModels" },
  { pattern: "/v1/models/{model...}", guarded: true, permission: "models:read", handler: "retrieveModel" },
  {
    pattern: "/v1/responses",
    methods: POST,
    guarded: true,
    permission: "inference:chat",
    handler: "responses",
    usage: "chat"
  },
  {
    pattern: "/v1/chat/completions",
    methods: POST,
    guarded: true,
    permission: "inference:chat",
    handler: "chat",
    usage: "chat",
    ui: POST
  },
  {
    pattern: "/v1/embeddings",
    methods: POST,
    guarded: true,
    permission: "inference:embeddings",
    handler: "embeddings",
    usage: "embeddings",
    ui: POST
  },
  {
    pattern: "/v1/decisions",
    methods: POST,
    guarded: true,
    permission: "inference:decision",
    handler: "decisions",
    usage: "decision"
  },
  {
    pattern: "/v1/systemone",
    methods: POST,
    guarded: true,
    permission: "inference:decision",
    handler: "systemone",
    usage: "decision",
    ui: POST
  },
  {
    pattern: "/v1/audio/transcriptions",
    methods: POST,
    guarded: true,
    permission: "inference:transcription",
    handler: "transcription",
    usage: "transcription",
    ui: POST
  },
  {
    pattern: "/v1/audio/translations",
    methods: POST,
    guarded: true,
    permission: "inference:transcription",
    handler: "transcription",
    usage: "translation"
  },
  {
    pattern: "/v1/audio/speech",
    methods: POST,
    guarded: true,
    permission: "inference:speech",
    handler: "speech",
    usage: "speech",
    ui: POST
  },
  {
    pattern: "/v1/images/generations",
    methods: POST,
    guarded: true,
    permission: "inference:image",
    handler: "imageGeneration",
    usage: "image",
    ui: POST
  },
  {
    pattern: "/v1/images/edits",
    methods: POST,
    guarded: true,
    permission: "inference:image",
    handler: "imageEdit",
    usage: "image-edit",
    ui: POST
  },
  {
    pattern: "/v1/videos",
    methods: POST,
    guarded: true,
    permission: "inference:video",
    handler: "videoCreate",
    usage: "video",
    ui: POST
  },
  { pattern: "/v1/videos/{job_id}", handler: "videoStatus", uiSub: uiVideoJob },
  { pattern: "/v1/videos/{job_id}/content", handler: "videoContent" },
  { pattern: "/v1/videos/{job_id}/cancel", handler: "videoCancel" },
  { pattern: "/_localbase/runs", methods: GET, guarded: true, permission: "", handler: "runsList", ui: GET },
  { pattern: "/_localbase/runs/{rest...}", guarded: true, permission: "", handler: "runsRoute", uiSub: uiRun },
  { pattern: "/_localbase/models", guarded: true, permission: "models:read", handler: "modelMetadata", ui: GET },
  { pattern: "/_localbase/models/{model_id...}", handler: "modelRoute", uiSub: uiModel },
  { pattern: "/_localbase/access-management", audit: "access", handler: "accessManagement", ui: ["GET", "POST"] },
  { pattern: "/_localbase/api-keys", audit: "api-key", handler: "apiKeys", ui: ["GET", "POST"] },
  {
    pattern: "/_localbase/hf-token",
    audit: "hf-token",
    describe: hfTokenChange,
    handler: "hfToken",
    ui: ["GET", "POST"]
  },
  { pattern: "/_localbase/backends", methods: GET, handler: "backends", ui: GET },
  {
    pattern: "/_localbase/model-backend",
    methods: ["GET", "POST"],
    audit: "model-backend",
    handler: "modelBackend",
    ui: ["GET", "POST"]
  },
  {
    pattern: "/_localbase/model-management",
    audit: "models",
    describe: modelsChange,
    handler: "modelManagement",
    ui: ["GET", "POST"]
  },
  {
    pattern: "/_localbase/default-chat-models",
    audit: "default-models",
    describe: defaultModelsChange,
    handler: "defaultChatModels"
  },
  {
    pattern: "/_localbase/model-discovery",
    audit: "discovery",
    describe: discoveryChange,
    handler: "modelDiscovery",
    ui: POST
  },
  {
    pattern: "/_localbase/model-imports",
    methods: ["GET", "POST"],
    audit: "imports",
    describe: importsChange,
    handler: "modelImports",
    ui: ["GET", "POST"]
  },
  { pattern: "/_localbase/auth-profiles", methods: GET, handler: "authProfiles", ui: GET },
  { pattern: "/_localbase/local-sessions", handler: "localSessions", ui: ["GET", "POST"] },
  { pattern: "/_localbase/usage", handler: "usage", ui: ["GET", "POST"] },
  { pattern: "/_localbase/update", handler: "update", ui: ["GET", "POST"] },
  { pattern: "/_localbase/voices", audit: "voices", describe: voicesChange, handler: "voices", ui: ["GET", "POST"] },
  { pattern: "/_localbase/voices/", audit: "voices", describe: voicesChange, handler: "voices", uiSub: uiVoice }
]

/** The UI's routes, when the gateway has a UI. */
export const UI_ROUTES: ReadonlyArray<RouteSpec> = [
  { pattern: "/app", handler: "ui" },
  { pattern: "/app/", handler: "ui" },
  { pattern: "/{$}", handler: "ui" }
]

/** The last route: whatever no other matches. */
export const UNMATCHED_ROUTE: RouteSpec = { pattern: "/", handler: "unmatched" }

/** Every route of a gateway, with or without a UI, in the order they are registered. */
export const routeSpecs = (ui: boolean): ReadonlyArray<RouteSpec> => [
  ...API_ROUTES,
  ...(ui ? UI_ROUTES : []),
  UNMATCHED_ROUTE
]

interface RouteIndex {
  readonly usage: ReadonlyMap<string, string>
  readonly uiExact: ReadonlyMap<string, ReadonlyArray<string>>
  readonly uiPrefixed: ReadonlyArray<{
    readonly prefix: string
    readonly allow: (rest: string, method: string) => boolean
  }>
}

/** What is looked up in the table by path, built once from it (tableIndex). */
const INDEX: RouteIndex = (() => {
  const usage = new Map<string, string>()
  const uiExact = new Map<string, ReadonlyArray<string>>()
  const uiPrefixed: Array<{ readonly prefix: string; readonly allow: (rest: string, method: string) => boolean }> = []
  for (const rt of routeSpecs(true)) {
    if (rt.usage !== undefined) usage.set(rt.pattern, rt.usage)
    if (rt.ui !== undefined && rt.ui.length > 0) uiExact.set(rt.pattern, rt.ui)
    if (rt.uiSub !== undefined) {
      const brace = rt.pattern.indexOf("{")
      uiPrefixed.push({ prefix: brace < 0 ? rt.pattern : rt.pattern.slice(0, brace), allow: rt.uiSub })
    }
  }
  return { usage, uiExact, uiPrefixed }
})()

/** What is counted, by the route that served it. */
export const usageRoutes = (): ReadonlyMap<string, string> => INDEX.usage

/**
 * What the browser may call through /app/api: the table's ui methods for an exact path, or its uiSub
 * rule for a path under a pattern.
 */
export const allowedUIRoute = (method: string, p: string): boolean => {
  const methods = INDEX.uiExact.get(p)
  if (methods !== undefined) return methods.includes(method)
  for (const sub of INDEX.uiPrefixed) {
    if (p.startsWith(sub.prefix)) return sub.allow(p.slice(sub.prefix.length), method)
  }
  return false
}

/**
 * What a request under /_localbase/models/ needs. Changing a model's placement or unloading it needs
 * models:manage and not models:read as well; everything else here reads.
 */
export const modelRoutePermission = (method: string, escapedPath: string): string => {
  if (
    (escapedPath.endsWith("/unload") && method === "POST") ||
    (escapedPath.endsWith("/placement") && (method === "PUT" || method === "DELETE"))
  ) {
    return "models:manage"
  }
  return "models:read"
}

/** What every visible page polls every few seconds, so it is not traced at all. */
export const UI_POLL_PATH = "/app/strip"

/** Successful probes and page polls are not request-logged. */
export const quietRoute = (label: string, path: string): boolean =>
  label === "/health" || label === "/health/ready" || path === UI_POLL_PATH

const FAMILY_PREFIXES = ["/v1/models/", "/v1/videos/", "/v1/", "/_localbase/", "/app/api/"]

/** A route's label without raw path segments: its pattern, or the family of an unmatched path. */
export const routeLabel = (
  pattern: string,
  path: string
): { readonly label: string; readonly family: string; readonly segments: number } => {
  if (pattern !== "" && pattern !== "/") {
    let p = pattern.replaceAll("...}", "}").trim()
    if (p.endsWith("{$}")) p = p.slice(0, -"{$}".length)
    return { label: p, family: "", segments: 0 }
  }
  const segments = Math.min(16, path.split("/").filter((s) => s !== "").length)
  for (const prefix of FAMILY_PREFIXES) {
    if (path.startsWith(prefix)) return { label: "unmatched-route", family: prefix + "*", segments }
  }
  return { label: "unmatched-route", family: "other", segments }
}

/** The routes that act with no credentials under --no-auth. */
export const noAuthAPIPath = (p: string): boolean =>
  p.startsWith("/v1/") || p.startsWith("/_localbase/") || p.startsWith("/app/api/") || p === "/app/session"

/**
 * Why a --no-auth gateway refuses this request ("" when it doesn't). A request with no Host at all is
 * not from a browser, nor from a rebinding page.
 */
export const noAuthRefusal = (r: AuthRequest, path: string): string => {
  if (r.host !== "" && !loopbackHost(r.host)) {
    return "This gateway runs with --no-auth, so it only answers requests addressed to this computer (127.0.0.1 or localhost)."
  }
  if (proxied(r)) {
    return "This gateway runs with --no-auth, which is for local development only and must never be put behind a proxy or tunnel."
  }
  if (noAuthAPIPath(path) && !sameOriginRequest(r)) {
    return "This gateway runs with --no-auth, so its API only answers its own pages and clients that are not browsers."
  }
  return ""
}
