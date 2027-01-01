// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Every path the gateway serves: its methods, who may use it, its handler (bound in handlers.ts), and
 * what follows from the path alone (usage label, what the browser may call through /app/api, audit).
 */
import { LOCAL_ONCE_PATH } from "../auth/local.ts"
import {
  type ChangeDescriber,
  computerNameChange,
  contextSizeChange,
  defaultModelsChange,
  discoveryChange,
  hfTokenChange,
  importsChange,
  modelsChange,
  toolsChange,
  voicesChange,
  webSearchChange
} from "./audit.ts"
import { TARGETS } from "./runs/runs.ts"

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
  | "contextSize"
  | "defaultChatModels"
  | "modelDiscovery"
  | "modelImports"
  | "authProfiles"
  | "localSessions"
  | "usage"
  | "update"
  | "voices"
  | "tools"
  | "toolsReady"
  | "toolServer"
  | "toolRefresh"
  | "toolChoice"
  | "toolCall"
  | "webSearch"
  | "webSearchQuery"
  | "webSearchPage"
  | "research"
  | "researchOne"
  | "researchStart"
  | "researchFinish"
  | "researchStop"
  | "researchDelivered"
  | "ui"
  | "unmatched"
  | "metrics"

/** A permission of auth.ts, or "signed-in" for any authenticated caller. */
export type Permission = string

export type Access =
  /** Anyone: probes, and pages that do their own sign-in. */
  | "public"
  /** The local CLI's instance token, else an empty 404. */
  | "instance-token"
  /** The gateway checks before the handler runs. */
  | { readonly require: Permission | ((method: string, escapedPath: string) => Permission) }
  /** The handler checks, because the rule depends on the caller, the path or the action: the least each method needs. */
  | { readonly checks: Readonly<Record<string, Permission>> }

