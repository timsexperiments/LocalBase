// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A keys Handler alone, with a real root and store (internal/gateway/admin/keys/harness_test.go), and
 * the fixtures of the gateway tests that exercise its routes (gatewaytest, key_authority_test.go).
 *
 * A request's caller is its bearer key, resolved as the gateway resolves one; a request naming a
 * principal (`as`) is that principal, as the Go tests' `s.Call`; any other request is the host.
 */
import { Deferred, Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { join } from "node:path"
import { ANONYMOUS, PERMISSIONS, type Principal, Resolver } from "../../../../src/auth/auth.ts"
import type { Browser } from "../../../../src/auth/browser.ts"
import { Handler, type LLMConfig } from "../../../../src/gateway/admin/keys/keys.ts"
import { withChangeNote } from "../../../../src/gateway/httpx/unchanged.ts"
import type { Store } from "../../../../src/store/handle.ts"
import { type APIKey, createAPIKey } from "../../../../src/store/keys.ts"
import { close, open, run, tempDir } from "../../../store/helpers.ts"

export const KEYS_ROUTE = "/_localbase/api-keys"
export const ACCESS_ROUTE = "/_localbase/access-management"
export const HF_ROUTE = "/_localbase/hf-token"

export const CHAT_ROLE = `{"name":"chat","description":"","permissions":["inference:chat"]}`
export const ADMIN_ROLE = `{"name":"admin","description":"","permissions":["access:read","access:manage"]}`
export const CONFIGURE_CLOUDFLARE = `{"action":"configure-cloudflare","provider":{"kind":"cloudflare-access","teamDomain":"team.cloudflareaccess.com","audience":"aud"},"origin":"https://lb.example.test","permissions":["inference:chat"]}`

/** gatewaytest.PolicyRequest */
export const policyRequest = (revision: string, roles: string, bindings: string, defaultRole: string) =>
  `{"action":"apply-policy","expectedPolicyRevision":${revision},"policy":{"roles":[${roles}],"bindings":[${bindings}],"defaultRole":${defaultRole}}}`

/** gatewaytest.KeyAction */
export const keyAction = (action: string, id: string, ...scopes: Array<string>) =>
  scopes.length === 0
    ? `{"action":"${action}","keyId":"${id}"}`
    : `{"action":"${action}","keyId":"${id}","scopes":["${scopes.join('","')}"]}`

export const HOST: Principal = { kind: "environment", id: "", name: "", permissions: PERMISSIONS }

export interface Answer {
  readonly status: number
  readonly body: string
  readonly code: string
  readonly headers: Headers
  readonly unchanged: boolean
}

export interface Harness {
  readonly h: Handler
  readonly st: Store
  readonly root: string
  /** POST body to path as a bearer secret, or as the host when secret is "". */
  post(secret: string, path: string, body: string): Promise<Answer>
  /** A request as a principal, as the Go tests' s.Call. */
  call(p: Principal, method: string, path: string, body?: string): Promise<Answer>
  /** A raw request (headers and all), as the host unless it carries a bearer key. */
  send(req: Request): Promise<Answer>
  key(name: string, days: number, ...scopes: Array<string>): Promise<{ readonly key: APIKey; readonly secret: string }>
  /** Makes each change wait just before its write until both of two have arrived, or 200 ms have passed. */
  holdBeforeWrite(): void
  close(): Promise<void>
}

export interface HarnessOptions {
  readonly browser?: (st: Store, root: string) => Browser
  readonly llm?: LLMConfig
  readonly fetch?: typeof fetch
}

/** newKeysHarness */
export const newHarness = async (o: HarnessOptions = {}): Promise<Harness> => {
  const root = tempDir()
  const st = await open(join(root, "local-base.db"))
  const resolver = new Resolver(st.sql, "", "either")
  const callers = new Map<string, Principal>()
  let next = 0
  const h = new Handler({
    store: st,
    rootDir: root,
    browser: o.browser?.(st, root),
    llm: o.llm,
    fetch: o.fetch,
    caller: Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const as = req.headers["x-test-as"]
      if (as !== undefined) return callers.get(as) ?? ANONYMOUS
      if (req.headers["authorization"] === undefined) return HOST
      return yield* resolver.resolveAPI(req.headers).pipe(Effect.orElseSucceed(() => ANONYMOUS))
    })
  })
  const send = async (req: Request): Promise<Answer> => {
    const path = new URL(req.url).pathname
    const route = path === KEYS_ROUTE ? h.apiKeys : path === ACCESS_ROUTE ? h.accessManagement : h.hfToken
    const { value, unchanged } = await run(
      withChangeNote(route).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req))
      )
    )
    const web = HttpServerResponse.toWeb(value)
    const body = await web.text()
    let code = ""
    try {
      const v: unknown = JSON.parse(body)
      const e = typeof v === "object" && v !== null && "error" in v ? v.error : undefined
      if (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string") code = e.code
    } catch {
      // not JSON
    }
    return { status: web.status, body, code, headers: web.headers, unchanged }
  }
  const request = (method: string, path: string, body: string | undefined, headers: Record<string, string>) =>
    new Request("http://127.0.0.1" + path, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body })
    })
  return {
    h,
    st,
    root,
    send,
    post: (secret, path, body) =>
      send(request("POST", path, body, secret === "" ? {} : { authorization: "Bearer " + secret })),
    call: (p, method, path, body) => {
      const id = String(next++)
      callers.set(id, p)
      return send(request(method, path, body, { "x-test-as": id }))
    },
    key: async (name, days, ...scopes) => {
      const made = await run(createAPIKey(st.sql, name, scopes, days))
      return { key: made.key, secret: made.raw }
    },
    holdBeforeWrite: () => {
      let arrived = 0
      const release = Deferred.makeUnsafe<void>()
      h.beforeAdminWrite = Effect.gen(function* () {
        arrived++
        if (arrived >= 2) yield* Deferred.succeed(release, undefined)
        const met = yield* Deferred.await(release).pipe(Effect.timeoutOption("200 millis"))
        // Nobody else came: as in Go, the next one waits again.
        if (met._tag === "None") arrived--
      })
    },
    close: () => close(st)
  }
}

/** A keyAction with an empty scope list: `"scopes":[]`. */
export const keyActionNoScopes = (action: string, id: string) => `{"action":"${action}","keyId":"${id}","scopes":[]}`
