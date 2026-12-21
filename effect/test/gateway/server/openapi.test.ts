// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * openapi_test.go's TestOpenAPICoversEveryRoute and TestOpenAPIServed: every documented path reaches
 * a route, every route is documented or exempt with a reason, and the document is served as Go
 * serves it.
 */
import { expect, test } from "bun:test"
import { LOCAL_ONCE_PATH } from "../../../src/auth/local.ts"
import { Version } from "../../../src/version/version.ts"
import { newGateway } from "../gatewaytest.ts"

const EXEMPT: Readonly<Record<string, string>> = {
  "/": "the catch-all that answers unknown paths",
  "/app/login": "browser sign-in page",
  [LOCAL_ONCE_PATH]: "browser sign-in page",
  "/oidc/callback": "browser sign-in callback",
  "/github/callback": "browser sign-in callback",
  "/app/login/magic": "browser sign-in page",
  "/magic-link/callback": "browser sign-in callback",
  "/app/logout": "browser sign-out",
  "/app/session": "the browser's session probe",
  "/app/api": "the browser's forwarding layer, same routes as documented",
  "/app/api/": "the browser's forwarding layer, same routes as documented",
  "/_localbase/instance": "behind the instance token, for this machine's CLI",
  "/_localbase/default-model": "behind the instance token, for this machine's CLI",
  "/_localbase/placement-state": "behind the instance token, for this machine's CLI",
  "/_localbase/model-context": "behind the instance token, for this machine's CLI",
  "/app": "the browser UI",
  "/app/": "the browser UI",
  "/{$}": "the browser UI",
  "/metrics": "the Effect build's Prometheus text, not part of Go's API"
}
const UI_ONLY = ["/app", "/app/", "/{$}"]

const concrete = (path: string) =>
  path.replace(/\{([^}]+)\}/g, (_m, name: string) =>
    name === "voice_id"
      ? "voice-0123456789ab"
      : name === "run_id"
        ? "run_missing"
        : name === "job_id"
          ? "00000000-0000-0000-0000-000000000000"
          : "no-such-model"
  )

test("the OpenAPI document covers every route", async () => {
  const g = await newGateway()
  const doc = (await (await g.fetch("/openapi.json")).json()) as {
    paths: Record<string, unknown>
  }
  const reached = new Set<string>()
  const problems: Array<string> = []
  for (const p of Object.keys(doc.paths).sort()) {
    const m = g.server.mux.match(concrete(p), "", "GET")
    if (m._tag !== "route" || m.pattern === "/") {
      problems.push(`documented path ${p} reaches no route`)
      continue
    }
    reached.add(m.pattern)
  }
  for (const pattern of g.server.routes) {
    if (!(pattern in EXEMPT) && !reached.has(pattern))
      problems.push(`route ${pattern} is registered but not in openapi.json`)
  }
  for (const pattern of Object.keys(EXEMPT)) {
    if (!g.server.routes.includes(pattern) && !UI_ONLY.includes(pattern)) {
      problems.push(`exempt route ${pattern} is no longer registered`)
    }
  }
  expect(problems).toEqual([])
})

test("the OpenAPI document is served", async () => {
  const g = await newGateway()
  const r = await g.fetch("/openapi.json")
  expect(r.status).toBe(200)
  expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8")
  expect(r.headers.get("cache-control")).toBe("no-cache")
  const etag = r.headers.get("etag") ?? ""
  expect(etag.startsWith('"')).toBe(true)
  expect(etag.length).toBeGreaterThanOrEqual(8)
  const doc = (await r.json()) as { openapi: string; info: { version: string } }
  expect(doc.info.version).toBe(Version)
  expect(doc.openapi.startsWith("3.1.")).toBe(true)
  const cached = await g.fetch("/openapi.json", { headers: { "If-None-Match": etag } })
  expect(cached.status).toBe(304)
  expect((await cached.arrayBuffer()).byteLength).toBe(0)
  const head = await g.fetch("/openapi.json", { method: "HEAD" })
  expect(head.status).toBe(200)
  expect(head.headers.get("etag")).toBe(etag)
  const post = await g.fetch("/openapi.json", { method: "POST" })
  expect(post.status).toBe(405)
  expect(((await post.json()) as { error: { code: string } }).error.code).toBe("method_not_allowed")
  expect(post.headers.get("allow")).toContain("GET")
  // An unknown path still answers as it did, so nothing else became public.
  expect((await g.fetch("/openapi.yaml")).status).toBe(401)
})