export interface RouteSpec {
  readonly pattern: string
  readonly handler: HandlerKey
  readonly access: Access
  /** Any other method is 405, after a `require` check. Absent: the handler answers it. */
  readonly methods?: ReadonlyArray<string>
  /** What a request here is counted as in the hourly totals; absent when it isn't counted. */
  readonly usage?: string
  /** What the browser may call this exact path with through /app/api. */
  readonly ui?: ReadonlyArray<string>
  /** The same for the paths under a pattern ending in a wildcard or "/", given what follows its fixed part. */
  readonly uiSub?: (rest: string, method: string) => boolean
  /** The area a change through this route is audited under; describe says what changed. */
  readonly audit?: string
  readonly describe?: ChangeDescriber
  /** The operation behind the route logs its changes; only refusals are logged here. */
  readonly byOperation?: true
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

/** What the browser may call under /_localbase/tools/: what Chat needs, and no more. */
export const uiTool = (rest: string, method: string): boolean => {
  const [id, part, ...more] = rest.split("/")
  if (id === "" || more.length > 0) return false
  return (part === "tool" && method === "PATCH") || (part === "call" && method === "POST")
}

/** What the browser may call under /_localbase/research/. */
export const uiResearch = (rest: string, method: string): boolean => {
  const [id, action, ...more] = rest.split("/")
  if (id === "" || more.length > 0) return false
  if (action === undefined) return method === "GET" || method === "DELETE"
  return ["start", "finish", "stop", "delivered"].includes(action) && method === "POST"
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

/** Changing a model's placement or unloading it needs models:manage; everything else there reads. */
export const modelRoutePermission = (method: string, escapedPath: string): Permission => {
  const changes =
    (escapedPath.endsWith("/unload") && method === "POST") ||
    (escapedPath.endsWith("/placement") && (method === "PUT" || method === "DELETE"))
  return changes ? "models:manage" : "models:read"
}

const GET_HEAD = ["GET", "HEAD"]
const GET = ["GET"]
const POST = ["POST"]
const GET_POST = ["GET", "POST"]

const read = "models:read"
const manage = "models:manage"
const video = "inference:video"
const web = "web:search"
const tools = "tools:manage"

/** An inference endpoint: POST only, one permission, counted. */
const inference = (
  pattern: string,
  handler: HandlerKey,
  permission: Permission,
  usage: string,
  browser = true
): RouteSpec => ({
  pattern,
  methods: POST,
  access: { require: permission },
  handler,
  usage,
  ...(browser ? { ui: POST } : {})
})

const page = (pattern: string, handler: HandlerKey = "uiAccess"): RouteSpec => ({ pattern, access: "public", handler })

export const API_ROUTES: ReadonlyArray<RouteSpec> = [
  { pattern: "/health", methods: GET_HEAD, access: "public", handler: "health" },
  { pattern: "/openapi.json", methods: GET_HEAD, access: "public", handler: "openAPI" },
  page("/app/login"),
  page(LOCAL_ONCE_PATH),
  page("/oidc/callback"),
  page("/app/login/magic"),
  page("/magic-link/callback"),
  page("/app/logout"),
  page("/app/session"),
  page("/app/api"),
  page("/app/api/"),
  { pattern: "/health/ready", methods: GET_HEAD, access: "public", handler: "ready" },
  { pattern: "/_localbase/instance", access: "instance-token", handler: "instance" },
  {
    pattern: "/_localbase/host",
    methods: GET,
    access: { require: read },
    handler: "host",
    ui: GET
  },
  {
    pattern: "/_localbase/computer-name",
    access: { checks: { PUT: manage } },
    handler: "computerName",
    ui: ["PUT"],
    audit: "computer-name",
    describe: computerNameChange
  },
  { pattern: "/_localbase/default-model", access: "instance-token", handler: "defaultModel" },
  { pattern: "/_localbase/placement-state", access: "instance-token", handler: "placementState" },
  { pattern: "/_localbase/model-context", access: "instance-token", handler: "modelContext" },
  { pattern: "/v1/models", methods: GET, access: { require: read }, handler: "listModels" },
  { pattern: "/v1/models/{model...}", access: { require: read }, handler: "retrieveModel" },
  inference("/v1/responses", "responses", "inference:chat", "chat", false),
  inference("/v1/chat/completions", "chat", "inference:chat", "chat"),
  inference("/v1/embeddings", "embeddings", "inference:embeddings", "embeddings"),
  inference("/v1/decisions", "decisions", "inference:decision", "decision", false),
  inference("/v1/systemone", "systemone", "inference:decision", "decision"),
  inference("/v1/audio/transcriptions", "transcription", "inference:transcription", "transcription"),
  inference("/v1/audio/translations", "transcription", "inference:transcription", "translation", false),
  inference("/v1/audio/speech", "speech", "inference:speech", "speech"),
  inference("/v1/images/generations", "imageGeneration", "inference:image", "image"),
  inference("/v1/images/edits", "imageEdit", "inference:image", "image-edit"),
  inference("/v1/videos", "videoCreate", video, "video"),
  // An id of another shape is an unmatched route, so the handler checks after it looks.
  {
    pattern: "/v1/videos/{job_id}",
    access: { checks: { GET: video, DELETE: video } },
    handler: "videoStatus",
    uiSub: uiVideoJob
  },
  { pattern: "/v1/videos/{job_id}/content", access: { checks: { GET: video } }, handler: "videoContent" },
  { pattern: "/v1/videos/{job_id}/cancel", access: { checks: { POST: video } }, handler: "videoCancel" },
  { pattern: "/_localbase/runs", methods: GET, access: { require: "signed-in" }, handler: "runsList", ui: GET },
  { pattern: "/_localbase/runs/{rest...}", access: { require: "signed-in" }, handler: "runsRoute", uiSub: uiRun },
  { pattern: "/_localbase/models", access: { require: read }, handler: "modelMetadata", ui: GET },
  {
    pattern: "/_localbase/models/{model_id...}",
    access: { require: modelRoutePermission },
    handler: "modelRoute",
    uiSub: uiModel
  },
  {
    pattern: "/_localbase/access-management",
    access: { checks: { GET: "access:read", POST: "access:read" } },
    handler: "accessManagement",
    ui: GET_POST,
    audit: "access"
  },
  {
    pattern: "/_localbase/api-keys",
    access: { checks: { GET: "keys:read", POST: "keys:manage" } },
    handler: "apiKeys",
    ui: GET_POST,
    audit: "api-key"
  },
  {
    pattern: "/_localbase/hf-token",
    access: { checks: { GET: manage, POST: manage } },
    handler: "hfToken",
    ui: GET_POST,
    audit: "hf-token",
    describe: hfTokenChange
  },
  { pattern: "/_localbase/backends", methods: GET, access: { checks: { GET: read } }, handler: "backends", ui: GET },
  {
    pattern: "/_localbase/model-backend",
    methods: GET_POST,
    access: { checks: { GET: read, POST: manage } },
    handler: "modelBackend",
    ui: GET_POST,
    audit: "model-backend",
    byOperation: true
  },
  {
    pattern: "/_localbase/model-management",
    access: { checks: { GET: read, POST: manage } },
    handler: "modelManagement",
    ui: GET_POST,
    audit: "models",
    byOperation: true,
    describe: modelsChange
  },
  {
    pattern: "/_localbase/context-size",
    access: { checks: { PUT: manage } },
    handler: "contextSize",
    audit: "context-size",
    byOperation: true,
    describe: contextSizeChange
  },
  {
    pattern: "/_localbase/default-chat-models",
    access: { checks: { GET: read, POST: manage } },
    handler: "defaultChatModels",
    audit: "default-models",
    byOperation: true,
    describe: defaultModelsChange
  },
  {
    pattern: "/_localbase/model-discovery",
    access: { checks: { POST: manage } },
    handler: "modelDiscovery",
    ui: POST,
    audit: "discovery",
    byOperation: true,
    describe: discoveryChange
  },
  {
    pattern: "/_localbase/model-imports",
    methods: GET_POST,
    access: { checks: { GET: manage, POST: manage } },
    handler: "modelImports",
    ui: GET_POST,
    audit: "imports",
    byOperation: true,
    describe: importsChange
  },
  {
    pattern: "/_localbase/auth-profiles",
    methods: GET,
    access: { checks: { GET: manage } },
    handler: "authProfiles",
    ui: GET
  },
  {
    pattern: "/_localbase/local-sessions",
    access: { checks: { GET: "sessions:read", POST: "sessions:revoke" } },
    handler: "localSessions",
    ui: GET_POST
  },
  {
    pattern: "/_localbase/usage",
    access: { checks: { GET: "signed-in", POST: "system:manage" } },
    handler: "usage",
    ui: GET_POST
  },
  {
    pattern: "/_localbase/update",
    access: { checks: { GET: read, POST: "system:manage" } },
    handler: "update",
    ui: GET_POST
  },
  {
    pattern: "/_localbase/voices",
    access: { checks: { GET: read, POST: manage } },
    handler: "voices",
    ui: GET_POST,
    audit: "voices",
    describe: voicesChange
  },
  {
    pattern: "/_localbase/voices/",
    access: { checks: { GET: read, PATCH: manage, DELETE: manage } },
    handler: "voices",
    uiSub: uiVoice,
    audit: "voices",
    describe: voicesChange
  },
  {
    pattern: "/_localbase/tools",
    methods: GET_POST,
    access: { require: tools },
    handler: "tools",
    ui: GET,
    audit: "tools",
    describe: toolsChange
  },
  { pattern: "/_localbase/tools/ready", methods: POST, access: { require: tools }, handler: "toolsReady", ui: POST },
  {
    pattern: "/_localbase/tools/{id}",
    methods: ["PATCH", "DELETE"],
    access: { require: tools },
    handler: "toolServer",
    uiSub: uiTool,
    audit: "tools",
    describe: toolsChange
  },
  { pattern: "/_localbase/tools/{id}/refresh", methods: POST, access: { require: tools }, handler: "toolRefresh" },
  {
    pattern: "/_localbase/tools/{id}/tool",
    methods: ["PATCH"],
    access: { require: tools },
    handler: "toolChoice",
    audit: "tools",
    describe: toolsChange
  },
  { pattern: "/_localbase/tools/{id}/call", methods: POST, access: { require: tools }, handler: "toolCall" },
  {
    pattern: "/_localbase/web-search",
    methods: GET_POST,
    access: { require: "system:manage" },
    handler: "webSearch",
    audit: "web-search",
    describe: webSearchChange
  },
  {
    pattern: "/_localbase/web-search/query",
    methods: POST,
    access: { require: web },
    handler: "webSearchQuery",
    ui: POST
  },
  {
    pattern: "/_localbase/web-search/page",
    methods: POST,
    access: { require: web },
    handler: "webSearchPage",
    ui: POST
  },
  { pattern: "/_localbase/research", methods: GET_POST, access: { require: web }, handler: "research", ui: GET_POST },
  {
    pattern: "/_localbase/research/{id}",
    methods: ["GET", "DELETE"],
    access: { require: web },
    handler: "researchOne",
    uiSub: uiResearch
  },
  { pattern: "/_localbase/research/{id}/start", methods: POST, access: { require: web }, handler: "researchStart" },
  { pattern: "/_localbase/research/{id}/finish", methods: POST, access: { require: web }, handler: "researchFinish" },
  { pattern: "/_localbase/research/{id}/stop", methods: POST, access: { require: web }, handler: "researchStop" },
  {
    pattern: "/_localbase/research/{id}/delivered",
    methods: POST,
    access: { require: web },
    handler: "researchDelivered"
  },
  { pattern: "/metrics", methods: GET_HEAD, access: { require: "system:read" }, handler: "metrics" }
]

/** The UI's routes, when the gateway has a UI. */
export const UI_ROUTES: ReadonlyArray<RouteSpec> = [page("/app", "ui"), page("/app/", "ui"), page("/{$}", "ui")]

/** The last route: whatever no other matches. Its handler answers 401 without a credential, else 404. */
export const UNMATCHED_ROUTE: RouteSpec = {
  pattern: "/",
  access: { checks: { GET: "signed-in" } },
  handler: "unmatched"
}

/** Every route of a gateway, with or without a UI, in the order they are registered. */
export const routeSpecs = (ui: boolean): ReadonlyArray<RouteSpec> => [
  ...API_ROUTES,
  ...(ui ? UI_ROUTES : []),
  UNMATCHED_ROUTE
]

/** What is looked up by path, built once from the table. */
const INDEX = (() => {
  const usage = new Map<string, string>()
  const uiExact = new Map<string, ReadonlyArray<string>>()
  const uiPrefixed: Array<{ readonly prefix: string; readonly allow: (rest: string, method: string) => boolean }> = []
  for (const rt of routeSpecs(true)) {
    if (rt.usage !== undefined) usage.set(rt.pattern, rt.usage)
    if (rt.ui !== undefined) uiExact.set(rt.pattern, rt.ui)
    if (rt.uiSub !== undefined) {
      const brace = rt.pattern.indexOf("{")
      uiPrefixed.push({ prefix: brace < 0 ? rt.pattern : rt.pattern.slice(0, brace), allow: rt.uiSub })
    }
  }
  return { usage, uiExact, uiPrefixed }
})()

/** What is counted, by the route that served it. */
export const usageRoutes = (): ReadonlyMap<string, string> => INDEX.usage

/** The permission of a /v1 route that a run may wrap. */
export const inferencePermission = (target: string): Permission => {
  const access = API_ROUTES.find((rt) => rt.pattern === target)?.access
  if (typeof access === "object" && "require" in access && typeof access.require === "string") return access.require
  throw new Error(`${target} has no single permission`)
}

/** What the browser may call through /app/api: an exact path's `ui` methods, or a pattern's `uiSub`. */
export const allowedUIRoute = (method: string, path: string): boolean => {
  const methods = INDEX.uiExact.get(path)
  if (methods !== undefined) return methods.includes(method)
  const sub = INDEX.uiPrefixed.find((s) => path.startsWith(s.prefix))
  return sub !== undefined && sub.allow(path.slice(sub.prefix.length), method)
}
