// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Request principals and their permissions (internal/auth/auth.go), and the {@link Auth} service the
 * gateway's /v1 routes check them with.
 *
 * - `Authorization: Bearer <key>` or `X-Api-Key`, per the auth mode
 * - `LOCALBASE_API_KEY` is the `environment` principal, with every permission
 * - otherwise the key is looked up by its sha256 in `api_keys`: the first row that is neither revoked
 *   nor expired
 * - a request with `Origin` or `Sec-Fetch-Site` never authenticates with a key
 */
import { Context, Effect, Layer, Option, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { timingSafeEqual } from "node:crypto"
import { GatewayConfig, isLoopback } from "../conf/GatewayConfig.ts"
import * as ApiError from "../gateway/httpx/errors.ts"
import { resolveAPIKey } from "../store/keys.ts"
import type { Identity } from "./decision.ts"
import { header, type HeaderSource } from "./web.ts"

/** Permissions in canonical order; scope lists are returned in this order. */
export const PERMISSIONS = [
  "inference:chat",
  "inference:embeddings",
  "inference:decision",
  "inference:image",
  "inference:video",
  "inference:speech",
  "inference:transcription",
  "models:read",
  "models:manage",
  "configuration:read",
  "configuration:manage",
  "keys:read",
  "keys:manage",
  "access:read",
  "access:manage",
  "sessions:read",
  "sessions:revoke",
  "system:read",
  "system:manage"
] as const

export type Permission = (typeof PERMISSIONS)[number]

const KNOWN: ReadonlySet<string> = new Set(PERMISSIONS)

/** Whether s is a permission. */
export const isPermission = (s: string): s is Permission => KNOWN.has(s)

/** Granted to new keys unless scopes are given. */
export const DEFAULT_KEY_SCOPES: ReadonlyArray<string> = PERMISSIONS.slice(0, 8)

/** Who a request acts as. */
export interface Principal {
  /** anonymous, api-key, environment, browser-session, local-session or host. */
  readonly kind: string
  /** The API key's id, or the browser owner's id. */
  readonly id: string
  readonly name: string
  readonly permissions: ReadonlyArray<string>
  /** The signed-in browser identity (undefined for API keys and the host); the lockout rules use it. */
  readonly identity?: Identity | undefined
}

export const ANONYMOUS: Principal = { kind: "anonymous", id: "", name: "", permissions: [] }

export const authenticated = (p: Principal | undefined): boolean => p !== undefined && p.kind !== "anonymous"

export const can = (p: Principal | undefined, permission: string): boolean =>
  p !== undefined && p.permissions.includes(permission)

/** The TS principalOwnerId (video and voice ownership). */
export const ownerId = (p: Principal): string => {
  switch (p.kind) {
    case "api-key":
      return "api-key:" + p.id
    case "environment":
      return "environment"
  }
  return p.id
}

/** Known permissions in canonical order, deduplicated. */
export const canonical = (scopes: ReadonlyArray<string>): Array<string> => {
  const have = new Set(scopes)
  return PERMISSIONS.filter((p) => have.has(p))
}

/** The bearer token, or "". */
export const bearer = (headers: HeaderSource): string => {
  const value = header(headers, "Authorization").trim()
  const space = value.indexOf(" ")
  if (space < 0 || value.slice(0, space).toLowerCase() !== "bearer") return ""
  return value.slice(space + 1).trim()
}

export type AuthMode = "bearer" | "x-api-key" | "either"

/** The API key per the configured auth mode. */
export const token = (headers: HeaderSource, mode: string): string => {
  const xkey = header(headers, "X-Api-Key").trim()
  switch (mode) {
    case "bearer":
      return bearer(headers)
    case "x-api-key":
      return xkey
  }
  return bearer(headers) || xkey
}

/** Requests with Origin or Sec-Fetch-Site never authenticate with API keys. */
export const isBrowser = (headers: HeaderSource): boolean =>
  header(headers, "Origin") !== "" || header(headers, "Sec-Fetch-Site") !== ""

/** subtle.ConstantTimeCompare on the strings' bytes. */
export const constantTimeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Turns request credentials into a principal (Go's Resolver). */
export class Resolver {
  constructor(
    readonly sql: SqlClient.SqlClient,
    /** LOCALBASE_API_KEY: full access. */
    readonly envKey: string,
    /** bearer | x-api-key | either */
    readonly mode: string
  ) {}

  token(headers: HeaderSource): string {
    return token(headers, this.mode)
  }

  /** Resolves API credentials (not browser sessions). */
  resolveAPI(headers: HeaderSource) {
    const raw = this.token(headers)
    if (raw === "" || isBrowser(headers)) return Effect.succeed(ANONYMOUS)
    if (this.envKey !== "" && constantTimeEqual(raw, this.envKey)) {
      return Effect.succeed<Principal>({ kind: "environment", id: "", name: "", permissions: PERMISSIONS })
    }
    return this.resolveKey(raw)
  }

  /** Resolves a raw API key, or ANONYMOUS. */
  resolveKey(raw: string) {
    return Effect.map(resolveAPIKey(this.sql, raw), (k): Principal =>
      k === undefined ? ANONYMOUS : { kind: "api-key", id: k.id, name: k.name, permissions: canonical(k.scopes) }
    )
  }
}

/** Request headers in lowercase, as Effect's HttpServerRequest gives them. */
export type HeaderMap = Readonly<Record<string, string | undefined>>

/** The gateway's check of a /v1 request: who it is, and that it holds a permission. */
export class Auth extends Context.Service<
  Auth,
  {
    /** Resolves the caller, then checks it holds `permission`. */
    readonly require: (headers: HeaderMap, permission: Permission) => Effect.Effect<Principal, ApiError.ApiError>
  }
>()("localbase/auth/Auth") {
  static readonly layer = Layer.effect(
    Auth,
    Effect.gen(function* () {
      const config = yield* GatewayConfig
      const sql = yield* SqlClient.SqlClient
      const envKey = Option.getOrElse(Option.map(config.environmentKey, Redacted.value), () => "")
      const resolver = new Resolver(sql, envKey, config.auth.mode)

      const resolve = (headers: HeaderMap): Effect.Effect<Principal, ApiError.ApiError> =>
        resolver
          .resolveAPI(headers)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("credential lookup failed", cause).pipe(
                Effect.andThen(Effect.fail(ApiError.credentialLookupFailed()))
              )
            )
          )

      /** --no-auth: only direct loopback requests from this host are served. */
      const noAuth = (headers: HeaderMap): Effect.Effect<Principal, ApiError.ApiError> => {
        const host = (headers["host"] ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "")
        if (!isLoopback(host)) {
          return Effect.fail(ApiError.noAuthRefused("Requests without auth must use a loopback Host."))
        }
        if (headers["forwarded"] !== undefined || headers["x-forwarded-for"] !== undefined) {
          return Effect.fail(ApiError.noAuthRefused("Requests without auth must not come through a proxy."))
        }
        const origin = headers["origin"]
        if (origin !== undefined && !isLoopback(new URL(origin, "http://x").hostname)) {
          return Effect.fail(ApiError.noAuthRefused("Requests without auth must not come from another origin."))
        }
        return Effect.succeed({ kind: "host", id: "", name: "", permissions: PERMISSIONS })
      }

      const require = Effect.fn("Auth.require")(function* (headers: HeaderMap, permission: Permission) {
        const principal = yield* config.auth.enabled ? resolve(headers) : noAuth(headers)
        yield* Effect.annotateCurrentSpan({
          "localbase.auth.kind": principal.kind
        })
        if (!authenticated(principal)) return yield* ApiError.unauthorized()
        if (!can(principal, permission)) return yield* ApiError.forbidden()
        return principal
      })

      return Auth.of({ require })
    })
  )
}
