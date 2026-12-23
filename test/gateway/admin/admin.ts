// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Administration requests, each a row: who asks, what for, and what they get ("200", or a status and an
 * error code).
 */
import { expect } from "bun:test"
import { ANONYMOUS, PERMISSIONS, type Principal } from "../../../src/auth/auth.ts"
import type { Answer, Gateway } from "../gatewaytest.ts"

export const KEYS = "/_localbase/api-keys"
export const ACCESS = "/_localbase/access-management"

/** A request that holds everything and is no stored key. */
export const HOST: Principal = { kind: "environment", id: "", name: "", permissions: PERMISSIONS }

export const keyPrincipal = (id: string, ...permissions: ReadonlyArray<string>): Principal => ({
  kind: "api-key",
  id,
  name: id,
  permissions
})

export const outcome = (a: Answer): string =>
  a.error.code === undefined ? `${a.status}` : `${a.status} ${a.error.code}`

/** A key's raw token, or a principal; undefined is no credential. */
export type Who = string | Principal | undefined
export type Body = object | string | undefined

/** Someone's request, over HTTP with a key and in the process as a principal. */
export const ask = (g: Gateway, who: Who, method: string, path: string, body?: Body): Promise<Answer> =>
  typeof who === "string"
    ? g.send(method, path, { token: who, body })
    : g.as(who ?? ANONYMOUS, method, path, typeof body === "object" ? JSON.stringify(body) : body)

export type Step = readonly [who: Who, body: Body, want: string, ...says: ReadonlyArray<string>]

/** Posts each row's body in order. Returns the last answer. */
export const post = async (g: Gateway, path: string, ...steps: ReadonlyArray<Step>): Promise<Answer> => {
  let last: Answer | undefined
  for (const [who, body, want, ...says] of steps) {
    last = await ask(g, who, "POST", path, path === ACCESS ? await withRevision(g, body) : body)
    expect([body, outcome(last)]).toEqual([body, want])
    for (const s of says) expect(last.body).toContain(s)
  }
  if (last === undefined) throw new Error("no steps")
  return last
}

export const access = async (g: Gateway) => (await g.as(HOST, "GET", ACCESS)).json

/** Names the current policy in a change to it that doesn't say which policy it changes. */
const withRevision = async (g: Gateway, body: Body): Promise<Body> => {
  if (typeof body !== "object" || !("action" in body) || "expectedPolicyRevision" in body) return body
  if (body.action !== "apply-policy" && body.action !== "clear-policy") return body
  return { ...body, expectedPolicyRevision: (await access(g)).policyRevision }
}

export const createKey = (scopes: ReadonlyArray<string>, expiresDays?: number) => ({
  action: "create",
  name: "made",
  scopes,
  expiresDays
})
export const rotateKey = (keyId: string) => ({ action: "rotate", keyId })
export const revokeKey = (keyId: string) => ({ action: "revoke", keyId })
export const setScopes = (keyId: string, ...scopes: ReadonlyArray<string>) => ({ action: "set-scopes", keyId, scopes })

export const role = (name: string, ...permissions: ReadonlyArray<string>) => ({ name, description: "", permissions })
export const ADMIN_ROLE = role("admin", "access:read", "access:manage")
export const CHAT_ROLE = role("chat", "inference:chat")

export const bindEmail = (role: string, email: string, issuer?: string) => ({ kind: "email", role, email, issuer })
export const bindDomain = (role: string, domain: string, issuer?: string) => ({
  kind: "email-domain",
  role,
  domain,
  issuer
})

export const applyPolicy = (
  roles: ReadonlyArray<object>,
  bindings: ReadonlyArray<object>,
  defaultRole: string | null = null
) => ({ action: "apply-policy", policy: { roles, bindings, defaultRole } })

const ORIGIN = "https://lb.example.test"

export const cloudflare = (...permissions: ReadonlyArray<string>) => ({
  action: "configure-cloudflare",
  provider: { kind: "cloudflare-access", teamDomain: "team.cloudflareaccess.com", audience: "aud" },
  origin: ORIGIN,
  permissions
})

export const oidc = (
  id: string,
  issuer: string,
  permissions: ReadonlyArray<string> = ["inference:chat"],
  name = "P"
) => ({
  action: "upsert-oidc",
  registration: { kind: "oidc", id, name, issuer, clientId: "x", clientAuthentication: { kind: "none" } },
  origin: ORIGIN,
  permissions
})

export const emailDelivery = (host = "smtp.example.test") => ({
  action: "configure-email-delivery",
  config: { host, port: 587, security: "starttls", authentication: { kind: "none" }, from: "sender@example.test" }
})
