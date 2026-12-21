// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** route_matrix_test.go's helpers: a concrete path for each pattern of the table, and more for routes that dispatch on the rest. */
import { LOCAL_ONCE_PATH } from "../../../src/auth/local.ts"
import { routeSpecs } from "../../../src/gateway/table.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type BrowserAccess, registration } from "../../../src/auth/access.ts"
import { CHAT_MODEL, type Gateway, newGateway, raw, type RawResponse, STT_MODEL } from "../gatewaytest.ts"

const PARAM = /\{([a-z_]+)(\.\.\.)?\}/g

/** patternPath: a concrete path for a pattern, without its method. */
export const patternPath = (pattern: string): string => {
  const sp = pattern.indexOf(" ")
  let p = sp >= 0 ? pattern.slice(sp + 1) : pattern
  p = p.replaceAll("{$}", "")
  return p.replace(PARAM, (_m, name: string) => {
    switch (name) {
      case "model":
      case "model_id":
        return CHAT_MODEL
      case "job_id":
        return "00000000-0000-0000-0000-000000000000"
      case "tool":
        return "image"
      case "rest":
        return "run_x"
      case "name":
        return "app.css"
      default:
        return "x"
    }
  })
}

export const MATRIX_EXTRA_PATHS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "/_localbase/models/{model_id...}": [
    CHAT_MODEL + "/placement",
    CHAT_MODEL + "/unload",
    "no-such-model",
    "no-such-model/placement",
    "no-such-model/unload"
  ],
  "/_localbase/runs/{rest...}": [
    "v1/chat/completions",
    "v1/audio/transcriptions",
    "v1/audio/translations",
    "run_x",
    "run_x/events",
    "run_x/cancel",
    "run_x/result"
  ],
  "/v1/models/{model...}": ["no-such-model"],
  "/_localbase/voices/": ["voice-000000000000", "voice-000000000000/audio", "not-a-voice"],
  "/app/api/": [
    "_localbase/api-keys",
    "_localbase/access-management",
    "_localbase/hf-token",
    "_localbase/model-imports",
    "_localbase/model-context",
    "_localbase/runs",
    "_localbase/runs/run_x/events",
    "_localbase/models/" + CHAT_MODEL + "/unload",
    "v1/chat/completions",
    "v1/audio/transcriptions",
    "v1/audio/translations",
    "v1/videos"
  ]
}

/** The table's patterns as Go's gatewayPatterns reads them: each literal `pattern: "..."` in routes.go (so not auth.LocalOncePath). */
export const gatewayPatterns = (): Array<string> =>
  routeSpecs(true)
    .map((r) => r.pattern)
    .filter((p) => p !== LOCAL_ONCE_PATH)

/** matrixPaths: each path to try, with the pattern it is for. */
export const matrixPaths = (patterns: ReadonlyArray<string>): Map<string, string> => {
  const paths = new Map<string, string>()
  for (const p of patterns) {
    const path = patternPath(p)
    paths.set(path !== "" ? path : "/", p)
    for (const extra of MATRIX_EXTRA_PATHS[p] ?? []) {
      const base = patternPath(p.split("{")[0] ?? "").replace(/\/$/, "")
      paths.set(base + "/" + extra, p)
    }
  }
  return paths
}

/** envelopeKind: the error envelope's type and code, in either shape, or none. */
export const envelopeKind = (body: string): readonly [string, string] => {
  let v: unknown
  try {
    v = JSON.parse(body)
  } catch {
    return ["", ""]
  }
  if (typeof v !== "object" || v === null || !("error" in v)) return ["", ""]
  const e = (v as { error: unknown }).error
  if (typeof e !== "object" || e === null) return ["", ""]
  const s = (x: unknown) => (x === undefined || x === null ? "" : String(x))
  const o = e as Record<string, unknown>
  return [s(o["type"]), s(o["code"])]
}

export const dash = (s: string | undefined): string => (s === undefined || s === "" ? "-" : s)

