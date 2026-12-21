// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The route table on its own: routes_test.go (usage labels, what is registered), ui_oracle_test.go
 * (the UI allow-list against the hand-written one it replaced) and telemetry_routes_test.go (every
 * route has a telemetry name).
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { canonicalRoute } from "../../../src/obs/event.ts"
import { TARGETS } from "../../../src/gateway/runs/runs.ts"
import { allowedUIRoute, routeSpecs, usageRoutes } from "../../../src/gateway/table.ts"
import { newGateway } from "../gatewaytest.ts"
import { gatewayPatterns, MATRIX_EXTRA_PATHS, MATRIX_METHODS, matrixPaths } from "./matrix.ts"

test("usage labels come from the route table", () => {
  expect(Object.fromEntries(usageRoutes())).toEqual({
    "/v1/responses": "chat",
    "/v1/chat/completions": "chat",
    "/v1/embeddings": "embeddings",
    "/v1/decisions": "decision",
    "/v1/systemone": "decision",
    "/v1/audio/speech": "speech",
    "/v1/audio/transcriptions": "transcription",
    "/v1/audio/translations": "translation",
    "/v1/images/generations": "image",
    "/v1/images/edits": "image-edit",
    "/v1/videos": "video"
  })
})

describe("the table is what is registered", () => {
  for (const ui of [false, true]) {
    test(`ui ${ui}`, async () => {
      const g = await newGateway(ui ? { ui: () => Effect.succeed(new Response("ui")) } : {})
      const table = routeSpecs(ui).map((r) => r.pattern)
      // The table, then /metrics, which the Effect build adds.
      expect(g.server.routes).toEqual([...table, "/metrics"])
      expect(new Set(table).size).toBe(table.length)
      expect(table.includes("/app")).toBe(ui)
      expect(table.includes("/{$}")).toBe(ui)
      expect(table[table.length - 1]).toBe("/")
    })
  }
})

test("every route has a telemetry name", () => {
  const unnamed: Array<string> = []
  for (const pattern of routeSpecs(true).map((r) => r.pattern)) {
    const sp = pattern.indexOf(" ")
    let path = sp >= 0 ? pattern.slice(sp + 1) : pattern
    path = path.replaceAll("...}", "}").replace(/\{\$\}$/, "")
    if (canonicalRoute(path).route === "unmatched-route") unnamed.push(pattern)
  }
  expect(unnamed).toEqual([])
})

test("a named route is logged by name", async () => {
  const g = await newGateway()
  for (const path of ["/openapi.json", "/_localbase/runs/run_x", "/_localbase/usage"])
    await (await g.fetch(path)).text()
  const paths = g.logs.events("http.request").map((r) => r.ann["http.path"])
  expect(paths).toContain("/openapi.json")
  expect(paths).toContain("/_localbase/runs/{rest}")
  expect(paths).toContain("/_localbase/usage")
  expect(paths).not.toContain("unmatched-route")
})