/** What a route class is for (route_matrix_test's publicRoutes, signInRoutes and tokenRoutes). */
export const PUBLIC_ROUTES: ReadonlyArray<string> = [
  "/health",
  "/health/ready",
  "/{$}",
  "GET /{$}",
  "/app",
  "GET /app",
  "/app/",
  "GET /app/assets/{name...}",
  "/openapi.json"
]
export const SIGN_IN_ROUTES: ReadonlyArray<string> = [
  "/app/login",
  "/oidc/callback",
  "/github/callback",
  "/app/login/magic",
  "/magic-link/callback",
  "/app/logout",
  "/app/session",
  "/app/api",
  "/app/api/"
]
export const TOKEN_ROUTES: ReadonlyArray<string> = [
  "/_localbase/instance",
  "/_localbase/default-model",
  "/_localbase/placement-state",
  "/_localbase/model-context"
]

/** uiPatterns: the patterns the web UI registers, read from its source as Go reads web.go. */
export const uiPatterns = (): Array<string> => {
  const src = readFileSync(join(import.meta.dir, "../../../src/web/ui.ts"), "utf8")
  return [...src.matchAll(/(?<![.\w])add\("([^"]+)"/g)].map((m) => m[1] ?? "")
}

export const isSignInPath = (path: string): boolean => path.startsWith("/app/api") || SIGN_IN_ROUTES.includes(path)

export const isPublicPath = (path: string): boolean =>
  path === "/health" ||
  path === "/health/ready" ||
  path === "/" ||
  path === "/app" ||
  path === "/app/" ||
  path === "/openapi.json" ||
  path.startsWith("/app/assets/")

/** pageHasMethod: whether a UI pattern for path takes method (GET also serves HEAD). */
export const pageHasMethod = (patterns: ReadonlyArray<string>, path: string, method: string): boolean =>
  patterns.some((p) => {
    const sp = p.indexOf(" ")
    if (sp < 0) return false
    const m = p.slice(0, sp)
    return patternPath(p) === path && (m === method || (m === "GET" && method === "HEAD"))
  })

/** matrixBody: a well-formed form that every handler that reads a body would read. */
export const matrixBody = (): readonly [string, string] => {
  const boundary = "matrixboundary0123456789"
  const body =
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: application/octet-stream\r\n\r\nRIFF0000WAVEfmt \r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${STT_MODEL}\r\n--${boundary}--\r\n`
  return [body, `multipart/form-data; boundary=${boundary}`]
}

export const MATRIX_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT"]

export interface Matrix {
  readonly g: Gateway
  readonly noScopes: string
  bodyRead: number
  send(method: string, target: string, host?: string, headers?: Record<string, string>): Promise<RawResponse>
  raw(method: string, target: string, host: string, headers: Record<string, string>, body: string): Promise<RawResponse>
}

/** newMatrixGateway: a whole gateway, a key with no permissions, and raw requests. */
export const newMatrix = async (access?: BrowserAccess): Promise<Matrix> => {
  const m: { bodyRead: number } = { bodyRead: 0 }
  const g = await newGateway({
    whole: true,
    ...(access === undefined ? {} : { access }),
    onBodyRead: (n) => (m.bodyRead += n)
  })
  const noScopes = await g.key()
  const rawAt = (method: string, target: string, host: string, headers: Record<string, string>, body: string) =>
    raw(g.listening.port, method, target, headers, body, host === "" ? `127.0.0.1:${g.listening.port}` : host)
  return Object.assign(m, {
    g,
    noScopes,
    raw: rawAt,
    send: (method: string, target: string, host = "", headers: Record<string, string> = {}) => {
      let body = ""
      const h: Record<string, string> = {}
      if (method !== "CONNECT" && method !== "TRACE" && method !== "HEAD") {
        const [b, ct] = matrixBody()
        body = b
        h["Content-Type"] = ct
      }
      return rawAt(method, target, host, { ...h, ...headers }, body)
    }
  })
}

/** Direct browser access with a magic link and an OIDC provider. */
export const directAccess = (): BrowserAccess => ({
  origin: "https://lb.example",
  permissions: ["models:read"],
  provider: {
    kind: "direct",
    teamDomain: "",
    audience: "",
    registrations: [
      registration({ kind: "magic-link", id: "email", name: "Email" }),
      registration({
        kind: "oidc",
        id: "idp",
        name: "IdP",
        issuer: "https://idp.invalid",
        clientId: "c",
        clientAuthentication: { kind: "none", clientSecret: "" }
      })
    ]
  }
})