/** oldAllowedUIRoute: the hand-written list the table replaced. */
const oldAllowedUIRoute = (method: string, p: string): boolean => {
  switch (p) {
    case "/_localbase/access-management":
    case "/_localbase/api-keys":
    case "/_localbase/model-management":
    case "/_localbase/hf-token":
    case "/_localbase/local-sessions":
    case "/_localbase/usage":
    case "/_localbase/update":
      return method === "GET" || method === "POST"
    case "/_localbase/model-backend":
    case "/_localbase/model-imports":
      return method === "GET" || method === "POST"
    case "/_localbase/backends":
    case "/_localbase/auth-profiles":
    case "/_localbase/host":
      return method === "GET"
    case "/_localbase/computer-name":
      return method === "PUT"
    case "/_localbase/model-discovery":
      return method === "POST"
    case "/_localbase/models":
      return method === "GET"
    case "/_localbase/runs":
      return method === "GET"
    case "/_localbase/voices":
      return method === "GET" || method === "POST"
    case "/v1/chat/completions":
    case "/v1/embeddings":
    case "/v1/systemone":
    case "/v1/images/generations":
    case "/v1/images/edits":
    case "/v1/audio/speech":
    case "/v1/audio/transcriptions":
    case "/v1/videos":
      return method === "POST"
  }
  if (p.startsWith("/_localbase/voices/") && p.length > "/_localbase/voices/".length) {
    const rest = p.slice("/_localbase/voices/".length)
    if (rest.endsWith("/audio") && rest.split("/").length - 1 === 1) return method === "GET"
    if (!rest.includes("/")) return method === "GET" || method === "PATCH" || method === "DELETE"
    return false
  }
  if (p.startsWith("/_localbase/models/")) {
    const rest = p.slice("/_localbase/models/".length)
    for (const [suffix, m] of [
      ["/unload", "POST"],
      ["/admission", "GET"]
    ] as const) {
      if (rest.endsWith(suffix)) {
        const id = rest.slice(0, -suffix.length)
        if (id !== "" && !id.includes("/")) return method === m
      }
    }
  }
  if (p.startsWith("/_localbase/runs/") && p.length > "/_localbase/runs/".length) {
    const rest = p.slice("/_localbase/runs/".length)
    if (rest.startsWith("v1/")) return Object.hasOwn(TARGETS, "/" + rest) && method === "POST"
    const slash = rest.indexOf("/")
    const id = slash < 0 ? rest : rest.slice(0, slash)
    const action = slash < 0 ? "" : rest.slice(slash + 1)
    if (id === "") return false
    if (action === "") return method === "GET" || method === "DELETE"
    if (action === "events") return method === "GET"
    if (action === "cancel") return method === "POST"
    if (action === "result") return method === "GET"
    return false
  }
  if (p.startsWith("/v1/videos/") && p.length > "/v1/videos/".length) {
    const rest = p.slice("/v1/videos/".length)
    if (rest.endsWith("/content")) return method === "GET"
    if (rest.endsWith("/cancel")) return method === "POST"
    if (!rest.includes("/")) return method === "GET" || method === "DELETE"
  }
  return false
}

test("the UI allow-list is the oracle", () => {
  const methods = [...MATRIX_METHODS, "get", "PROPFIND"]
  const base = new Set<string>(["", "/"])
  for (const p of matrixPaths(gatewayPatterns()).keys()) base.add(p)
  for (const extra of MATRIX_EXTRA_PATHS["/app/api/"] ?? []) base.add("/" + extra)
  // The exact paths the hand-written list names, read from its source as Go's oraclePaths does.
  const src = oldAllowedUIRoute.toString()
  for (const m of src.matchAll(/"(\/[^"]*)"/g)) base.add(m[1] ?? "")
  for (const target of Object.keys(TARGETS)) base.add("/_localbase/runs" + target)
  for (const p of [
    "/_localbase/voices/",
    "/_localbase/models/",
    "/_localbase/runs/",
    "/v1/videos/",
    "/_localbase/runs/v1/",
    "/_localbase/runs/v1/nope"
  ]) {
    base.add(p)
  }
  const suffixes = [
    "",
    "/",
    "//",
    "/audio",
    "/unload",
    "/admission",
    "/placement",
    "/events",
    "/cancel",
    "/result",
    "/content",
    "/x/audio",
    "/x/unload",
    "/x/admission",
    "/a/b",
    "/a/b/c",
    "/.",
    "/..",
    "/%2F",
    "?x=1"
  ]
  const paths = new Set<string>()
  for (const p of base) {
    for (const s of suffixes) paths.add(p + s)
    paths.add("/" + p)
    paths.add(p.toUpperCase())
    paths.add(p.replaceAll("/", "%2F"))
    paths.add(p.replace("/", "/./"))
    paths.add(p.replace("/", "/../"))
    paths.add(p.replace(/\/$/, ""))
  }
  let allowed = 0
  const wrong: Array<string> = []
  for (const p of paths) {
    for (const m of methods) {
      const want = oldAllowedUIRoute(m, p)
      if (allowedUIRoute(m, p) !== want) wrong.push(`${m} ${JSON.stringify(p)}: the hand-written list says ${want}`)
      if (want) allowed++
    }
  }
  expect(wrong).toEqual([])
  expect(allowed).toBeGreaterThanOrEqual(40)
})
